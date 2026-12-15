import type { InternalGitClient } from "../git/git-client.js";
import type { FinalFinding, GitHubReviewReason, OwnPullRequestReview, UnifiedDiff } from "../types.js";
import { inlineCode } from "../util/markdown.js";

export const VERDICT_REASONS = [
  "findings", "incomplete", "failed", "no-hunks", "prior-unknown", "policy-changed", "head-moved", "refused"
] as const;

export type OpenReviewIssue = {
  fingerprint: string;
  path: string;
  blob: string;
};

export type ReviewVerdict = (
  { event: "APPROVE"; reason?: undefined } |
  { event: "REQUEST_CHANGES"; reason: Exclude<GitHubReviewReason, "refused"> }
) & { commit: string; open: OpenReviewIssue[] };

type ReviewMarker = ReviewVerdict | { commit: string; open: OpenReviewIssue[]; event: "COMMENT"; reason: "refused" };

const MARKER = /<!-- codegenie:verdict=v2;event=(APPROVE|REQUEST_CHANGES|COMMENT);reason=([a-z-]*);commit=([a-f0-9]{40}|[a-f0-9]{64});open=([^>\s]*) -->/gu;
const HASH = /^[a-f0-9]{64}$/u;
const BLOB = /^(?:[a-f0-9]{40}|[a-f0-9]{64}|absent)$/u;
export function submittedReviews(reviews: OwnPullRequestReview[]): OwnPullRequestReview[] {
  return reviews.filter((review) => review.state !== "PENDING" && review.submittedAt !== undefined)
    .sort((a, b) => b.submittedAt!.localeCompare(a.submittedAt!) ||
      b.id.length - a.id.length || b.id.localeCompare(a.id));
}

export function formatVerdictMarker(verdict: ReviewMarker): string {
  return `<!-- codegenie:verdict=v2;event=${verdict.event};reason=${verdict.reason ?? ""};commit=${verdict.commit};open=${openKey(verdict.open)} -->`;
}

export function openKey(open: OpenReviewIssue[]): string {
  return open.map(({ fingerprint, path, blob }) =>
    `${fingerprint}:${encodeURIComponent(path)}:${blob}`).sort().join(",");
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
    const [fingerprint, escaped, blob, extra] = item.split(":");
    if (extra !== undefined || fingerprint === undefined || !HASH.test(fingerprint) ||
        escaped === undefined || blob === undefined || !BLOB.test(blob)) return;
    let path: string;
    try { path = decodeURIComponent(escaped); } catch { return; }
    if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
        /[\u0000-\u001f\u007f]/u.test(path) || open.some((entry) => entry.fingerprint === fingerprint)) return;
    open.push({ fingerprint, path, blob });
  }
  if (event === "APPROVE" && reason === "" && open.length === 0) return { event, commit, open };
  if (event === "COMMENT" && reason === "refused") return { event, reason, commit, open };
  if (event === "REQUEST_CHANGES" && reason !== "refused" && VERDICT_REASONS.includes(reason as GitHubReviewReason)) {
    return { event, reason: reason as Exclude<GitHubReviewReason, "refused">, commit, open };
  }
  return undefined;
}

export function openIssuesAtHead(git: Pick<InternalGitClient, "lsTreeEntry">, head: string, diff: UnifiedDiff) {
  const blobs = new Map<string, Promise<string | undefined>>();
  const changedPaths = diff.files.filter((file) => file.status !== "deleted").map((file) => file.path).sort();
  function blob(path: string) {
    if (!blobs.has(path)) blobs.set(path, git.lsTreeEntry(head, path).then((entry) => entry?.oid));
    return blobs.get(path)!;
  }
  return {
    async finding(finding: FinalFinding): Promise<OpenReviewIssue> {
      const path = finding.anchor?.path ?? finding.path;
      return { fingerprint: finding.fingerprint, path, blob: await blob(path) ?? "absent" };
    },
    async carry(issue: OpenReviewIssue): Promise<OpenReviewIssue | undefined> {
      const oid = await blob(issue.path);
      if ((oid ?? "absent") === issue.blob) return issue;
      if (oid === undefined) {
        // A matching blob on a different changed path preserves the issue
        // through a pure rename without using prior commit ancestry.
        for (const path of changedPaths) {
          if (await blob(path) === issue.blob) return { ...issue, path };
        }
      }
      return undefined;
    }
  };
}

export function renderCarriedIssues(issues: OpenReviewIssue[]): string[] {
  return issues.map((issue) => `- ${inlineCode(issue.path)} (carried, ${issue.fingerprint.slice(0, 8)})`);
}
