import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import type { PiAiAdapter } from "../src/llm/llm-runner.js";
import { runReview } from "../src/pipeline/review-runner.js";
import { canonicalArtifactPath } from "../src/telemetry/run-artifacts.js";
import type { ReviewPacket, ReviewResult, TelemetryEvent } from "../src/types.js";
import { commitAll, initRepo, writeRepoFile } from "./helpers/git.js";

const budgetAdapter: PiAiAdapter = {
  resolveModel: () => ({ provider: "scripted", id: "scripted-model", raw: { id: "scripted-model", api: "faux" } }),
  async complete(_model, _context, { submitToolName }) {
    if (submitToolName === undefined) {
      return {
        role: "assistant", provider: "scripted", model: "scripted-model", stopReason: "stop",
        usage: { input: 1, output: 1, totalTokens: 2 },
        content: [{ type: "text", text: "No concrete bugs found." }]
      };
    }
    const submissions: Record<string, Record<string, unknown>> = {
      submit_plan: { diffUnderstanding: { declaredIntent: "fixture", inferredBehavior: "fixture" }, coverage: [] },
      submit_review: { reviewStatus: "no_findings", noFindingReason: "Reviewed the change.", findings: [], followUpHints: [], uncertainties: [] },
      submit_composition: { summary: "No credible findings.", composedFindings: [] }
    };
    const payload = submissions[submitToolName];
    if (payload === undefined) throw new Error(`Unexpected submit tool ${submitToolName}`);
    return {
      role: "assistant", provider: "scripted", model: "scripted-model", stopReason: "toolUse",
      usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: submitToolName, name: submitToolName, arguments: payload, argumentParse: { state: "strict" } }]
    };
  },
  validateToolCall: (_tools, call) => call.arguments
};

function readEvents(runDir: string): TelemetryEvent[] {
  return readFileSync(path.join(runDir, "events.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
}

function assertReservationSkip(review: ReviewResult, runDir: string): void {
  const skippedEvents = readEvents(runDir).filter(event => event.stage === 7 && event.message === "packet_review_not_dispatched");
  expect(skippedEvents.length).toBeGreaterThan(0);
  expect(review.health?.status).toBe("incomplete");
  for (const event of skippedEvents) {
    expect(event.data).toMatchObject({ errorCode: "budget_exhausted" });
    expect(review.health?.diagnostics).toContainEqual(expect.objectContaining({
      workItem: event.packetId, code: "budget_exhausted", kind: "incomplete"
    }));
  }
  expect(review.coverage.reviewedHunks).toBe(1);
  expect(review.coverage.budgetStop).toMatchObject({ reason: "max_budget_tokens", stage: 7 });
  const packetDir = path.join(runDir, "stages", "06-packets", "packets");
  const packets = readdirSync(packetDir).filter(name => name.endsWith(".json"))
    .map(name => JSON.parse(readFileSync(path.join(packetDir, name), "utf8")) as ReviewPacket);
  const skippedIds = new Set(skippedEvents.map(event => event.packetId));
  const hunkIds = packets.filter(packet => skippedIds.has(packet.id)).flatMap(packet => packet.hunks.map(hunk => hunk.hunkId));
  expect(hunkIds.length).toBeGreaterThan(0);
  expect(review.coverage).toMatchObject({ skippedHunks: hunkIds.length, excludedHunks: 0, failedHunks: 0 });
  const { records } = JSON.parse(readFileSync(path.join(runDir, canonicalArtifactPath("coverage.json")), "utf8"));
  for (const hunkId of hunkIds) {
    expect(records).toContainEqual(expect.objectContaining({ hunkId, status: "skipped", reason: "budget_stopped before dispatch" }));
  }
}

describe("Stage 7 token reservations", () => {
  let repo: string;
  let home: string;
  let largestPacketTokens: number;

  function run(name: string, maxBudgetTokens = defaultConfig.review.maxBudgetTokens, hints?: string) {
    return runReview({ mode: "uncommitted" }, {
      ...defaultConfig,
      review: { ...defaultConfig.review, concurrency: 1, ...(maxBudgetTokens !== undefined ? { maxBudgetTokens } : {}) },
      llm: { provider: "scripted", model: "scripted-model", maxConcurrentCalls: 1 },
      telemetry: { ...defaultConfig.telemetry, enabled: true }
    }, {
      repoRoot: repo, codegenieHome: home, runArtifactDir: path.join(home, name), piAdapter: budgetAdapter,
      ...(hints !== undefined ? { reviewContext: { hints } } : {})
    });
  }

  beforeAll(async () => {
    repo = initRepo();
    home = mkdtempSync(path.join(tmpdir(), "codegenie-reservation-budget-"));
    writeRepoFile(repo, "brief.ts", "export const value = 1;\n");
    writeRepoFile(repo, "detailed.ts", "export const details = [];\n");
    commitAll(repo, "Initial values");
    writeRepoFile(repo, "brief.ts", "export const value = 20;\n");
    const details = Array.from({ length: 24 }, (_, index) => `  "${index}: ${"more context ".repeat(9)}",`).join("\n");
    writeRepoFile(repo, "detailed.ts", `export const details = [\n${details}\n];\n`);

    await run("calibration");
    const packetCalls = readEvents(path.join(home, "calibration"))
      .filter(event => event.stage === 7 && event.message === "model_call_started" && event.data?.stage7Phase === "review");
    expect(packetCalls).toHaveLength(2);
    const maxPromptChars = Math.max(...packetCalls.map(event => Number(event.data?.promptChars)));
    largestPacketTokens = Math.ceil(maxPromptChars / 4);
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it("marks a reservation denial incomplete without reviewer context and records the unreviewed hunks", async () => {
    // Leave the larger packet 256 tokens short after the 15% tail reserve.
    const budget = Math.ceil((largestPacketTokens - 256) / 0.85);
    const review = await run("no-context-limit", budget);
    assertReservationSkip(review, path.join(home, "no-context-limit"));
  });

  it("reports unreviewed packet hunks when 4,000 characters of hints exceed the Stage 7 token budget", async () => {
    // Give the larger packet 256 tokens of headroom after the tail reserve.
    const budget = Math.ceil((largestPacketTokens + 256) / 0.85);
    const control = await run("control", budget);
    expect(control.coverage).toMatchObject({ reviewedHunks: 2, budgetStopped: false });

    const review = await run("with-hints-limit", budget, "h".repeat(4000));
    assertReservationSkip(review, path.join(home, "with-hints-limit"));
  });
});
