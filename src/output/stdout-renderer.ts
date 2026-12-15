import { healthForResult, renderReviewHealth } from "../util/review-health.js";
import type { OutputFormat, ReviewResult } from "../types.js";
import { renderJsonReview } from "./json-renderer.js";
import { renderMarkdownReview } from "./markdown-renderer.js";

export function renderReviewForStdout(result: ReviewResult, format: OutputFormat): string {
  return format === "json" ? renderJsonReview(result) : renderMarkdownReview(result);
}

export function renderPostingSummaryForStdout(
  result: ReviewResult,
  format: OutputFormat,
  opts: { postRequested?: boolean } = {}
): string {
  const health = healthForResult(result);
  const notice = renderReviewHealth(health, result.composition, {
    shown: result.needsHumanAttention.length,
    omitted: result.needsHumanAttentionOmittedCount ?? 0,
    verificationIncompleteCount: result.coverage.verificationIncompleteCount,
    inFullReview: true
  });
  if (result.posting !== undefined) {
    if (format === "json") {
      return `${JSON.stringify({ ...result.posting, health, composition: result.composition }, null, 2)}\n`;
    }
    return [
      "codegenie GitHub posting summary",
      ...(notice ? [notice] : []),
      `Status: ${result.posting.status}`,
      ...(result.posting.reviewEvent === undefined ? [] : [
        `Review event: ${result.posting.reviewEvent}${result.posting.reviewReason === undefined ? "" : ` (${result.posting.reviewReason})`}`,
        `Review ID: ${result.posting.reviewId}`,
        `Reviewed SHA: ${result.posting.reviewedSha}`
      ]),
      ...(result.posting.verdictFallback === undefined ? [] : [`Requested event: ${result.posting.requestedReviewEvent}`]),
      `Inline comments posted: ${result.posting.inlinePosted}`,
      `Demoted to review body: ${result.posting.demotedToBody}`,
      `Skipped duplicates: ${result.posting.skippedDuplicates}`,
      `Attempts: ${result.posting.attempts.length}`
    ].join("\n") + "\n";
  }

  const summary = {
    health,
    composition: result.composition,
    summary: result.summary,
    findings: result.findings.length,
    summaryOnlyFindings: result.summaryOnlyFindings.length,
    postingPlan: result.postingPlan ?? null,
    noFindings: result.noFindings,
    postRequested: opts.postRequested === true
  };
  if (format === "json") {
    return `${JSON.stringify(summary, null, 2)}\n`;
  }
  return [
    "codegenie GitHub posting summary",
    ...(notice ? [notice] : []),
    `Findings ready to post: ${result.findings.length}`,
    `Summary-only findings: ${result.summaryOnlyFindings.length}`,
    result.postingPlan
      ? `Inline comments: ${result.postingPlan.inline.length}`
      : opts.postRequested === true
        ? "Posting was requested, but no review body or inline comments were created."
        : "Posting was not requested."
  ].join("\n") + "\n";
}
