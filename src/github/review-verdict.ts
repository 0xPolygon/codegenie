import type { InternalGitClient } from "../git/git-client.js";
import type { FinalFinding, GitHubReviewReason, OwnPullRequestReview, UnifiedDiff } from "../types.js";
import { sha256Hex } from "../util/hashing.js";
import { inlineCode } from "../util/markdown.js";

export const VERDICT_REASONS = [
  "findings", "incomplete", "failed", "unresolved", "no-hunks", "prior-unknown", "policy-changed", "head-moved", "refused"
] as const;

export type OpenReviewIssue = {
  fingerprint: string;
  path: string;
  side: "RIGHT" | "LEFT" | "FILE";
  anchorHash: string;
};

export type ReviewVerdict = (
  { event: "APPROVE"; reason?: undefined } |
  { event: "REQUEST_CHANGES"; reason: Exclude<GitHubReviewReason, "refused"> }
) & { commit: string; open: OpenReviewIssue[] };

type ReviewMarker = ReviewVerdict | { commit: string; open: OpenReviewIssue[]; event: "COMMENT"; reason: "refused" };

const MARKER = /<!-- codegenie:verdict=v1;event=(APPROVE|REQUEST_CHANGES|COMMENT);reason=([a-z-]*);commit=([a-f0-9]{40}|[a-f0-9]{64});open=([^>\s]*) -->/gu;
const HASH = /^[a-f0-9]{64}$/u;
const BLOB = /^(?:[a-f0-9]{40}|[a-f0-9]{64}|absent)$/u;
// The line count is stored with the digest so a later review scans only
// windows of the original width, independent of line numbers or ancestry.
const WINDOW = /^(\d+)\.([a-f0-9]{64})$/u;

export function submittedReviews(reviews: OwnPullRequestReview[]): OwnPullRequestReview[] {
  return reviews.filter((review) => review.state !== "PENDING" && review.submittedAt !== undefined)
    .sort((a, b) => b.submittedAt!.localeCompare(a.submittedAt!) ||
      b.id.length - a.id.length || b.id.localeCompare(a.id));
}

export function formatVerdictMarker(verdict: ReviewMarker): string {
  return `<!-- codegenie:verdict=v1;event=${verdict.event};reason=${verdict.reason ?? ""};commit=${verdict.commit};open=${openKey(verdict.open)} -->`;
}

export function openKey(open: OpenReviewIssue[]): string {
  return open.map(({ fingerprint, path, side, anchorHash }) =>
    `${fingerprint}:${encodeURIComponent(path)}:${side}:${anchorHash}`).sort().join(",");
}

export function hasVerdictMarker(body: string): boolean {
  return /<!--\s*codegenie:verdict=/u.test(body);
}

export function parseVerdictMarker(body: string): ReviewMarker | undefined {
  const match = [...body.matchAll(MARKER)][0];
  if (match === undefined || body.split(/<!--\s*codegenie:verdict=/u).length !== 2) return;
  const [, event, reason, commit, encoded] = match;
  if (commit === undefined || encoded === undefined) return;
  const open: OpenReviewIssue[] = [];
  for (const item of encoded === "" ? [] : encoded.split(",")) {
    const [fingerprint, escaped, side, anchorHash, extra] = item.split(":");
    if (extra !== undefined || fingerprint === undefined || !HASH.test(fingerprint) ||
        escaped === undefined || anchorHash === undefined || (side !== "LEFT" && side !== "RIGHT" && side !== "FILE")) return;
    const width = Number(WINDOW.exec(anchorHash)?.[1]);
    if (anchorHash !== "unknown" && (side === "RIGHT"
      ? !Number.isSafeInteger(width) || width < 1
      : !BLOB.test(anchorHash))) return;
    let path: string;
    try { path = decodeURIComponent(escaped); } catch { return; }
    if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
        /[\u0000-\u001f\u007f]/u.test(path) || open.some((entry) => entry.fingerprint === fingerprint)) return;
    open.push({ fingerprint, path, side, anchorHash });
  }
  if (event === "APPROVE" && reason === "" && open.length === 0) return { event, commit, open };
  if (event === "COMMENT" && reason === "refused") return { event, reason, commit, open };
  if (event === "REQUEST_CHANGES" && reason !== "refused" && VERDICT_REASONS.includes(reason as GitHubReviewReason)) {
    return { event, reason: reason as Exclude<GitHubReviewReason, "refused">, commit, open };
  }
  return undefined;
}

type AnchorGit = Pick<InternalGitClient, "catFile" | "lsTreeEntry">;

export function openIssuesAtHead(git: AnchorGit, head: string, diff: UnifiedDiff) {
  const blobs = new Map<string, ReturnType<AnchorGit["lsTreeEntry"]>>();
  const files = new Map<string, Promise<string[]>>();
  const changedPaths = diff.files.filter((file) => file.status !== "deleted" && !file.isBinary).map((file) => file.path).sort();
  function blob(path: string) {
    if (!blobs.has(path)) blobs.set(path, git.lsTreeEntry(head, path));
    return blobs.get(path)!;
  }
  function lines(path: string) {
    if (!files.has(path)) files.set(path, git.catFile(head, path).then((text) =>
      text.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n").map((line) => line.trim().replace(/\s+/gu, " "))));
    return files.get(path)!;
  }
  async function matches(issue: OpenReviewIssue, path: string): Promise<boolean> {
    const entry = await blob(path);
    if (issue.side !== "RIGHT") return (entry?.oid ?? "absent") === issue.anchorHash;
    if (entry?.type !== "blob" || entry.mode === "120000") return false;
    const [, width, digest] = WINDOW.exec(issue.anchorHash)!;
    const source = await lines(path);
    const count = Number(width);
    for (let start = 0; start + count <= source.length; start += 1) {
      if (sha256Hex(source.slice(start, start + count).join("\n")) === digest) return true;
    }
    return false;
  }
  return {
    async finding(finding: FinalFinding): Promise<OpenReviewIssue> {
      const anchor = finding.anchor;
      const path = anchor?.path ?? finding.path;
      const side = anchor?.side ?? "FILE";
      let anchorHash = "unknown";
      try {
        if (anchor?.side === "RIGHT") {
          const source = await lines(path);
          const start = anchor.startLine ?? anchor.line;
          if (start >= 1 && start <= anchor.line && anchor.line <= source.length) {
            const window = source.slice(Math.max(0, start - 2), anchor.line + 1);
            anchorHash = `${window.length}.${sha256Hex(window.join("\n"))}`;
          }
        } else {
          anchorHash = (await blob(path))?.oid ?? "absent";
        }
      } catch {
        // Missing evidence cannot prove a future issue was settled.
      }
      return { fingerprint: finding.fingerprint, path, side, anchorHash };
    },
    async carry(issue: OpenReviewIssue, commit: string): Promise<OpenReviewIssue | undefined> {
      if (commit === head || issue.anchorHash === "unknown") return issue;
      if (await matches(issue, issue.path)) return issue;
      if (await blob(issue.path) === undefined) {
        // Search only paths in the review diff, in deterministic order. A
        // content match follows a rename even when the prior commit is gone.
        let failure: unknown;
        for (const path of changedPaths) {
          try { if (await matches(issue, path)) return { ...issue, path }; }
          catch (error) { failure = error; }
        }
        if (failure !== undefined) throw failure;
      }
      return undefined;
    }
  };
}

export function renderCarriedIssues(issues: OpenReviewIssue[]): string {
  if (issues.length === 0) return "";
  return ["## Still open from the previous review", "", ...issues.map((issue) => `- ${inlineCode(issue.path)}`)].join("\n");
}
