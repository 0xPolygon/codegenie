import type { RunCoverageStatus } from "../types.js";
import { BUDGET_SKIPPED_REASON, isDisclosableCoverageReason, PLANNER_DEGRADED_REASON } from "./coverage-reasons.js";
import { inlineCode } from "./markdown.js";

export function renderCoverageSummaryLines(coverage: RunCoverageStatus): string[] {
  if (coverage.unavailable) {
    return ["**Coverage unavailable:** the review failed before a trustworthy coverage summary could be assembled."];
  }
  const excluded = coverage.excludedHunks ?? coverage.skippedHunks;
  const unreviewedSkips = coverage.skippedHunks - excluded;
  const unreviewed = Math.max(0, coverage.totalHunks - coverage.reviewedHunks - excluded);
  const lines = [coverageHeadline(coverage, unreviewed, unreviewedSkips)];
  if (coverage.partial) {
    lines.push(`Reviewed ${coverage.reviewedHunks}/${coverage.totalHunks} hunks${coverage.budgetStopped ? " before stopping" : ""}.`);
  }
  if (excluded > 0) lines.push(`**Excluded by configuration/planning:** ${excluded} hunks.`);
  const statusLine = coverageStatusLine(coverage, unreviewedSkips);
  if (statusLine !== undefined) {
    lines.push(statusLine);
  }
  lines.push(`**Coverage levels:** deep ${coverage.coverageByLevel.deep}, normal ${coverage.coverageByLevel.normal}, light ${coverage.coverageByLevel.light}, skip ${coverage.coverageByLevel.skip}.`);
  if (coverage.verificationSkipped) {
    lines.push("Verification was skipped by configuration.");
  }
  if (coverage.unreviewedHunksByPath && coverage.unreviewedHunksByPath.length > 0) {
    lines.push("**Unreviewed hunks by file:**");
    for (const gap of coverage.unreviewedHunksByPath.slice(0, 12)) {
      lines.push(`- ${inlineCode(gap.path)}: ${gap.hunks} hunk${gap.hunks === 1 ? "" : "s"} (${humanizeCoverageReason(gap.reason)})`);
    }
    const omitted = coverage.unreviewedHunksByPath.length - 12;
    if (omitted > 0) {
      lines.push(`- ${omitted} additional file${omitted === 1 ? "" : "s"} omitted.`);
    }
  }
  for (const reason of coverageDisclosureLines(coverage)) {
    lines.push(reason);
  }
  return uniqueLines(lines);
}

export function renderBudgetStopNotice(coverage: RunCoverageStatus): string {
  const stop = coverage.budgetStop;
  if (!coverage.budgetStopped || stop === undefined) {
    return "";
  }
  if (stop.reason === "runtime_reserved_tail" || stop.reason === "hard_timeout") {
    const minutes = stop.timeoutMs / 60_000;
    return (
      `> **Sorry, this review is incomplete.** The allotted max time of ${minutes} minutes was reached ` +
      "and the review has been degraded. Re-run with `--max-time <minutes>` " +
      "(config `review.maxTime`, or `review.maxTimeMinutes` in eval cases) for a higher time allotment."
    );
  }
  const limit = stop.reason === "max_model_calls"
    ? `max model calls limit of ${stop.maxModelCalls ?? "?"} (config \`review.maxModelCalls\`)`
    : `max token limit of ${stop.maxBudgetTokens ?? "?"} (config \`review.maxBudgetTokens\`)`;
  return (
    `> **Sorry, this review is incomplete.** The allotted ${limit} was reached ` +
    "and the review has been degraded. Raise the limit for a complete review."
  );
}

export function coverageDisclosureLines(coverage: RunCoverageStatus): string[] {
  const lines: string[] = [];
  if (coverage.degradedPlanning) {
    lines.push("- Planning needed deterministic recovery or fallback. This changes how review attention is allocated while keeping every eligible hunk in scope.");
  }
  if (coverage.budgetStopped) {
    lines.push(`- Budget stopped review work${coverage.budgetStop ? ` (${humanizeBudgetReason(coverage.budgetStop.reason)})` : ""}.`);
  }
  if (coverage.verificationIncompleteCount > 0) {
    lines.push(`- Verification incomplete for ${coverage.verificationIncompleteCount} candidate${coverage.verificationIncompleteCount === 1 ? "" : "s"}.`);
  }
  if (coverage.verificationSkipped === true) {
    lines.push("- Verification was skipped by configuration.");
  }
  for (const reason of coverage.reasons.filter((item) => shouldRenderCoverageReason(item, coverage))) {
    lines.push(`- ${reason}`);
  }
  return uniqueLines(lines);
}

function coverageHeadline(coverage: RunCoverageStatus, unreviewed: number, unreviewedSkips: number): string {
  if (!coverage.partial) {
    return `Reviewed ${coverage.reviewedHunks}/${coverage.totalHunks} hunks.`;
  }
  if (coverage.budgetStopped && unreviewed > 0) {
    const allBudgetSkipped = unreviewedSkips === unreviewed && coverage.failedHunks === 0;
    // Earlier reports counted budget skips as failed. Their path gaps can still establish the cause.
    const gaps = coverage.unreviewedHunksByPath;
    const legacyBudgetSkipped = unreviewedSkips === 0 && gaps?.every(gap => gap.reason === BUDGET_SKIPPED_REASON)
      && gaps.reduce((total, gap) => total + gap.hunks, 0) === unreviewed;
    if (allBudgetSkipped || legacyBudgetSkipped) {
      return `**Partial review:** ${unreviewed} ${hunkNoun(unreviewed)} ${unreviewed === 1 ? "was" : "were"} not reviewed because budget was exhausted before dispatch.`;
    }
  }
  if (coverage.budgetStopped && unreviewed === 0) {
    return "**Partial review:** budget was exhausted after dispatched review work completed.";
  }
  if (unreviewed === 0 && coverage.verificationIncompleteCount > 0) {
    return `Review completed with incomplete verification for ${coverage.verificationIncompleteCount} candidate${coverage.verificationIncompleteCount === 1 ? "" : "s"}.`;
  }
  if (unreviewed === 0) return "**Partial review:** assigned hunks were reviewed, but required evidence gathering remains incomplete.";
  return `**Partial review:** ${unreviewed} ${hunkNoun(unreviewed)} did not complete review.`;
}

function hunkNoun(count: number): string {
  return count === 1 ? "hunk" : "hunks";
}

function coverageStatusLine(coverage: RunCoverageStatus, unreviewedSkips: number): string | undefined {
  const parts: string[] = [];
  if (unreviewedSkips > 0) {
    parts.push(`${coverage.budgetStopped ? "skipped due to budget" : "skipped under incomplete planning"} ${unreviewedSkips}`);
  }
  if (coverage.failedHunks > 0) {
    parts.push(`failed ${coverage.failedHunks}`);
  }
  if (coverage.verificationIncompleteCount > 0) {
    parts.push(`verification incomplete ${coverage.verificationIncompleteCount}`);
  }
  return parts.length > 0 ? `**Incomplete work:** ${parts.join(", ")}.` : undefined;
}

const KNOWN_STATIC_COVERAGE_REASONS = new Set([
  "not reviewed",
  "no review packet was built",
  "failed",
  "incomplete"
]);

function humanizeSingleCoverageReason(reason: string): string {
  if (reason === BUDGET_SKIPPED_REASON) {
    return "budget stopped before dispatch";
  }
  if (KNOWN_STATIC_COVERAGE_REASONS.has(reason)) {
    return reason.replaceAll("_", " ");
  }
  if (reason.startsWith("incomplete: ")) {
    const detail = reason.slice("incomplete: ".length).replace(/\s+/gu, " ").trim();
    return detail.length > 0 ? `incomplete: ${inlineCode(detail)}` : "incomplete";
  }
  const compact = reason.replace(/\s+/gu, " ").trim();
  return compact.length > 0 ? inlineCode(compact) : "not reviewed";
}

function humanizeCoverageReason(reason: string): string {
  if (reason.startsWith("multiple reasons: ")) {
    const body = reason.slice("multiple reasons: ".length);
    const hasEllipsis = body.endsWith("; ...");
    const items = (hasEllipsis ? body.slice(0, -"; ...".length) : body).split("; ");
    const formatted = items.map(humanizeSingleCoverageReason).join("; ");
    return `multiple reasons: ${formatted}${hasEllipsis ? "; ..." : ""}`;
  }
  return humanizeSingleCoverageReason(reason);
}

function shouldRenderCoverageReason(reason: string, coverage: RunCoverageStatus): boolean {
  if (reason === PLANNER_DEGRADED_REASON || !isDisclosableCoverageReason(reason)) {
    return false;
  }
  if (coverage.budgetStopped && reason === "budget exhausted before all review work completed") {
    return false;
  }
  if (coverage.unreviewedHunksByPath && /^\d+ hunk\(s\) could not be reviewed$/u.test(reason)) {
    return false;
  }
  if (coverage.verificationIncompleteCount > 0 && /^\d+ candidate verification\(s\) were incomplete$/u.test(reason)) {
    return false;
  }
  return true;
}

function humanizeBudgetReason(reason: string): string {
  switch (reason) {
    case "runtime_reserved_tail":
      return "runtime reserve reached";
    case "max_model_calls":
      return "model-call limit reached";
    case "max_budget_tokens":
      return "token limit reached";
    case "hard_timeout":
      return "hard timeout reached";
    default:
      return reason.replaceAll("_", " ");
  }
}

function uniqueLines(lines: string[]): string[] {
  return [...new Set(lines)];
}
