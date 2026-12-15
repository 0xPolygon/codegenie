import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/config-loader.js";
import { defaultConfig } from "../src/config/schema.js";
import { resolveEvalCaseConfig } from "../src/evals/eval-runner.js";
import type { LlmStructuredRequest } from "../src/llm/llm-runner.js";
import { BudgetLedger, runReview } from "../src/pipeline/review-runner.js";
import type { ConfigSource } from "../src/types.js";
import { commitAll, initRepo, nullTelemetry, writeRepoFile } from "./helpers/git.js";

const minute = 60_000;
const defaults: Record<string, ConfigSource> = {
  "review.maxBudgetTokens": "defaults",
  "review.maxTime": "defaults",
  "review.maxModelCalls": "defaults"
};

function admitPackets(budget: BudgetLedger, planned = 10, admitted = 2): void {
  budget.setPlannedStage7Packets(planned);
  for (let i = 0; i < admitted; i += 1) budget.recordStage7PacketAdmission();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("budget extension for planned packets", () => {
  afterEach(() => vi.useRealTimers());

  it("allows the blocked reservation with one extension and retains the tail reserve", () => {
    const event = vi.fn();
    const budget = new BudgetLedger({ ...defaultConfig,
      review: { ...defaultConfig.review, budgetBoost: 2, maxBudgetTokens: 100, maxModelCalls: 50 }
    }, { ...nullTelemetry(), event }, defaults);
    admitPackets(budget);
    budget.recordUsage({ stage: 7, totalTokens: 169, providerCalls: 1 });

    expect(budget.reserve(7, 2)).toBe("ok");
    budget.releaseReservation(7, 2);
    expect(budget.summary()).toMatchObject({
      configured: { maxBudgetTokens: 100, maxModelCalls: 50, timeoutMs: 30 * minute },
      effective: { maxBudgetTokens: 1_000, maxModelCalls: 500, timeoutMs: 150 * minute },
      extension: { reason: "max_budget_tokens", factor: 5, plannedPackets: 10, admittedPackets: 2 },
      dispatchBlocks: []
    });
    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "budget_extended_for_plan",
      data: { reason: "max_budget_tokens", factor: 5, plannedPackets: 10, admittedPackets: 2,
        maxBudgetTokens: 1_000, maxModelCalls: 500, maxTimeMs: 150 * minute } }));

    budget.recordUsage({ stage: 7, totalTokens: 681, providerCalls: 1 });
    expect(budget.checkpoint(7)).toBe("exhausted");
    expect(budget.stopSnapshot()).toMatchObject({ maxBudgetTokens: 1_000, reservedTokens: 150, hardTimeoutMs: 300 * minute });
    expect(budget.reserve(9, 150)).toBe("ok");
    expect(event.mock.calls.filter(([entry]) => entry.message === "budget_extended_for_plan")).toHaveLength(1);
  });

  it("extends the default runtime on a soft stop and preserves an explicitly configured token limit", () => {
    vi.useFakeTimers();
    const budget = new BudgetLedger(defaultConfig, undefined, { ...defaults, "review.maxBudgetTokens": "user-config" });
    admitPackets(budget);
    vi.advanceTimersByTime(27 * minute + 1);

    expect(budget.checkpoint(7)).toBe("ok");
    expect(budget.extensionSnapshot()).toMatchObject({ reason: "runtime_reserved_tail", maxTimeMs: 150 * minute, maxBudgetTokens: 16_000_000 });
    expect(budget.reserve(7, 13_600_001)).toBe("exhausted");
    expect(budget.stopSnapshot()).toMatchObject({ reason: "max_budget_tokens", maxBudgetTokens: 16_000_000 });
  });

  it("extends the default token cap and leaves an explicit runtime unchanged", () => {
    const extendTime = vi.fn();
    const budget = new BudgetLedger(defaultConfig, undefined, { ...defaults, "review.maxTime": "cli" }, extendTime);
    admitPackets(budget);

    expect(budget.reserve(7, 13_600_001)).toBe("ok");
    expect(budget.extensionSnapshot()).toMatchObject({ maxTimeMs: 30 * minute, maxBudgetTokens: 80_000_000 });
    expect(extendTime).not.toHaveBeenCalled();
  });

  it("keeps same-value CLI, user, repository, and eval caps explicit", () => {
    const repoRoot = initRepo();
    const homeOverride = mkdtempSync(path.join(tmpdir(), "codegenie-budget-home-"));
    try {
      writeRepoFile(homeOverride, "config.toml", "[review]\nmaxBudgetTokens = 16000000\n");
      writeRepoFile(repoRoot, "codegenie.toml", "[review]\nmaxTime = 30\n");
      const normal = loadConfig({ repoRoot, homeOverride, env: {}, cli: { maxTimeMs: 30 * minute } });
      expect(normal.sources).toMatchObject({ "review.maxBudgetTokens": "user-config", "review.maxTime": "cli" });
      const base = loadConfig({ repoRoot, homeOverride, env: {}, loadRepoConfig: false });
      expect(resolveEvalCaseConfig(base.config, { name: "fixture" }, repoRoot, undefined, base.sources).sources)
        .toMatchObject({ "review.maxBudgetTokens": "user-config", "review.maxTime": "repo-config" });
      expect(resolveEvalCaseConfig(base.config, { name: "fixture", review: { maxBudgetTokens: 16_000_000, maxTimeMinutes: 30 } }, repoRoot, undefined, base.sources).sources)
        .toMatchObject({ "review.maxBudgetTokens": "eval-case", "review.maxTime": "eval-case" });
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(homeOverride, { recursive: true, force: true });
    }
  });

  it("leaves ordinary work on the existing limits when it fits", () => {
    const event = vi.fn();
    const budget = new BudgetLedger(defaultConfig, { ...nullTelemetry(), event }, defaults);
    admitPackets(budget);
    expect(budget.reserve(7, 20_000)).toBe("ok");
    expect(budget.summary().effective).toEqual({ timeoutMs: 30 * minute, maxBudgetTokens: 16_000_000 });
    expect(budget.extensionSnapshot()).toBeUndefined();
    expect(event).not.toHaveBeenCalled();
  });

  it.each([
    { stage: 9, admitted: 2, sources: defaults, tokens: 16_000_001 },
    { stage: 10, admitted: 2, sources: defaults, tokens: 16_000_001 },
    { stage: 7, admitted: 10, sources: defaults, tokens: 13_600_001 },
    { stage: 7, admitted: 0, sources: defaults, tokens: 13_600_001 },
    { stage: 7, admitted: 2, sources: { ...defaults, "review.maxBudgetTokens": "eval-case" as const }, tokens: 13_600_001 },
    { stage: 7, admitted: 2, sources: undefined, tokens: 13_600_001 }
  ])("keeps the boundary when extension is ineligible at stage $stage after $admitted packets", ({ stage, admitted, sources, tokens }) => {
    const budget = new BudgetLedger(defaultConfig, undefined, sources);
    admitPackets(budget, 10, admitted);
    expect(budget.reserve(stage, tokens)).toBe("exhausted");
    expect(budget.extensionSnapshot()).toBeUndefined();
  });

  it("moves the run abort to twice the extended soft limit, measured from run start", async () => {
    const repo = initRepo();
    for (const file of ["a.ts", "b.ts"]) writeRepoFile(repo, file, "export const value = 1;\n");
    commitAll(repo, "base");
    for (const file of ["a.ts", "b.ts"]) writeRepoFile(repo, file, "export const value = 2;\n");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const firstStarted = deferred<void>();
    const firstComplete = deferred<void>();
    const secondStarted = deferred<AbortSignal>();
    let packets = 0;
    const events = vi.fn();
    try {
      const result = runReview({ mode: "uncommitted" }, { ...defaultConfig,
        review: { ...defaultConfig.review, concurrency: 1, perPassTimeoutMs: 180 * minute }
      }, { repoRoot: repo, configSources: defaults, onTelemetryEvent: events, runner: {
        async runStructured<T>(request: LlmStructuredRequest<T>): Promise<T> {
          if (request.stage === 5) return { diffUnderstanding: { declaredIntent: "fixture", inferredBehavior: "fixture" }, coverage: [] } as T;
          expect(request.stage).toBe(7);
          if (++packets === 1) {
            firstStarted.resolve();
            await firstComplete.promise;
            return { reviewStatus: "no_findings", noFindingReason: "Reviewed the fixture.", findings: [], followUpHints: [], uncertainties: [] } as T;
          }
          const signal = request.signal!;
          secondStarted.resolve(signal);
          return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
      } }).catch(error => error);

      await firstStarted.promise;
      const blockAt = 27 * minute + 1;
      await vi.advanceTimersByTimeAsync(blockAt);
      firstComplete.resolve();
      const signal = await secondStarted.promise;
      expect(events).toHaveBeenCalledWith(expect.objectContaining({ message: "budget_extended_for_plan",
        data: expect.objectContaining({ admittedPackets: 1, factor: 2, maxTimeMs: 60 * minute }) }));
      await vi.advanceTimersByTimeAsync(120 * minute - blockAt - 1);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(await result).toMatchObject({ code: "timeout" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
