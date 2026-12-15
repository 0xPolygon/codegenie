import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { BudgetLedger } from "../src/pipeline/review-runner.js";
import { createRunTelemetry } from "../src/telemetry/run-artifacts.js";
import { extendRunSeal, sealAndPruneRuns } from "../src/telemetry/run-retention.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: vi.fn<typeof fs.writeFileSync>((target, data, options) => {
      if (typeof target === "number" || (typeof target === "string" && /\.codegenie-run\..+\.tmp$/u.test(target))) {
        fs.writeFileSync(target, String(data).slice(0, 10), options);
        throw Object.assign(new Error("write stopped after ten bytes"), { code: "ENOSPC" });
      }
      fs.writeFileSync(target, data, options);
    })
  };
});

it("removes a partially written retention seal and keeps the original seal", () => {
  const root = mkdtempSync(path.join(tmpdir(), "codegenie-retention-extension-"));
  const runsRoot = path.join(root, "runs");
  const runId = "20260101-000000-12345678";
  const runDir = path.join(runsRoot, runId);
  const codegenieHome = path.join(root, "home");
  const startedAtMs = Date.parse("2026-01-01T00:00:00Z");
  const sealPath = path.join(runDir, ".codegenie-run");
  try {
    mkdirSync(runDir, { recursive: true });
    expect(sealAndPruneRuns({ runsRoot, runId, startedAtMs, nowMs: startedAtMs, maxTimeMs: 1_800_000,
      retainRuns: 1, codegenieHome }).failures).toEqual([]);
    const original = readFileSync(sealPath);
    expect(() => extendRunSeal(runDir, runId, startedAtMs, 3_600_000, codegenieHome)).toThrow(/ten bytes/u);
    expect(readdirSync(runDir)).toEqual([".codegenie-run"]);
    expect(readFileSync(sealPath)).toEqual(original);
    expect(writeFileSync).toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps the ledger's original runtime and hard deadline when telemetry cannot extend the seal", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "codegenie-retention-telemetry-"));
  const minute = 60_000;
  const started = Date.parse("2026-01-01T00:00:00Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(started);
  try {
    const run = createRunTelemetry({
      telemetryConfig: { ...defaultConfig.telemetry, enabled: true, runDir: path.join(root, "runs") },
      maxTimeMs: 30 * minute,
      codegenieHome: path.join(root, "home")
    });
    const { runDir } = await run.attachRunDirectory(root);
    const sealPath = path.join(runDir, ".codegenie-run");
    const original = readFileSync(sealPath);
    const extendTime = vi.fn(run.extendRunLiveness);
    const budget = new BudgetLedger(defaultConfig, run.recorder, {
      "review.maxBudgetTokens": "defaults", "review.maxTime": "defaults"
    }, extendTime);
    budget.setPlannedStage7Packets(2);
    budget.recordStage7PacketCompletion();

    vi.setSystemTime(started + 27 * minute + 1);
    expect(budget.checkpoint(7)).toBe("exhausted");
    expect(extendTime).toHaveBeenCalledExactlyOnceWith(60 * minute);
    expect(extendTime).toHaveReturnedWith(false);
    expect(readFileSync(sealPath)).toEqual(original);
    expect(readdirSync(runDir).filter(name => name.startsWith(".codegenie-run"))).toEqual([".codegenie-run"]);
    expect(budget.summary().effective).toEqual({ maxBudgetTokens: 16_000_000, timeoutMs: 30 * minute });
    expect(budget.extensionSnapshot()).toBeUndefined();
    expect(budget.stopSnapshot()).toMatchObject({ reason: "runtime_reserved_tail", hardTimeoutMs: 60 * minute });
    await run.recorder.flush();
    const events = readFileSync(path.join(runDir, "events.jsonl"), "utf8");
    expect(events).toContain("run retention seal extension failed");
    expect(events).not.toContain("budget_extended_for_plan");

    vi.setSystemTime(started + 60 * minute);
    expect(() => budget.checkpoint(7)).toThrow("review run exceeded hard timeout");
  } finally {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});
