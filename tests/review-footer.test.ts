import { describe, expect, it, vi } from "vitest";
import { reviewFooter } from "../src/util/review-footer.js";
import { renderMarkdownReview } from "../src/output/markdown-renderer.js";
import type { ReviewResult } from "../src/types.js";
import { capTerminalBody } from "../src/github-action/render.js";
import type { BudgetSummary, ReviewRunStats } from "../src/types.js";

const provenance = { version: "0.12.0", commit: "7f1e4dbda712", runUrl: "https://github.com/a/b/actions/runs/1" };
const model: ReviewRunStats = { model: { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214", reasoning: "high" } };
const summary = (usage: Partial<BudgetSummary["usage"]>): BudgetSummary => ({ completeness: "complete", partialReasons: [], multiplier: 1, configured: { timeoutMs: 100 }, effective: { timeoutMs: 100 }, usage: { modelCalls: 1, totalTokens: 42, byStage: [], ...usage }, overruns: [], dispatchBlocks: [] });

describe("review footer", () => {
  it("shows billed provider cost and configured model and effort", () => {
    expect(reviewFooter(provenance, { runStats: model, budgetSummary: summary({ costUSD: 0.38, costSource: "billed" }) })).toBe(
      "— codegenie v0.12.0 (`7f1e4dbda7`) · openrouter/deepseek/deepseek-v4.1-flash-1214 · high · $0.38 · [View Workflow Job](https://github.com/a/b/actions/runs/1)"
    );
  });
  it("labels catalog and mixed-source totals as estimates", () => {
    expect(reviewFooter(provenance, { runStats: model, budgetSummary: summary({ costUSD: 0.38, costSource: "estimate" }) })).toContain("· ≈$0.38 ·");
    expect(reviewFooter(provenance, { runStats: model, budgetSummary: summary({ costUSD: 0.38 }) })).toContain("· ≈$0.38 ·");
  });
  it("never treats an unknown cost as a zero total", () => {
    const footer = reviewFooter(provenance, { runStats: model, budgetSummary: summary({ costUSD: 0, unknownCostCalls: 1 }) });
    expect(footer).toContain("· cost unknown ·");
    expect(footer).not.toContain("$0.00");
  });
  it("counts distinct other models used and omits unavailable effort", () => {
    const stats: ReviewRunStats = { model: { provider: "openrouter", id: "main" }, usedModels: [{ provider: "openrouter", id: "main" }, { provider: "openrouter", id: "other" }, { provider: "openrouter", id: "other" }] };
    expect(reviewFooter(provenance, { runStats: stats })).toContain("openrouter/main +1 more · [View");
  });
  it("renders the same footer in the report and Action status body", () => {
    const review = { summary: "done", noFindings: true, findings: [], summaryOnlyFindings: [], needsHumanAttention: [],
      coverage: { totalHunks: 0, reviewedHunks: 0, skippedHunks: 0, failedHunks: 0, coverageByLevel: { deep: 0, normal: 0, light: 0, skip: 0 }, degradedPlanning: false, budgetStopped: false, verificationIncompleteCount: 0, partial: false, reasons: [] },
      runStats: { ...model, codegenie: { version: "0.12.0", commit: "7f1e4dbda712" } }, budgetSummary: summary({ costUSD: 0.38, costSource: "billed" }) } as ReviewResult;
    vi.stubEnv("GITHUB_SERVER_URL", "https://github.com");
    vi.stubEnv("GITHUB_REPOSITORY", "example/repo");
    vi.stubEnv("GITHUB_RUN_ID", "123");
    try { expect(renderMarkdownReview(review)).not.toContain("https://github.com/"); }
    finally { vi.unstubAllEnvs(); }
    const report = renderMarkdownReview(review, provenance.runUrl);
    const footer = reviewFooter(provenance, review);
    expect(report.trimEnd().endsWith(footer)).toBe(true);
    expect(capTerminalBody(report, provenance.runUrl, 100).body.endsWith(footer)).toBe(true);
  });
  it("keeps the recorded model for a cache-only review without inventing a price", () => {
    const stats: ReviewRunStats = { ...model, usedModels: [{ provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" }] };
    const footer = reviewFooter(provenance, { runStats: stats, budgetSummary: summary({ modelCalls: 0 }) });
    expect(footer).toContain("openrouter/deepseek/deepseek-v4.1-flash-1214 · high");
    expect(footer).not.toContain("$0.00");
  });
  it("preserves one complete footer when status body truncates", () => {
    const footer = reviewFooter(provenance, { runStats: model, budgetSummary: summary({ costUSD: 0.38, costSource: "billed" }) });
    const capped = capTerminalBody(`${"text\n".repeat(20000)}\n\n${footer}`, provenance.runUrl, 100);
    expect(capped.truncated).toBe(true);
    expect(capped.body.endsWith(footer)).toBe(true);
    expect(capped.body.match(/View Workflow Job/gu)).toHaveLength(1);
  });
});
