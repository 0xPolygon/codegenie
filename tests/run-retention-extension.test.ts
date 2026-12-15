import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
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
