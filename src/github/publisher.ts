import { buildDiffAnchorIndex, parseDiff, validateDiffAnchor } from "../git/diff-parser.js";
import { createGitClient, type InternalGitClient } from "../git/git-client.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import type {
  CodegenieConfig,
  DiffAnchor,
  FinalFinding,
  GitHubClient,
  GitHubReviewEvent,
  GitHubReviewReason,
  OwnPullRequestReview,
  PullRequestMetadata,
  InlineCommentInput,
  ResolvedReviewInput,
  ReviewResult,
  RunPostingRecord,
  UnifiedDiff,
  VerdictRefusal
} from "../types.js";
import { coverageDisclosureLines, renderBudgetStopNotice, renderCoverageSummaryLines } from "../util/coverage-summary.js";
import { CodegenieError, isCodegenieError } from "../util/errors.js";
import { FINDING_ORDER_NOTE, inlineCode, severityBadge } from "../util/markdown.js";
import { codegenieVersionInfo, workflowRunUrl } from "../util/version-info.js";
import { sanitizeGitHubCommentBody } from "./comment-sanitizer.js";
import { createGitHubClient } from "./github-client.js";
import { detectDuplicateFindings, formatCodegenieMarker, proseContentFingerprint } from "./duplicate-detector.js";
import { isProsePath, isRepositoryTestPath } from "../util/path-roles.js";
import { healthForResult } from "../util/review-health.js";
import {
  formatVerdictMarker, hasVerdictMarker, openIssuesAtHead, openKey, parseVerdictMarker,
  renderCarriedIssues, submittedReviews, type OpenReviewIssue, type ReviewVerdict
} from "./review-verdict.js";

type PublishOptions = {
  github?: GitHubClient;
  git?: Pick<InternalGitClient, "lsTreeEntry">;
  diff?: UnifiedDiff;
  provenance?: ReviewBodyProvenance;
  skipInlineComments?: boolean;
  policyExclusions?: ReadonlyArray<{ name: string; reason: string }>;
  plannerSkipped?: boolean;
  postRequested?: boolean;
  verdictOnly?: boolean;
  verdictIdentityAllowed?: boolean;
  onPosting?: (posting: RunPostingRecord) => void;
};

type ReviewBodyProvenance = {
  version: string;
  commit?: string;
  runUrl?: string;
};

type PreparedInlineComment = {
  finding: FinalFinding;
  anchor: DiffAnchor;
  input: InlineCommentInput;
  deletedFileAnchor: boolean;
};

type RejectedCommentDescriptor = {
  path: string;
  line?: number;
  side?: "RIGHT" | "LEFT";
};

const INLINE_BODY_CAP = 10_000;
const REVIEW_BODY_CAP = 60_000;

export async function maybePublishToGitHub(
  finalReview: ReviewResult,
  resolved: ResolvedReviewInput,
  config: CodegenieConfig,
  telemetry: TelemetryRecorder,
  opts: PublishOptions = {}
): Promise<RunPostingRecord | undefined> {
  if (finalReview.postingPlan === undefined && opts.postRequested !== true) {
    return undefined;
  }
  if (resolved.mode !== "github_pr" || resolved.pr === undefined) {
    throw new CodegenieError("invalid_args", "GitHub posting requires github_pr review mode");
  }

  const github = opts.github ?? createGitHubClient(resolved.repoRoot);
  const pr = resolved.pr;
  const previous = await previousVerdicts(github, pr.number);
  const approve = opts.verdictIdentityAllowed !== false && (config.github.reviewMode === "approve" ||
    (previous.hasMarker && await github.getReviewIdentity().catch(() => undefined) === "bot"));
  if (!approve) {
    if (!previous.readable) telemetry.event({ stage: 11, level: "warn", message: "github_review_history_unavailable" });
    if (opts.skipInlineComments === true || opts.verdictOnly === true || finalReview.postingPlan === undefined) return;
  }
  const moved = (snapshot: PullRequestMetadata) => snapshot.headSha !== pr.headSha || snapshot.baseSha !== pr.baseSha;
  const diff = opts.diff ?? parseDiff(resolved.rawDiff);
  const index = buildDiffAnchorIndex(diff);
  const deletedAnchors = deletedFileAnchorKeys(diff);
  const published = [...finalReview.findings, ...finalReview.summaryOnlyFindings];
  const notes = approve ? published.filter(isNonBlockingNote) : [];
  const blockingFindings = published.filter((finding) => !notes.includes(finding));
  const byId = new Map(finalReview.findings.map((finding) => [finding.id, finding]));
  const demoted: FinalFinding[] = [];
  const inlineCandidates: Array<{ finding: FinalFinding; anchor: DiffAnchor }> = [];

  for (const planned of finalReview.postingPlan?.inline ?? []) {
    const finding = byId.get(planned.findingId);
    if (finding === undefined || finding.publication !== "inline" || notes.includes(finding)) {
      continue;
    }
    const anchor = finding.anchor ?? planned.anchor;
    const normalizedAnchor = collapseSingleLineAnchor(anchor);
    const validation = validateDiffAnchor(normalizedAnchor, index);
    if (!validation.valid) {
      demoted.push(finding);
      telemetry.event({
        stage: 11,
        level: "info",
        message: "github_inline_demoted",
        data: { findingId: finding.id, reason: validation.reason ?? "invalid-anchor" }
      });
      continue;
    }
    inlineCandidates.push({ finding, anchor: normalizedAnchor });
  }

  let unreadableComments = false;
  const comments = opts.skipInlineComments === true ? [] :
    await github.listOwnComments(pr.number).catch((error: unknown) => {
      if (!approve) throw error;
      unreadableComments = true;
      return [];
    });
  const duplicateDecisions = detectDuplicateFindings(
    inlineCandidates.map(({ finding, anchor }) => ({ ...finding, anchor })), comments
  );
  const duplicateById = new Map(duplicateDecisions.map((decision) => [decision.findingId, decision]));
  const prepared = opts.skipInlineComments === true || unreadableComments ? [] : inlineCandidates
    .filter(({ finding }) => duplicateById.get(finding.id)?.action === "post")
    .map(({ finding, anchor }) => prepareInlineComment(finding, anchor, telemetry.runId, deletedAnchors.has(anchorKey(anchor))));
  const skippedDuplicates = duplicateDecisions.filter((decision) => decision.action !== "post").length;
  const anchors = openIssuesAtHead(opts.git ?? createGitClient(resolved.repoRoot), pr.headSha, diff);
  const open = new Map<string, OpenReviewIssue>();
  let verdict: ReviewVerdict | undefined;
  let carried: OpenReviewIssue[] = [];
  let policyTriggers: string[] = [];
  if (approve) {
    for (const finding of blockingFindings) {
      open.set(finding.fingerprint, await anchors.finding(finding));
    }
    const health = healthForResult(finalReview).status;
    policyTriggers = policyTriggerLines(diff, opts.policyExclusions ?? []);
    const noHunks = finalReview.coverage.reviewedHunks === 0;
    let blocked: Exclude<GitHubReviewReason, "refused"> | undefined = previous.unknown || unreadableComments ? "prior-unknown" :
      policyTriggers.length > 0 ? "policy-changed" : health === "failed" ? "failed" :
        opts.plannerSkipped === true || health === "incomplete" ? "incomplete" : undefined;
    const prior = new Map<string, OpenReviewIssue>();
    for (const { open: issues } of previous.markers) {
      for (const issue of issues) {
        if (!open.has(issue.fingerprint) && !prior.has(issue.fingerprint)) prior.set(issue.fingerprint, issue);
      }
    }
    carried = [...prior.values()];
    if (blocked === undefined && !noHunks) {
      try {
        carried = (await Promise.all(carried.map((issue) => anchors.carry(issue)))).filter((issue) => issue !== undefined);
      } catch {
        // A read error invalidates settling for the whole verdict.
        blocked = "prior-unknown";
      }
    }
    for (const issue of carried) open.set(issue.fingerprint, issue);
    const reason = blocked ?? (open.size > 0 ? "findings" : noHunks ? "no-hunks" : undefined);
    verdict = reason === undefined ? { event: "APPROVE", commit: pr.headSha, open: [] } :
      { event: "REQUEST_CHANGES", reason, commit: pr.headSha, open: [...open.values()] };
  }

  const reviewBody = buildPostingBody(finalReview, demoted, config, { includeInlineSummary: prepared.length > 0 });

  const record: RunPostingRecord = {
    attempted: false, status: "failed", inlinePosted: 0, demotedToBody: demoted.length,
    skippedDuplicates, attempts: [], duplicateDecisions
  };
  async function save(): Promise<RunPostingRecord> {
    await persistPostingRecord(record, telemetry);
    opts.onPosting?.(record);
    return attachPosting(finalReview, record);
  }

  if (verdict === undefined && prepared.length === 0 && reviewBody.trim() === "") {
    record.status = skippedDuplicates > 0 ? "skipped_all_duplicates" : "skipped_no_findings";
    return save();
  }

  const provenance = resolveReviewBodyProvenance(opts);
  const current = await github.viewPr(pr.number, { refresh: true });
  let active = verdict;
  let snapshot = current;
  let pending = prepared;
  let body = reviewBody;
  function markMoved(newSnapshot: PullRequestMetadata): void {
    snapshot = newSnapshot;
    pending = [];
    active = { event: "REQUEST_CHANGES", reason: "head-moved", commit: snapshot.headSha, open: [...open.values()] };
    body = "";
  }
  if (moved(snapshot)) {
    if (verdict === undefined) throw movedError(pr.number);
    markMoved(snapshot);
  }
  const existing = previous.latest === undefined ? undefined : markerForReview(previous.latest);
  if (active !== undefined && existing !== undefined && existing.event === active.event &&
      existing.commit === active.commit && existing.reason === active.reason && openKey(existing.open) === openKey(active.open)) {
    record.status = "unchanged";
    record.reviewId = previous.latest!.id;
    record.requestedReviewEvent = active.event;
    record.reviewEvent = existing.event;
    if (existing.reason !== undefined) record.reviewReason = existing.reason;
    record.reviewedSha = existing.commit;
    return save();
  }

  record.attempted = true;
  const fingerprintByInput = new Map(prepared.map(({ input, finding }) => [input, finding.fingerprint]));
  const submit: SubmitReview = async (request) => {
    const live = await github.viewPr(pr.number, { refresh: true });
    if (live.headSha !== snapshot.headSha || live.baseSha !== snapshot.baseSha) {
      if (active?.reason !== "head-moved") throw new ReviewMoved(live);
      markMoved(live);
      request = { ...request, body };
    }
    let report = request.body;
    let marker: string | undefined;
    if (active !== undefined) {
      const inlineFingerprints = new Set(request.comments.map((comment) => fingerprintByInput.get(comment)));
      const fingerprinted = new Map(blockingFindings.map((finding) => [finding.fingerprint, finding]));
      const bodyFindings = [...fingerprinted.values()].filter((finding) => !inlineFingerprints.has(finding.fingerprint));
      const openFindings = renderFindingSection("Open findings", bodyFindings, carried);
      const nonBlockingNotes = renderFindingSection("Non-blocking notes", notes);
      const refused = record.verdictFallback !== undefined;
      const summary = refused ? REFUSAL_BODY : verdictSummary(active);
      const approvalQuestions = !refused && active.event === "APPROVE" ? renderApprovalQuestions(finalReview) : undefined;
      const policy = !refused && active.reason === "policy-changed" ? [
        "## Policy changes and exclusions", "", ...policyTriggers, "", "A person needs to review and approve this PR."
      ].join("\n") : "";
      report = [summary, policy, openFindings, nonBlockingNotes, approvalQuestions ?? report].filter(Boolean).join("\n\n");
      marker = formatVerdictMarker(refused ? { ...active, event: "COMMENT", reason: "refused" } : active);
    }
    return github.createReview(pr.number, { ...request, body: finalizeReviewBody(report, provenance, marker), commitId: snapshot.headSha });
  };
  const post = async () => {
    delete record.verdictFallback;
    delete record.reviewReason;
    record.requestedReviewEvent = active?.event ?? "COMMENT";
    const result = await postWithRecovery(submit, body, pending, record, active?.event ?? "COMMENT");
    record.status = result.summaryOnly ? "summary_only_fallback" : "posted";
    record.inlinePosted = result.inlinePosted;
    record.reviewedSha = snapshot.headSha;
    if (record.verdictFallback !== undefined) record.reviewReason = "refused";
    else if (active?.reason !== undefined) record.reviewReason = active.reason;
  };
  try {
    try {
      await post();
    } catch (error) {
      if (!(error instanceof ReviewMoved)) throw error;
      if (active === undefined) throw movedError(pr.number);
      markMoved(error.snapshot);
      await post();
    }
    if (record.reviewEvent === "APPROVE") {
      const after = await github.viewPr(pr.number, { refresh: true });
      if (moved(after)) {
        markMoved(after);
        await post();
      }
    }
  } catch (error) {
    record.status = "failed";
    record.error = error instanceof Error ? error.message : String(error);
    await save();
    if (isCodegenieError(error)) throw error;
    throw new CodegenieError("github_post_failed", record.error, { cause: error });
  }

  await save();
  if (record.verdictFallback !== undefined) {
    throw new GitHubVerdictRefused(record);
  }
  return record;
}

export class GitHubVerdictRefused extends CodegenieError {
  constructor(readonly posting: RunPostingRecord) {
    super("github_post_failed", `GitHub refused the review verdict (${posting.verdictFallback}); posted a comment instead`);
  }
}

type SubmitReview = (review: { body: string; event: GitHubReviewEvent; comments: InlineCommentInput[] }) => Promise<string>;

class ReviewMoved extends Error {
  constructor(readonly snapshot: PullRequestMetadata) { super("pull request moved before review submission"); }
}

function movedError(number: number): CodegenieError {
  return new CodegenieError("github_post_failed", `PR #${number} changed while review was running; re-run codegenie before posting comments`);
}

function policyTriggerLines(diff: UnifiedDiff, exclusions: NonNullable<PublishOptions["policyExclusions"]>): string[] {
  const paths = new Set(diff.files.flatMap(({ path, oldPath }) => [path, oldPath].filter((name): name is string =>
    name !== undefined && (name === "codegenie.toml" || name === ".codegenie" || name.startsWith(".codegenie/") ||
      name === ".github/workflows" || name.startsWith(".github/workflows/")))));
  const reasons = [...paths].sort().map((name) => `- ${inlineCode(name)} · protected path changed`);
  for (const { name, reason } of exclusions) {
    reasons.push(`- ${inlineCode(name)} · ${reason}`);
  }
  return reasons;
}

function isNonBlockingNote(finding: FinalFinding): boolean {
  return finding.category === "testing" &&
    (finding.mergedCategories ?? []).every((category) => category === "testing") &&
    finding.anchor !== undefined && isRepositoryTestPath(finding.anchor.path);
}

function renderFindingSection(heading: string, findings: FinalFinding[], carried: OpenReviewIssue[] = []): string {
  if (findings.length === 0 && carried.length === 0) return "";
  const lines = findings.map(({ path, anchor, title }) => {
    const location = anchor === undefined ? path : `${anchor.path}:${anchor.line}`;
    return `- ${inlineCode(location)} · ${title.replace(/\s+/gu, " ").trim()}`;
  });
  return [`## ${heading}`, "", ...lines, ...renderCarriedIssues(carried)].join("\n");
}

function renderApprovalQuestions(result: ReviewResult): string | undefined {
  const questions = result.needsHumanAttention.map(({ question }) => `- ${question}`);
  const omitted = result.needsHumanAttentionOmittedCount ?? 0;
  if (questions.length === 0 && omitted === 0) return;
  if (omitted > 0) questions.push(`- ${omitted} additional question(s) omitted.`);
  const disclosure = coverageDisclosureLines(result.coverage);
  return [
    "## Questions for a human", "", ...questions,
    "", ...renderCoverageSummaryLines(result.coverage).slice(0, 2),
    ...(disclosure.length === 0 ? [] : ["", "**Coverage disclosure:**", ...disclosure])
  ].join("\n");
}

function verdictSummary(verdict: ReviewVerdict): string {
  return verdict.event === "APPROVE"
    ? "Approved: codegenie reported no blocking findings. This review does not guarantee correctness."
    : `Changes requested · ${verdict.reason}.`;
}

function markerForReview(review: OwnPullRequestReview): ReturnType<typeof parseVerdictMarker> {
  const marker = parseVerdictMarker(review.body ?? "");
  return marker?.commit === review.commitId &&
    ((marker?.event === "APPROVE" && review.state === "APPROVED") ||
     (marker?.event === "REQUEST_CHANGES" && review.state === "CHANGES_REQUESTED") ||
     (marker?.event === "COMMENT" && review.state === "COMMENTED")) ? marker : undefined;
}

async function previousVerdicts(github: GitHubClient, number: number): Promise<{
  latest?: OwnPullRequestReview; readable: boolean; hasMarker: boolean; unknown: boolean;
  markers: NonNullable<ReturnType<typeof parseVerdictMarker>>[];
}> {
  let history;
  try { history = await github.listOwnReviews(number); }
  catch { return { readable: false, hasMarker: false, unknown: true, markers: [] }; }
  const reviews = submittedReviews(history);
  const latest = reviews[0];
  const markers: NonNullable<ReturnType<typeof parseVerdictMarker>>[] = [];
  const hasMarker = reviews.some((review) => hasVerdictMarker(review.body ?? ""));
  let unknown = history.some((review) => review.state !== "PENDING" && review.submittedAt === undefined);
  for (const review of reviews) {
    if (review.state === "DISMISSED") break;
    const marker = markerForReview(review);
    if (marker === undefined) {
      if (review.state === "CHANGES_REQUESTED" || hasVerdictMarker(review.body ?? "")) unknown = true;
      if (review.state === "APPROVED" && !unknown) break;
      continue;
    }
    markers.push(marker);
    // A prior-unknown verdict contains the issues it could see. Read back to
    // a complete snapshot so a transient read failure can be retried safely.
    if (marker.reason !== "prior-unknown" && marker.reason !== "refused" && marker.reason !== "head-moved") break;
  }
  return { ...(latest !== undefined ? { latest } : {}), readable: true, hasMarker, unknown, markers };
}

const REFUSAL_BODY = "GitHub refused the automated verdict. Check the posting identity and repository permissions.";

async function postWithRecovery(
  submit: SubmitReview,
  body: string,
  initialComments: PreparedInlineComment[],
  record: RunPostingRecord,
  event: GitHubReviewEvent
): Promise<{ inlinePosted: number; summaryOnly: boolean }> {
  let comments = [...initialComments];
  let currentBody = body;
  let summaryOnly = false;
  let currentEvent = event;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const attemptingSummaryOnly = summaryOnly && comments.length === 0;
    try {
      record.reviewId = await submit({
        body: currentBody,
        event: currentEvent,
        comments: comments.map((comment) => comment.input)
      });
      record.reviewEvent = currentEvent;
      record.attempts.push({ commentCount: comments.length, outcome: attemptingSummaryOnly ? "fallback_summary_only" : "ok" });
      return { inlinePosted: comments.length, summaryOnly };
    } catch (error) {
      if (error instanceof ReviewMoved) throw error;
      const refusal = currentEvent !== "COMMENT" ? verdictRefusal(error) : undefined;
      if (refusal !== undefined) {
        currentEvent = "COMMENT";
        record.verdictFallback = refusal;
        currentBody = "";
        record.attempts.push({ httpStatus: 422, commentCount: comments.length, outcome: "rejected" });
        if (attempt === 3 && comments.length > 0) {
          currentBody = demoteCommentsIntoBody(currentBody, comments, record);
          comments = [];
          summaryOnly = true;
        }
        continue;
      }
      if (attemptingSummaryOnly) {
        recordFailedPostingAttempt(record, 0, error);
        throw error;
      }
      if (!isGithub422(error)) {
        record.attempts.push({ commentCount: comments.length, outcome: "error" });
        throw error;
      }
      record.attempts.push({ httpStatus: 422, commentCount: comments.length, outcome: "rejected" });
      const rejectedIndexes = extractRejectedCommentIndexes(error, comments);
      const before = comments.length;
      if (rejectedIndexes.length > 0) {
        const rejected = new Set(rejectedIndexes);
        const demoted = comments.filter((_comment, index) => rejected.has(index));
        currentBody = demoteCommentsIntoBody(currentBody, demoted, record);
        comments = comments.filter((_comment, index) => !rejected.has(index));
      } else {
        const localSuspects = nextLocal422SuspectClass(comments);
        if (localSuspects.length > 0) {
          const demoted = new Set(localSuspects);
          currentBody = demoteCommentsIntoBody(currentBody, localSuspects, record);
          comments = comments.filter((comment) => !demoted.has(comment));
        } else {
          currentBody = demoteCommentsIntoBody(currentBody, comments, record);
          comments = [];
          summaryOnly = true;
        }
      }
      if (comments.length === 0 && before > 0) {
        summaryOnly = true;
      }
      if (comments.length === before && !summaryOnly) {
        currentBody = demoteCommentsIntoBody(currentBody, comments, record);
        comments = [];
        summaryOnly = true;
      }
      if (attempt === 3) {
        currentBody = demoteCommentsIntoBody(currentBody, comments, record);
        comments = [];
        summaryOnly = true;
      }
    }
  }

  for (;;) {
    try {
      record.reviewId = await submit({ body: currentBody, event: currentEvent, comments: [] });
      record.reviewEvent = currentEvent;
      record.attempts.push({ commentCount: 0, outcome: "fallback_summary_only" });
      return { inlinePosted: 0, summaryOnly: true };
    } catch (error) {
      // The loop can exhaust on comment 422s before GitHub reports that it refuses the verdict.
      if (error instanceof ReviewMoved) throw error;
      const refusal = currentEvent !== "COMMENT" ? verdictRefusal(error) : undefined;
      if (refusal !== undefined) {
        currentEvent = "COMMENT";
        record.verdictFallback = refusal;
        currentBody = "";
        record.attempts.push({ httpStatus: 422, commentCount: 0, outcome: "rejected" });
        continue;
      }
      recordFailedPostingAttempt(record, 0, error);
      throw error;
    }
  }
}

function recordFailedPostingAttempt(record: RunPostingRecord, commentCount: number, error: unknown): void {
  const httpStatus = githubHttpStatus(error);
  record.attempts.push(httpStatus === undefined
    ? { commentCount, outcome: "error" }
    : { httpStatus, commentCount, outcome: "error" });
}

function nextLocal422SuspectClass(comments: PreparedInlineComment[]): PreparedInlineComment[] {
  const deletedFile = comments.filter((comment) => comment.deletedFileAnchor);
  if (deletedFile.length > 0) {
    return deletedFile;
  }
  const leftSide = comments.filter((comment) => comment.anchor.side === "LEFT");
  if (leftSide.length > 0) {
    return leftSide;
  }
  const multiline = comments.filter((comment) => comment.anchor.startLine !== undefined);
  if (multiline.length > 0) {
    return multiline;
  }
  return [];
}

function prepareInlineComment(
  finding: FinalFinding,
  anchor: DiffAnchor,
  runId: string,
  deletedFileAnchor: boolean
): PreparedInlineComment {
  const contentFingerprint = isProsePath(finding.path) ? proseContentFingerprint(finding.finalBody) : undefined;
  const marker = formatCodegenieMarker(finding.fingerprint, runId, contentFingerprint);
  const input: InlineCommentInput = {
    path: anchor.path,
    line: anchor.line,
    side: anchor.side,
    body: `${capBody(sanitizeGitHubCommentBody(finding.finalBody), INLINE_BODY_CAP)}\n\n${marker}`
  };
  if (anchor.startLine !== undefined && anchor.startLine !== anchor.line) {
    input.start_line = anchor.startLine;
    input.start_side = anchor.startSide ?? anchor.side;
  }
  return { finding, anchor, input, deletedFileAnchor };
}

function demoteCommentsIntoBody(
  body: string,
  comments: PreparedInlineComment[],
  record: RunPostingRecord
): string {
  if (comments.length === 0) {
    return body;
  }
  record.demotedToBody += comments.length;
  return appendDemotedFindings(body, comments.map((comment) => comment.finding));
}

function buildPostingBody(
  finalReview: ReviewResult,
  demoted: FinalFinding[],
  config: CodegenieConfig,
  opts: { includeInlineSummary: boolean }
): string {
  const hasBodyFindings = finalReview.summaryOnlyFindings.length > 0 || demoted.length > 0;
  const shouldIncludeBase = opts.includeInlineSummary ||
    hasBodyFindings ||
    finalReview.needsHumanAttention.length > 0 ||
    finalReview.coverage.partial ||
    config.github.summaryWhenNoFindings;
  if (!shouldIncludeBase) {
    return "";
  }
  const body = appendPostingCoverageDisclosure(finalReview.postingPlan?.reviewBody ?? finalReview.summary, finalReview.coverage);
  return appendDemotedFindings(body, demoted);
}

// Self-identifies the PR-review surface: which codegenie build produced it
// and, in Actions, which workflow run — the status comment carries the full
// stats, but the review body is what reviewers see inline. Applied as the
// LAST body transform (after demotions and capping) so the footer is always
// the final line: it strips any footer a prior pass appended, and the cap
// reserves room for it so truncation cannot drop it.
function finalizeReviewBody(body: string, provenance: ReviewBodyProvenance, marker?: string): string {
  const stripped = stripReviewBodyFooter(body);
  if (stripped.trim().length === 0) {
    return stripped.trim();
  }
  const footer = reviewBodyFooter(provenance);
  const markerBlock = marker === undefined ? "" : `\n\n${marker}`;
  const capped = capBody(sanitizeGitHubCommentBody(stripped), REVIEW_BODY_CAP - footer.length - markerBlock.length - 2);
  return `${capped.trimEnd()}${markerBlock}\n\n${footer}`;
}

function reviewBodyFooter(provenance: ReviewBodyProvenance): string {
  const build = `codegenie v${provenance.version}${provenance.commit !== undefined ? ` (${inlineCode(provenance.commit.slice(0, 10))})` : ""}`;
  return `— ${build}${provenance.runUrl !== undefined ? ` · [View Workflow Job](${provenance.runUrl})` : ""}`;
}

function stripReviewBodyFooter(body: string): string {
  return body.replace(/\n+— codegenie v[^\n]*$/u, "");
}

function resolveReviewBodyProvenance(opts: PublishOptions): ReviewBodyProvenance {
  if (opts.provenance !== undefined) {
    return opts.provenance;
  }
  const info = codegenieVersionInfo();
  const runUrl = workflowRunUrl();
  return { ...info, ...(runUrl !== undefined ? { runUrl } : {}) };
}

function appendPostingCoverageDisclosure(body: string, coverage: ReviewResult["coverage"]): string {
  if (!coverage.partial) {
    return body;
  }
  const sections: string[] = [];
  const budgetNotice = renderBudgetStopNotice(coverage);
  if (budgetNotice && !body.includes(budgetNotice)) {
    sections.push(budgetNotice);
  }
  if (!body.includes("Coverage disclosure:") && !body.includes("## Coverage")) {
    sections.push("## Coverage", "", ...renderCoverageSummaryLines(coverage));
  }
  if (sections.length === 0) {
    return body;
  }
  return body.trim().length > 0 ? [body.trim(), "", ...sections].join("\n") : sections.join("\n");
}

function appendDemotedFindings(body: string, findings: FinalFinding[]): string {
  if (findings.length === 0) {
    return body;
  }
  const trimmed = body.trim();
  const lines = trimmed.length > 0
    ? [trimmed, "", "**Inline findings included in the review body:**"]
    : ["**Inline findings included in the review body:**"];
  if (findings.length > 1 && !trimmed.includes(FINDING_ORDER_NOTE)) {
    lines.push("", FINDING_ORDER_NOTE);
  }
  for (const finding of findings) {
    lines.push("", `- ${severityBadge(finding.severity)}: **${finding.title}** (${inlineCode(`${finding.path}${finding.anchor ? `:${finding.anchor.line}` : ""}`)})`);
    lines.push(indent(finding.finalBody.trim() || finding.failureMode));
  }
  return lines.join("\n");
}

function indent(text: string): string {
  return text.split(/\r?\n/u).map((line) => `  ${line}`).join("\n");
}

function collapseSingleLineAnchor(anchor: DiffAnchor): DiffAnchor {
  if (anchor.startLine !== undefined && anchor.startLine === anchor.line) {
    const { startLine: _startLine, startSide: _startSide, ...singleLine } = anchor;
    return singleLine;
  }
  return anchor;
}

function capBody(body: string, maxChars: number): string {
  if (body.length <= maxChars) {
    return body;
  }
  const suffix = "\n\n... (truncated)";
  const limit = Math.max(0, maxChars - suffix.length);
  const prefix = body.slice(0, limit);
  const paragraphBreak = prefix.lastIndexOf("\n\n");
  return `${prefix.slice(0, paragraphBreak > maxChars * 0.5 ? paragraphBreak : limit).trimEnd()}${suffix}`;
}

function isGithub422(error: unknown): boolean {
  return githubHttpStatus(error) === 422;
}

/** GitHub's 422 when it refuses the verdict itself, as opposed to rejecting an inline comment. */
function verdictRefusal(error: unknown): VerdictRefusal | undefined {
  if (!isGithub422(error) || !(error instanceof CodegenieError)) {
    return undefined;
  }
  const raw = [error.message, error.context?.stderr, error.context?.stdout, JSON.stringify(error.context?.responseBody ?? "")]
    .map((value) => typeof value === "string" ? value : "")
    .join("\n");
  if (/own pull request/iu.test(raw)) {
    return "own_pr";
  }
  // "Allow GitHub Actions to create and approve pull requests" is off for the repository or organization.
  if (/not permitted to (?:create or )?approve pull requests/iu.test(raw)) {
    return "actions_not_permitted";
  }
  return undefined;
}

function githubHttpStatus(error: unknown): number | undefined {
  if (!(error instanceof CodegenieError) || error.code !== "github_post_failed") {
    return undefined;
  }
  const status = error.context?.httpStatus;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

function extractRejectedCommentIndexes(error: unknown, comments: PreparedInlineComment[]): number[] {
  if (!(error instanceof CodegenieError)) {
    return [];
  }
  const payload = parseGitHubErrorPayload(error);
  if (payload === undefined) {
    return [];
  }
  const explicit = collectIndexes(payload).filter((index) => index >= 0 && index < comments.length);
  const byDescriptor = collectRejectedCommentDescriptors(payload)
    .flatMap((descriptor) => indexesMatchingRejectedDescriptor(descriptor, comments));
  return [...new Set([...explicit, ...byDescriptor])].sort((a, b) => a - b);
}

function parseGitHubErrorPayload(error: CodegenieError): unknown | undefined {
  const responseBody = error.context?.responseBody;
  if (responseBody !== undefined) {
    if (typeof responseBody === "string") {
      return parseJsonPayload(responseBody);
    }
    return responseBody;
  }
  const raw = [error.context?.stdout, error.context?.stderr]
    .map((value) => typeof value === "string" ? value : "")
    .find((value) => value.includes("{"));
  if (raw === undefined) {
    return [];
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) {
    return [];
  }
  return parseJsonPayload(raw.slice(start, end + 1));
}

function parseJsonPayload(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function collectIndexes(value: unknown): number[] {
  if (Array.isArray(value)) {
    return [...new Set(value.flatMap((item) => collectIndexes(item)))].sort((a, b) => a - b);
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  const record = value as Record<string, unknown>;
  const direct = [
    numberField(record.index),
    numberField(record.comment_index),
    numberField(record.commentIndex),
    indexFromField(record.field)
  ].filter((index): index is number => index !== undefined);
  return [...new Set([...direct, ...Object.values(record).flatMap((item) => collectIndexes(item))])].sort((a, b) => a - b);
}

function collectRejectedCommentDescriptors(value: unknown): RejectedCommentDescriptor[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectRejectedCommentDescriptors(item));
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  const record = value as Record<string, unknown>;
  const path = stringField(record.path);
  const descriptor: RejectedCommentDescriptor[] = [];
  if (path !== undefined) {
    const next: RejectedCommentDescriptor = { path };
    const line = numberField(record.line);
    if (line !== undefined) {
      next.line = line;
    }
    const side = sideField(record.side);
    if (side !== undefined) {
      next.side = side;
    }
    descriptor.push(next);
  }
  return [...descriptor, ...Object.values(record).flatMap((item) => collectRejectedCommentDescriptors(item))];
}

function indexesMatchingRejectedDescriptor(
  descriptor: RejectedCommentDescriptor,
  comments: PreparedInlineComment[]
): number[] {
  const matches = comments
    .map((comment, index) => ({ comment, index }))
    .filter(({ comment }) => commentMatchesRejectedDescriptor(comment, descriptor));
  const pathOnly = descriptor.line === undefined && descriptor.side === undefined;
  if (pathOnly && matches.length !== 1) {
    return [];
  }
  return matches.map((match) => match.index);
}

function commentMatchesRejectedDescriptor(
  comment: PreparedInlineComment,
  descriptor: RejectedCommentDescriptor
): boolean {
  return comment.input.path === descriptor.path &&
    (descriptor.line === undefined || comment.input.line === descriptor.line) &&
    (descriptor.side === undefined || comment.input.side === descriptor.side);
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function sideField(value: unknown): "RIGHT" | "LEFT" | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const upper = value.toUpperCase();
  return upper === "RIGHT" || upper === "LEFT" ? upper : undefined;
}

function indexFromField(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = /comments\[(\d+)\]/u.exec(value) ?? /comments\.(\d+)/u.exec(value);
  return match?.[1] !== undefined ? Number(match[1]) : undefined;
}

function deletedFileAnchorKeys(diff: UnifiedDiff): Set<string> {
  const keys = new Set<string>();
  for (const file of diff.files) {
    if (file.status !== "deleted") {
      continue;
    }
    const path = file.oldPath ?? file.path;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "delete" && line.oldLineNumber !== undefined) {
          keys.add(anchorKey({ path, line: line.oldLineNumber, side: "LEFT", hunkId: hunk.id }));
        }
      }
    }
  }
  return keys;
}

function anchorKey(anchor: Pick<DiffAnchor, "path" | "line" | "side" | "hunkId">): string {
  return `${anchor.path}\0${anchor.side}\0${anchor.line}\0${anchor.hunkId}`;
}

async function persistPostingRecord(record: RunPostingRecord, telemetry: TelemetryRecorder): Promise<void> {
  await telemetry.writeArtifact("github-posting.json", record);
  telemetry.event({ stage: 11, level: "info", message: "github_posting_recorded", data: record });
}

function attachPosting(finalReview: ReviewResult, record: RunPostingRecord): RunPostingRecord {
  finalReview.posting = record;
  return record;
}
