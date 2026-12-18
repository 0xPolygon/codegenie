import { describe, expect, it } from "vitest";
import type { RunCoverageStatus } from "../src/types.js";
import { renderBudgetStopNotice, renderCoverageSummaryLines } from "../src/util/coverage-summary.js";
import { BUDGET_SKIPPED_REASON } from "../src/util/coverage-reasons.js";

describe("coverage summary", () => {
  it.each([
    [45.5, "45.5"],
    [0.1, "0.1"]
  ])("preserves a configured max time of %s minutes in the budget notice", (minutes, expected) => {
    const notice = renderBudgetStopNotice(runtimeStoppedCoverage(minutes * 60_000));

    expect(notice).toContain(`max time of ${expected} minutes`);
  });

  it("does not attribute a failed hunk to a later verification budget stop", () => {
    const coverage = runtimeStoppedCoverage(1_800_000);
    const lines = renderCoverageSummaryLines({ ...coverage, totalHunks: 2, reviewedHunks: 1, excludedHunks: 0,
      budgetStop: { ...coverage.budgetStop!, stage: 9 } });

    expect(lines[0]).toBe("**Partial review:** 1 hunk did not complete review.");
    expect(lines).toContain("**Incomplete work:** failed 1.");
  });

  it("preserves the budget headline for legacy records with explicit budget-only gaps", () => {
    const lines = renderCoverageSummaryLines({
      ...runtimeStoppedCoverage(1_800_000),
      unreviewedHunksByPath: [{ path: "a.ts", hunks: 1, reason: BUDGET_SKIPPED_REASON }]
    });

    expect(lines[0]).toBe("**Partial review:** 1 hunk was not reviewed because budget was exhausted before dispatch.");
  });

  it("renders untrusted incomplete reasons as inert inline code while preserving underscores", () => {
    const lines = renderCoverageSummaryLines({
      ...runtimeStoppedCoverage(1_800_000),
      budgetStopped: false,
      unreviewedHunksByPath: [
        { path: "src/a.ts", hunks: 1, reason: "incomplete: unfinished caller ![tracking](https://example.invalid/pixel)" },
        { path: "src/b.ts", hunks: 1, reason: "incomplete: caller `err_body` [click](https://example.invalid) <img src=x>" },
        {
          path: "src/c.ts",
          hunks: 2,
          reason: `multiple reasons: ${BUDGET_SKIPPED_REASON}; incomplete: part1; ![tracking](https://example.invalid/pixel)`
        }
      ]
    });

    expect(lines).toContain("- `src/a.ts`: 1 hunk (incomplete: `unfinished caller ![tracking](https://example.invalid/pixel)`)");
    expect(lines).toContain("- `src/b.ts`: 1 hunk (incomplete: ``caller `err_body` [click](https://example.invalid) <img src=x>``)");
    expect(lines).toContain("- `src/c.ts`: 2 hunks (multiple reasons: budget stopped before dispatch; incomplete: `part1`; `![tracking](https://example.invalid/pixel)`)");
  });
});

function runtimeStoppedCoverage(timeoutMs: number): RunCoverageStatus {
  return {
    totalHunks: 1,
    reviewedHunks: 0,
    skippedHunks: 0,
    failedHunks: 1,
    coverageByLevel: { deep: 0, normal: 1, light: 0, skip: 0 },
    degradedPlanning: false,
    budgetStopped: true,
    budgetStop: {
      reason: "runtime_reserved_tail",
      stage: 7,
      elapsedMs: timeoutMs,
      timeoutMs,
      hardTimeoutMs: timeoutMs * 2,
      remainingRuntimeMs: 0,
      reservedTailRuntimeMs: 0,
      modelCalls: 0,
      inFlightModelCalls: 0,
      projectedModelCalls: 0,
      totalTokens: 0,
      inFlightTokens: 0,
      projectedTokens: 0
    },
    verificationIncompleteCount: 0,
    partial: true,
    reasons: []
  };
}
