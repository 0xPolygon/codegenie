import { healthForResult, renderReviewHealth, factualReviewSummary } from "../util/review-health.js";
import type { BudgetLimitEvent, BudgetSummary, FinalFinding, ReviewResult, ReviewRunStats, RunCoverageStatus, RunPostingRecord } from "../types.js";
import { renderBudgetStopNotice, renderCoverageSummaryLines } from "../util/coverage-summary.js";
import { reviewFooter } from "../util/review-footer.js";
import { workflowRunUrl } from "../util/version-info.js";
import { FINDING_ORDER_NOTE, inlineCode, severityBadge } from "../util/markdown.js";

export function renderMarkdownReview(result: ReviewResult, runUrl = workflowRunUrl()): string {
  const health = healthForResult(result);
  const sections = [
    "# 🧞 Codegenie Review",
    "",
    renderReviewHealth(health, result.composition, {
      shown: result.needsHumanAttention.length,
      omitted: result.needsHumanAttentionOmittedCount ?? 0,
      verificationIncompleteCount: result.coverage.verificationIncompleteCount
    }),
    renderBudgetStopNotice(result.coverage),
    health.status === "completed" ? result.summary.trim() || "Review completed." : factualReviewSummary(health, result.findings.length + result.summaryOnlyFindings.length),
    "",
    renderCoverage(result.coverage),
    renderFindings("⚠️ Findings", result.findings, result.runStats?.git, result.findings.length > 1),
    renderFindings(
      "Summary-Only Findings",
      result.summaryOnlyFindings,
      result.runStats?.git,
      result.findings.length <= 1 && result.summaryOnlyFindings.length > 1
    ),
    renderNeedsHumanAttention(result),
    renderStats(result.runStats, result.budgetSummary, result.posting),
    renderNoFindings(result),
    ...(result.runStats?.codegenie ? [reviewFooter({ ...result.runStats.codegenie, ...(runUrl ? { runUrl } : {}) }, result)] : [])
  ].filter((section) => section.trim().length > 0);

  return `${sections.join("\n\n")}\n`;
}

function renderNoFindings(result: ReviewResult): string {
  if (!result.noFindings || healthForResult(result).status === "failed") {
    return "";
  }
  if (healthForResult(result).status !== "completed" || result.composition?.fallbackReason) {
    return (
      "## No confirmed findings\n\n" +
      "No confirmed findings were retained. The limitations above prevent a clean conclusion."
    );
  }
  return "## ✅ No Findings\n\nNo credible findings were found within the reviewed scope.";
}

function renderCoverage(coverage: RunCoverageStatus): string {
  return ["## Coverage", "", ...renderCoverageSummaryLines(coverage)].join("\n");
}

function renderFindings(title: string, findings: FinalFinding[], git: ReviewRunStats["git"] | undefined, showOrderNote: boolean): string {
  if (findings.length === 0) {
    return "";
  }

  const lines = [`## ${title}`, ...(showOrderNote ? ["", FINDING_ORDER_NOTE] : [])];
  for (const finding of findings) {
    const link = githubFileLink(git, finding.path, finding.anchor?.line);
    lines.push("", `### ${severityBadge(finding.severity)}: ${finding.title}`);
    lines.push(`**File:** ${inlineCode(`${finding.path}${finding.anchor ? `:${finding.anchor.line}` : ""}`)}${link !== undefined ? ` [↗](${link})` : ""}`);
    lines.push(`**Confidence:** ${finding.confidence}`);
    lines.push("", finding.finalBody.trim() || finding.failureMode);
  }
  return lines.join("\n");
}

function renderNeedsHumanAttention(result: ReviewResult): string {
  if (result.needsHumanAttention.length === 0) {
    return "";
  }

  const lines = ["## 🙋 Needs Human Attention"];
  for (const note of result.needsHumanAttention) {
    lines.push("", `- ${note.question}`);
    lines.push(`  - **Files:** ${note.files.length > 0 ? note.files.map((file) => inlineCode(file)).join(", ") : "n/a"}`);
    if (note.symbols.length > 0) {
      lines.push(`  - **Symbols:** ${note.symbols.map((symbol) => inlineCode(symbol)).join(", ")}`);
    }
    lines.push(`  - **Reason:** ${note.reason}`);
  }
  return lines.join("\n");
}

function renderStats(stats: ReviewRunStats | undefined, summary: BudgetSummary | undefined, posting?: RunPostingRecord): string {
  const statLines = renderRunStatLines(stats);
  const budgetLines = renderBudgetSummaryLines(summary);
  const postingLines = renderPostingLines(posting);
  if (statLines.length === 0 && budgetLines.length === 0 && postingLines.length === 0) {
    return "";
  }

  return ["## Stats", "", ...statLines, ...postingLines, ...budgetLines].join("\n");
}

function renderPostingLines(posting: RunPostingRecord | undefined): string[] {
  if (posting === undefined || !posting.attempted) {
    return [];
  }
  const parts = [`${posting.inlinePosted} inline`];
  if (posting.demotedToBody > 0) {
    parts.push(`${posting.demotedToBody} demoted to review body`);
  }
  if (posting.skippedDuplicates > 0) {
    parts.push(`${posting.skippedDuplicates} duplicate${posting.skippedDuplicates === 1 ? "" : "s"} skipped`);
  }
  const status = posting.status === "posted" ? "" : ` (${posting.status.replaceAll("_", " ")})`;
  return [`- **Posting:** ${parts.join(" · ")}${status}`];
}

function renderRunStatLines(stats: ReviewRunStats | undefined): string[] {
  if (stats === undefined) {
    return [];
  }

  const lines: string[] = [];
  const model = renderModel(stats.model);
  if (model !== undefined) {
    lines.push(`- 🤖 **${stats.stageModels ? "Default model" : "Model"}:** ${model}`);
  }
  if (stats.stageModels !== undefined) {
    lines.push(`- **Stage models (base reasoning):** ${Object.entries(stats.stageModels).map(([stage, selected]) => `${stage}: ${renderModel(selected)}`).join(" · ")}`);
  }
  if (stats.codegenie !== undefined) {
    lines.push(`- 🧞 **Codegenie:** v${stats.codegenie.version}${stats.codegenie.commit !== undefined ? ` (${inlineCode(stats.codegenie.commit.slice(0, 10))})` : ""}`);
  }
  if (stats.elapsedMs !== undefined) {
    lines.push(`- **Elapsed time:** ${formatElapsed(stats.elapsedMs)}`);
  }
  if (stats.stageTimings !== undefined && stats.stageTimings.length > 0) {
    lines.push(`- **Stage timings:** ${stats.stageTimings.map((timing) => `${timing.label} ${formatElapsed(timing.runtimeMs)}`).join(" · ")}`);
  }
  if (stats.git !== undefined) {
    lines.push(`- **Git:** ${inlineCode(stats.git.repo)} from ${inlineCode(stats.git.base)} to ${renderGitHead(stats.git)}`);
  }
  if (stats.reviewContext !== undefined) {
    const { descriptionChars = 0, hintsChars = 0 } = stats.reviewContext;
    lines.push(`- **Reviewer context:** description (${descriptionChars} chars), review hints (${hintsChars} chars)`);
  }
  if (stats.plannerCoverage !== undefined && stats.plannerCoverage.rejectedUnknownHunk > 0) {
    const coverage = stats.plannerCoverage;
    lines.push(
      `- **Planner coverage:** submitted ${coverage.submittedEntries}, accepted ${coverage.acceptedEntries} ${plural(coverage.acceptedEntries, "entry", "entries")} / ${coverage.acceptedUniqueHunks} unique ${plural(coverage.acceptedUniqueHunks, "hunk", "hunks")}, rejected ${coverage.rejectedUnknownHunk} unknown ${plural(coverage.rejectedUnknownHunk, "hunk", "hunks")}`
    );
  }
  return lines;
}

function plural(count: number, singular: string, pluralValue: string): string {
  return count === 1 ? singular : pluralValue;
}

function githubFileLink(git: ReviewRunStats["git"] | undefined, path: string, line?: number): string | undefined {
  const sha = git?.headSha?.trim();
  if (git === undefined || sha === undefined || sha.length === 0 || !git.repo.includes("/")) {
    return undefined;
  }
  return `https://github.com/${git.repo}/blob/${sha}/${path}${line !== undefined ? `#L${line}` : ""}`;
}

function renderGitHead(git: NonNullable<ReviewRunStats["git"]>): string {
  const shortHash = shortHashForDisplay(git.headSha);
  if (shortHash === undefined || git.head.startsWith(shortHash)) {
    return inlineCode(git.head);
  }
  return `${inlineCode(git.head)} (${inlineCode(shortHash)})`;
}

function shortHashForDisplay(sha: string | undefined): string | undefined {
  const trimmed = sha?.trim();
  return trimmed !== undefined && trimmed.length >= 10 ? trimmed.slice(0, 10) : undefined;
}

function renderBudgetSummaryLines(summary: BudgetSummary | undefined): string[] {
  if (!summary || !shouldRenderBudgetSummary(summary)) {
    return [];
  }

  const lines: string[] = [];
  lines.push(`- **Review completeness:** ${summary.completeness}.`);
  const pressure = renderContextPressure(summary);
  const usage = [`model calls ${summary.usage.modelCalls}`, `tokens ${summary.usage.totalTokens}`];
  if (summary.usage.unknownCostCalls !== undefined) {
    usage.push(`cost unknown for ${summary.usage.unknownCostCalls} calls`);
  } else if (summary.usage.costUSD !== undefined) {
    usage.push(`cost $${summary.usage.costUSD.toFixed(4)}`);
  }
  lines.push(`- **Usage:** ${usage.join(", ")}.`);
  const caps = budgetCapParts(summary);
  if (caps.length > 0) {
    lines.push(`- **Effective caps:** ${caps.join(", ")}.`);
  }
  if (summary.overruns.length > 0) {
    lines.push(`- **Budget overruns:** ${summary.overruns.map(renderBudgetEvent).join("; ")}.`);
  }
  if (summary.dispatchBlocks.length > 0) {
    lines.push(`- **Budget dispatch blocks:** ${summary.dispatchBlocks.map(renderBudgetEvent).join("; ")}.`);
  }
  if (pressure.length > 0) {
    lines.push(`- **Local context pressure:** ${pressure.join(", ")}.`);
  }
  return lines;
}

function shouldRenderBudgetSummary(summary: BudgetSummary): boolean {
  return summary.usage.modelCalls > 0 ||
    summary.usage.totalTokens > 0 ||
    summary.usage.costUSD !== undefined ||
    summary.usage.unknownCostCalls !== undefined ||
    summary.multiplier !== 1 ||
    summary.effective.maxModelCalls !== undefined ||
    summary.effective.maxBudgetTokens !== undefined ||
    summary.overruns.length > 0 ||
    summary.dispatchBlocks.length > 0 ||
    renderContextPressure(summary).length > 0;
}

function budgetCapParts(summary: BudgetSummary): string[] {
  const parts: string[] = [];
  if (summary.effective.maxModelCalls !== undefined) {
    parts.push(`model calls ${summary.effective.maxModelCalls}${capSource(summary.configured.maxModelCalls, summary.multiplier)}`);
  }
  if (summary.effective.maxBudgetTokens !== undefined) {
    parts.push(`tokens ${summary.effective.maxBudgetTokens}${capSource(summary.configured.maxBudgetTokens, summary.multiplier)}`);
  }
  if (summary.multiplier !== 1 && parts.length === 0) {
    parts.push(`budget multiplier ${summary.multiplier}`);
  }
  return parts;
}

function capSource(configured: number | undefined, multiplier: number): string {
  if (configured === undefined || multiplier === 1) {
    return "";
  }
  return ` (configured ${configured}, multiplier ${multiplier})`;
}

function renderBudgetEvent(event: BudgetLimitEvent): string {
  return `stage ${event.stage} ${event.kind} ${event.actual}/${event.limit}`;
}

function renderContextPressure(summary: BudgetSummary): string[] {
  const pressure = summary.contextPressure;
  if (pressure === undefined) {
    return [];
  }
  const parts: string[] = [];
  if (pressure.toolBudgetRejections > 0) {
    parts.push(`${pressure.toolBudgetRejections} tool-budget rejection${pressure.toolBudgetRejections === 1 ? "" : "s"}`);
  }
  if (pressure.toolBudgetExtensions !== undefined && (pressure.toolBudgetExtensions.granted > 0 || pressure.toolBudgetExtensions.denied > 0)) {
    const extensionParts = [`${pressure.toolBudgetExtensions.granted} source-budget extension${pressure.toolBudgetExtensions.granted === 1 ? "" : "s"}`];
    if (pressure.toolBudgetExtensions.denied > 0) {
      extensionParts.push(`${pressure.toolBudgetExtensions.denied} denied`);
    }
    if (pressure.toolBudgetExtensions.resultChars > 0) {
      extensionParts.push(`${pressure.toolBudgetExtensions.resultChars} chars`);
    }
    parts.push(extensionParts.join(" / "));
  }
  if (pressure.degradedToolResults > 0) {
    parts.push(`${pressure.degradedToolResults} degraded tool result${pressure.degradedToolResults === 1 ? "" : "s"}`);
  }
  if (pressure.degradedHunks > 0) {
    parts.push(`${pressure.degradedHunks} degraded hunk${pressure.degradedHunks === 1 ? "" : "s"}`);
  }
  if (pressure.unresolvedNotes.omitted > 0) {
    parts.push(`${pressure.unresolvedNotes.omitted} unresolved note${pressure.unresolvedNotes.omitted === 1 ? "" : "s"} suppressed`);
  }
  return parts;
}

function renderModel(model: ReviewRunStats["model"]): string | undefined {
  if (model === undefined) {
    return undefined;
  }
  const provider = model.provider?.trim();
  const id = model.id?.trim();
  const reasoning = model.reasoning?.trim();
  const parts: string[] = [];
  if (provider && id) {
    parts.push(provider, id);
  } else if (provider) {
    parts.push(provider);
  } else if (id) {
    parts.push(id);
  }
  if (reasoning) {
    parts.push(reasoning);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function formatElapsed(elapsedMs: number): string {
  const ms = Math.max(0, Math.round(elapsedMs));
  if (ms < 1000) {
    return `${ms}ms`;
  }

  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}
