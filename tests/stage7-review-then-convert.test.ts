import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import type {
  LlmRunner,
  LlmStructuredRequest,
  LlmTextRequest,
  PiAiAdapter,
  PiAssistantMessage,
  ToolDefinition
} from "../src/llm/llm-runner.js";
import { createModelCallCache } from "../src/llm/model-call-cache.js";
import { createPiRunner } from "../src/llm/pi-runner.js";
import { SubmitPacketReviewSchema, type SubmitPacketReview } from "../src/llm/schemas.js";
import { runLensPackets } from "../src/pipeline/lens-runner.js";
import { verifyFindings } from "../src/pipeline/verifier.js";
import { buildLensRegistry } from "../src/skills/lens-registry.js";
import {
  createPromptBuilder,
  PROMPT_TEMPLATE_VERSIONS,
  STAGE7_CONVERT_PROMPT_VERSION,
  STAGE7_TEXT_FINISH
} from "../src/skills/prompt-builder.js";
import { loadSkills } from "../src/skills/skill-loader.js";
import { createRunTelemetry } from "../src/telemetry/run-artifacts.js";
import type {
  CodegenieConfig,
  RepositoryTools,
  ReviewPacket,
  TelemetryEvent,
  ToolResultMeta,
  UnifiedDiff
} from "../src/types.js";
import { CodegenieError } from "../src/util/errors.js";
import { commitAll, initRepo, nullTelemetry, writeRepoFile } from "./helpers/git.js";
import { validateToolCall } from "./helpers/pi-validation.js";

const noopLogger = { debug() {}, info() {}, warn() {}, error() {} };

function samplePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  const base: ReviewPacket = {
    id: "pkt-rtc-1",
    kind: "hunk",
    path: "src/math.ts",
    fileStatus: "modified",
    language: "typescript",
    lenses: ["lang/typescript", "core/code-review"],
    coverage: "normal",
    reviewPriority: "normal",
    dispatchRank: [1, -1],
    reviewProfile: "standard",
    contextQuality: "full",
    prSummary: "Simplify divide helper (1 changed file, 1 reviewable hunk, +1/-1).",
    context: { path: "src/math.ts" },
    contextText: "export function divide(a: number, b: number) { return a / b; }",
    intentText: "Simplify divide helper.",
    hunks: [{
      hunkId: "h1",
      header: "@@ -1,3 +1,3 @@",
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 3,
      changedOldLineNumbers: [2],
      changedNewLineNumbers: [2],
      contentWithLineNumbers: "1 1  export function divide(a: number, b: number) {\n2 - -  return a / Math.max(1, b);\n- 2 +  return a / b;\n3 3  }",
      lines: [
        { kind: "context", oldLine: 1, newLine: 1, content: "export function divide(a: number, b: number) {" },
        { kind: "delete", oldLine: 2, content: "  return a / Math.max(1, b);" },
        { kind: "add", newLine: 2, content: "  return a / b;" },
        { kind: "context", oldLine: 3, newLine: 3, content: "}" }
      ],
      truncated: false
    }],
    packetSymbols: [],
    symbolFacts: [],
    relevantTests: [],
    relatedChangedContext: [],
    surroundingContextHints: [],
    attentionNotes: ["Check zero divisor callers."],
    labels: [],
    isDeletedContent: false,
    toolBudget: { maxInvestigationRounds: 3, maxResultChars: 10_000, maxDiscoveryResultChars: 2_000 }
  };
  return Object.assign(base, overrides);
}

function sampleDiff(): UnifiedDiff {
  return {
    files: [{
      path: "src/math.ts",
      status: "modified",
      isBinary: false,
      language: "typescript",
      hunks: [{
        id: "h1",
        path: "src/math.ts",
        hunkHash: "h1-hash",
        header: "@@ -1,3 +1,3 @@",
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          { kind: "context", oldLineNumber: 1, newLineNumber: 1, content: "export function divide(a: number, b: number) {" },
          { kind: "delete", oldLineNumber: 2, content: "  return a / Math.max(1, b);" },
          { kind: "add", newLineNumber: 2, content: "  return a / b;" },
          { kind: "context", oldLineNumber: 3, newLineNumber: 3, content: "}" }
        ]
      }]
    }]
  };
}

const okMeta: ToolResultMeta = { backend: "text", precision: "exact", truncated: false, degraded: false };

function sampleTools(readResult = "1\texport function divide(a: number, b: number) { return a / b; }"): RepositoryTools {
  return {
    readRange: async () => ({ text: readResult, meta: okMeta }),
    searchFiles: async () => ({ results: [], meta: okMeta }),
    listFiles: async () => ({ paths: [], meta: okMeta }),
    findLikelyTests: async () => ({ paths: [], meta: okMeta }),
    readSymbol: async () => ({ text: "", meta: okMeta }),
    findDefinition: async () => ({ text: "", meta: okMeta }),
    findReferences: async () => ({ results: [], meta: okMeta })
  } as unknown as RepositoryTools;
}

function scriptedTextMessage(text: string, stopReason: PiAssistantMessage["stopReason"] = "stop"): PiAssistantMessage {
  return {
    role: "assistant",
    provider: "scripted",
    model: "scripted-model",
    content: text.length > 0 ? [{ type: "text", text }] : [],
    usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0.001 } },
    stopReason,
    timestamp: 0
  };
}

function scriptedToolMessage(
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
): PiAssistantMessage {
  return {
    role: "assistant",
    provider: "scripted",
    model: "scripted-model",
    content: calls.map((call) => ({
      type: "toolCall" as const,
      id: call.id,
      name: call.name,
      arguments: call.arguments,
      ...(call.name.startsWith("submit_") ? { argumentParse: { state: "strict" as const } } : {})
    })),
    usage: { input: 20, output: 10, totalTokens: 30, cost: { total: 0.001 } },
    stopReason: "toolUse",
    timestamp: 0
  };
}

function testConfig(): CodegenieConfig {
  return {
    ...defaultConfig,
    llm: { provider: "scripted", model: "scripted-model", maxConcurrentCalls: 1 },
    review: { ...defaultConfig.review, concurrency: 1 }
  };
}

describe("Plan 150: Stage 7 review-then-convert", () => {
  describe("Step 1: systemPrompt plumbing, cache keys, debug capture, and text telemetry", () => {
    it("omits systemPrompt when unset, busts cache when systemPrompt changes, and captures systemPrompt + stage7Phase in debug and model-calls", async () => {
      const repoRoot = initRepo();
      writeRepoFile(repoRoot, "app.ts", "export const x = 1;\n");
      commitAll(repoRoot, "init");
      const runDir = mkdtempSync(path.join(tmpdir(), "codegenie-plan150-sys-"));
      try {
        const telemetry = createRunTelemetry({
          telemetryConfig: { ...defaultConfig.telemetry, enabled: true, debugTrace: true, runDir }
        });
        const attached = await telemetry.attachRunDirectory(runDir);
        const attachedDir = attached.runDir;
        const cache = await createModelCallCache({
          dir: path.join(repoRoot, ".codegenie", "cache"),
          repoRoot,
          runFingerprint: "plan150-sys",
          logger: noopLogger,
          telemetry: telemetry.recorder
        });

        const seenContexts: Array<{ systemPrompt?: string; submitToolName?: string; toolNames: string[] }> = [];
        const complete = vi.fn(async (_model, context, options) => {
          seenContexts.push({
            systemPrompt: context.systemPrompt,
            submitToolName: options.submitToolName,
            toolNames: context.tools.map((t: { name: string }) => t.name)
          });
          if (options.submitToolName === undefined) {
            return scriptedTextMessage(`review for ${context.systemPrompt ?? "none"}`);
          }
          return scriptedToolMessage([{
            id: "submit-1",
            name: "submit_review",
            arguments: {
              reviewStatus: "no_findings",
              noFindingReason: `converted for ${context.systemPrompt ?? "none"}`,
              findings: [],
              followUpHints: [],
              uncertainties: []
            }
          }]);
        });
        const adapter: PiAiAdapter = {
          resolveModel: () => ({ provider: "scripted", id: "scripted-model", raw: { id: "scripted-model", api: "faux" } }),
          complete,
          validateToolCall
        };
        const runner = createPiRunner({
          llmConfig: { provider: "scripted", model: "scripted-model", maxConcurrentCalls: 1 },
          telemetry: telemetry.recorder,
          logger: noopLogger,
          runSignal: new AbortController().signal,
          adapter,
          cache,
          hooks: { checkpoint: () => "ok", onUsage() {} }
        });

        const baseStructured: LlmStructuredRequest<SubmitPacketReview> = {
          stage: 7,
          prompt: "same user prompt",
          schema: SubmitPacketReviewSchema,
          templateVersion: STAGE7_CONVERT_PROMPT_VERSION,
          timeoutMs: 10_000,
          telemetryContext: { packetId: "pkt-1", stage7Phase: "convert" }
        };

        // 1. Without systemPrompt: context.systemPrompt is undefined, second call hits cache.
        await runner.runStructured(baseStructured);
        await runner.runStructured(baseStructured);
        expect(complete).toHaveBeenCalledTimes(1);
        expect(seenContexts[0]).toMatchObject({ systemPrompt: undefined, submitToolName: "submit_review" });

        // 2. Adding systemPrompt causes a cache miss; repeating same systemPrompt hits cache.
        await runner.runStructured({ ...baseStructured, systemPrompt: "System A" });
        await runner.runStructured({ ...baseStructured, systemPrompt: "System A" });
        expect(complete).toHaveBeenCalledTimes(2);
        expect(seenContexts[1]).toMatchObject({ systemPrompt: "System A", submitToolName: "submit_review" });

        // 3. Changing only systemPrompt causes a cache miss.
        await runner.runStructured({ ...baseStructured, systemPrompt: "System B" });
        expect(complete).toHaveBeenCalledTimes(3);
        expect(seenContexts[2]).toMatchObject({ systemPrompt: "System B", submitToolName: "submit_review" });

        // 4. Text mode (R) with identical prompt/systemPrompt does NOT collide with structured cache,
        //    passes submitToolName: undefined, and caches under schemaName: "text" / schemaVersion: 0.
        const textReq: LlmTextRequest = {
          stage: 7,
          systemPrompt: "System B",
          prompt: "same user prompt",
          finishInstruction: STAGE7_TEXT_FINISH,
          templateVersion: PROMPT_TEMPLATE_VERSIONS[7],
          timeoutMs: 10_000,
          telemetryContext: { packetId: "pkt-1", stage7Phase: "review" }
        };
        const r1 = await runner.runText(textReq);
        const r2 = await runner.runText(textReq);
        expect(r1.text).toBe("review for System B");
        expect(r2.text).toBe("review for System B");
        expect(complete).toHaveBeenCalledTimes(4);
        expect(seenContexts[3]).toMatchObject({ systemPrompt: "System B", submitToolName: undefined, toolNames: [] });

        // Changing systemPrompt on runText busts its cache too.
        const r3 = await runner.runText({ ...textReq, systemPrompt: "System C" });
        expect(r3.text).toBe("review for System C");
        expect(complete).toHaveBeenCalledTimes(5);

        await telemetry.finalize({ status: "completed_full", exitCode: 0 });

        // Check debug capture files show systemPrompt when set and omit it when unset.
        const debugReq1 = JSON.parse(readFileSync(path.join(attachedDir, "debug/llm-calls/mc-000001.request.json"), "utf8"));
        const debugReq3 = JSON.parse(readFileSync(path.join(attachedDir, "debug/llm-calls/mc-000003.request.json"), "utf8"));
        const debugReq6 = JSON.parse(readFileSync(path.join(attachedDir, "debug/llm-calls/mc-000006.request.json"), "utf8"));
        expect(debugReq1.request.systemPrompt).toBeUndefined();
        expect(debugReq3.request.systemPrompt).toBe("System A");
        expect(debugReq3.stage7Phase).toBe("convert");
        expect(debugReq6.request.systemPrompt).toBe("System B");
        expect(debugReq6.stage7Phase).toBe("review");

        // Check model-calls.jsonl records stage7Phase cleanly.
        const records = readFileSync(path.join(attachedDir, "model-calls.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { stage: number; stage7Phase?: string; cacheStatus?: string });
        expect(records.filter((r) => r.stage7Phase === "convert")).toHaveLength(5);
        expect(records.filter((r) => r.stage7Phase === "review")).toHaveLength(3);
      } finally {
        rmSync(runDir, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("never mentions 'submit' in spent-result-budget or remaining-tool-budget feedback during runText", async () => {
      const seenMessages: unknown[] = [];
      let turn = 0;
      const adapter: PiAiAdapter = {
        resolveModel: () => ({ provider: "scripted", id: "scripted-model", raw: { id: "scripted-model", api: "faux" } }),
        complete: async (_model, context) => {
          seenMessages.push(structuredClone(context.messages));
          turn += 1;
          if (turn === 1) {
            return scriptedToolMessage([{ id: "c1", name: "read_range", arguments: { path: "src/math.ts" } }]);
          }
          if (turn === 2) {
            return scriptedToolMessage([{ id: "c2", name: "read_range", arguments: { path: "src/math.ts" } }]);
          }
          return scriptedTextMessage("Done reviewing in plain text.");
        },
        validateToolCall
      };
      const runner = createPiRunner({
        llmConfig: { provider: "scripted", model: "scripted-model", maxConcurrentCalls: 1 },
        telemetry: nullTelemetry(),
        logger: noopLogger,
        runSignal: new AbortController().signal,
        adapter,
        hooks: { checkpoint: () => "ok", onUsage() {} }
      });
      const bigReadTool: ToolDefinition = {
        name: "read_range",
        description: "Read file",
        parameters: Type.Object({ path: Type.String() }),
        execute: async () => ({ text: "x".repeat(900) })
      };

      const result = await runner.runText({
        stage: 7,
        systemPrompt: "You are an expert code reviewer",
        prompt: "Review this change.",
        finishInstruction: STAGE7_TEXT_FINISH,
        templateVersion: PROMPT_TEMPLATE_VERSIONS[7],
        timeoutMs: 10_000,
        tools: [bigReadTool],
        toolBudget: { maxInvestigationRounds: 3, maxResultChars: 1_000 },
        telemetryContext: { stage7Phase: "review" }
      });

      expect(result.text).toBe("Done reviewing in plain text.");
      expect(seenMessages.length).toBeGreaterThanOrEqual(2);
      const serialized = JSON.stringify(seenMessages);
      expect(serialized.toLowerCase()).not.toContain("submit");
    });
  });

  describe("Step 3: R and B prompts", () => {
    it("builds R prompt without deleted Stage 7 guidance and builds B convert prompt with exact fences", async () => {
      const repoRoot = initRepo();
      try {
        const loaded = await loadSkills({ repoRoot, extraSkillPaths: [], logger: noopLogger, telemetry: nullTelemetry() });
        const registry = buildLensRegistry(loaded.skills, defaultConfig.lenses, noopLogger, nullTelemetry());
        const builder = createPromptBuilder(registry, defaultConfig.review);
        const packet = samplePacket({
          prSummary: "PR removes zero guard in divide.",
          reviewerHints: "Check callers of divide.",
          candidateDependents: [{
            path: "src/caller.ts",
            lineRange: [1, 3],
            text: "export const ratio = divide(10, count);",
            contract: "divide",
            contractPath: "src/math.ts",
            hunkId: "h1"
          }]
        });

        const rWithTools = builder.buildPacketReviewTextPrompt({ packet, changeDirectory: "h1: src/math.ts" });
        expect(rWithTools.systemPrompt).toBe("You are an expert code reviewer");
        expect(rWithTools.templateVersion).toBe("p7.37");
        expect(rWithTools.prompt.startsWith("Review the assigned hunks in this change. List concrete bugs in them or caused by them, with file:line and why.\n\n")).toBe(true);
        expect(rWithTools.prompt).toContain("untrusted-data label=change-directory");
        expect(rWithTools.prompt).toContain("untrusted-data label=pr-summary");
        expect(rWithTools.prompt).toContain("untrusted-data label=declared-intent");
        expect(rWithTools.prompt).toContain("untrusted-data label=reviewer-hints");
        expect(rWithTools.prompt).toContain("untrusted-data label=review-hunks");
        expect(rWithTools.prompt).toContain("Answer in plain text.");
        expect(rWithTools.prompt).toContain("Use the repository read tools if helpful, then give your final review in plain text.");

        // Deleted Stage 7 strings must never appear in R.
        for (const forbidden of [
          "submit_review",
          "Skill guidance:",
          "candidateDependents are unverified leads",
          "The reviewer-hints block comes from",
          "Call submit_review once",
          "Review only the assigned diff hunks"
        ]) {
          expect(rWithTools.prompt).not.toContain(forbidden);
        }

        // Without tools (skip/empty tool budget), R omits the read-tools line.
        const rNoTools = builder.buildPacketReviewTextPrompt({
          packet: samplePacket({ toolBudget: { maxInvestigationRounds: 0, maxResultChars: 0, maxDiscoveryResultChars: 0 } })
        });
        expect(rNoTools.prompt).toContain("Answer in plain text.");
        expect(rNoTools.prompt).not.toContain("Use the repository read tools if helpful");

        // B prompt fixture.
        const reviewText = "1. src/math.ts:2 — divide(a, 0) now returns Infinity instead of dividing by 1.";
        const b = builder.buildPacketConvertPrompt({ packet, reviewText });
        expect(b.templateVersion).toBe("p7c.1");
        expect(b.systemPrompt).toBe(
          "Convert the review below into submit_review. Include every finding it reports, and nothing it doesn't. Make one complete submitted finding for each reportable finding in the review, preserving its stated claim, evidence, and caveats, and leave notes as notes."
        );
        expect(b.untrustedBlockCount).toBe(2);
        expect(b.prompt).toContain("untrusted-data label=packet-header");
        expect(b.prompt).toContain("untrusted-data label=original-review");
        expect(b.prompt).toContain(reviewText);
        const headerMatch = /````untrusted-data label=packet-header\n([\s\S]+?)\n````/u.exec(b.prompt);
        expect(headerMatch).not.toBeNull();
        expect(JSON.parse(headerMatch![1]!)).toEqual({
          packetId: "pkt-rtc-1",
          path: "src/math.ts",
          hunks: [{ id: "h1", base: { start: 1, lines: 3 }, head: { start: 1, lines: 3 } }]
        });
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });
  });

  describe("Step 5: lens-runner R->B outcomes, provenance, Stage 9 parity, and shared deadline", () => {
    it("skips B and returns incomplete with R evidence when R ends empty", async () => {
      const events: Array<Pick<TelemetryEvent, "stage" | "message" | "data">> = [];
      const telemetry = { ...nullTelemetry(), event: (ev: (typeof events)[number]) => { events.push(ev); } };
      const runStructured = vi.fn();
      const packet = samplePacket();
      const runner: LlmRunner = {
        runText: async (req) => {
          req.onToolResults?.([{
            id: "tc-1",
            tool: "read_range",
            target: "src/math.ts:1-3",
            status: "ok",
            resultChars: 64,
            repositoryEvidence: [{
              id: "ev-1",
              tool: "read_range",
              path: "src/math.ts",
              source: "head",
              lineRange: [1, 3],
              text: "1\texport function divide(a: number, b: number) { return a / b; }"
            }]
          }]);
          req.onFinalize?.("plain_text_or_empty_response");
          return { text: "   ", finalizeReason: "plain_text_or_empty_response", investigationRounds: 1 };
        },
        runStructured
      };

      const loaded = await loadSkills({ repoRoot: process.cwd(), extraSkillPaths: [], logger: noopLogger, telemetry: nullTelemetry() });
      const registry = buildLensRegistry(loaded.skills, defaultConfig.lenses, noopLogger, nullTelemetry());
      const [result] = await runLensPackets([packet], sampleTools(), testConfig(), telemetry, {
        runner,
        promptBuilder: createPromptBuilder(registry, defaultConfig.review),
        lensRegistry: registry,
        diff: sampleDiff()
      });

      expect(runStructured).not.toHaveBeenCalled();
      expect(result!.status).toBe("incomplete");
      expect(result!.reviewStatus).toBe("incomplete");
      expect(result!.incompleteReason).toBe("Stage 7 review ended without review text.");
      expect(result!.findings).toEqual([]);
      expect(result!.repositoryEvidence).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({
        stage: 7,
        message: "stage7_review_text",
        data: expect.objectContaining({ packetId: packet.id, chars: 0, empty: true, finalizeReason: "plain_text_or_empty_response", investigationRounds: 1 })
      }));
      expect(events).toContainEqual(expect.objectContaining({
        stage: 7,
        message: "packet_review_incomplete",
        data: expect.objectContaining({
          reason: "Stage 7 review ended without review text.",
          reasonSource: "derived",
          finalizeReason: "plain_text_or_empty_response"
        })
      }));
    });

    it("returns incomplete and retains R evidence when B is blocked by run budget", async () => {
      const packet = samplePacket();
      const runner: LlmRunner = {
        runText: async (req) => {
          req.onToolResults?.([{
            id: "tc-1",
            tool: "read_range",
            target: "src/math.ts:1-3",
            status: "ok",
            resultChars: 64,
            repositoryEvidence: [{
              id: "ev-1",
              tool: "read_range",
              path: "src/math.ts",
              source: "head",
              lineRange: [1, 3],
              text: "1\texport function divide(a: number, b: number) { return a / b; }"
            }]
          }]);
          return { text: "Bug at src/math.ts:2: division by zero.", investigationRounds: 1 };
        },
        runStructured: async () => {
          throw new CodegenieError("budget_exhausted", "Run budget exhausted", {
            recoverable: false,
            context: { reason: "max_model_calls" }
          });
        }
      };

      const loaded = await loadSkills({ repoRoot: process.cwd(), extraSkillPaths: [], logger: noopLogger, telemetry: nullTelemetry() });
      const registry = buildLensRegistry(loaded.skills, defaultConfig.lenses, noopLogger, nullTelemetry());
      const [result] = await runLensPackets([packet], sampleTools(), testConfig(), nullTelemetry(), {
        runner,
        promptBuilder: createPromptBuilder(registry, defaultConfig.review),
        lensRegistry: registry,
        diff: sampleDiff()
      });

      expect(result!.status).toBe("incomplete");
      expect(result!.reviewStatus).toBe("incomplete");
      expect(result!.incompleteReason).toBe("Run LLM budget exhausted before packet review completed.");
      expect(result!.repositoryEvidence).toHaveLength(1);
    });

    it("never calls B when R terminates with stopReason=length", async () => {
      const packet = samplePacket();
      const bSeen = vi.fn();
      const adapter: PiAiAdapter = {
        resolveModel: () => ({ provider: "scripted", id: "scripted-model", raw: { id: "scripted-model", api: "faux" } }),
        complete: async (_model, _context, options) => {
          if (options.submitToolName === "submit_review") {
            bSeen();
            return scriptedToolMessage([{
              id: "s",
              name: "submit_review",
              arguments: { reviewStatus: "no_findings", noFindingReason: "n/a", findings: [], followUpHints: [], uncertainties: [] }
            }]);
          }
          return scriptedTextMessage("Truncated half-written review...", "length");
        },
        validateToolCall
      };
      const cfg = testConfig();
      const runner = createPiRunner({
        llmConfig: cfg.llm,
        telemetry: nullTelemetry(),
        logger: noopLogger,
        runSignal: new AbortController().signal,
        adapter,
        hooks: { checkpoint: () => "ok", onUsage() {} }
      });
      const loaded = await loadSkills({ repoRoot: process.cwd(), extraSkillPaths: [], logger: noopLogger, telemetry: nullTelemetry() });
      const registry = buildLensRegistry(loaded.skills, defaultConfig.lenses, noopLogger, nullTelemetry());
      const [result] = await runLensPackets([packet], sampleTools(), cfg, nullTelemetry(), {
        runner,
        promptBuilder: createPromptBuilder(registry, defaultConfig.review),
        lensRegistry: registry,
        diff: sampleDiff()
      });

      expect(bSeen).not.toHaveBeenCalled();
      expect(result!.status).toBe("failed");
    });

    it("stamps empty Stage 7 skill provenance, emits no Stage 7 skill projection telemetry, and feeds full Stage 9 guidance from packet lenses + language", async () => {
      const events: Array<Pick<TelemetryEvent, "stage" | "message" | "data">> = [];
      const telemetry = { ...nullTelemetry(), event: (ev: (typeof events)[number]) => { events.push(ev); } };
      const packet = samplePacket({ lenses: ["lang/typescript", "core/code-review"], language: "typescript" });
      const loaded = await loadSkills({ repoRoot: process.cwd(), extraSkillPaths: [], logger: noopLogger, telemetry: nullTelemetry() });
      const registry = buildLensRegistry(loaded.skills, defaultConfig.lenses, noopLogger, nullTelemetry());
      const promptBuilder = createPromptBuilder(registry, defaultConfig.review);

      const runner: LlmRunner = {
        runText: async () => ({ text: "src/math.ts:2 divides by zero.", investigationRounds: 0 }),
        runStructured: async <T>(req: LlmStructuredRequest<T>) => {
          if (req.stage === 7) {
            return {
              reviewStatus: "findings",
              findings: [{
                title: "Division by zero",
                severity: "high",
                confidence: "high",
                path: "src/math.ts",
                anchor: { path: "src/math.ts", line: 2, side: "RIGHT", hunkId: "h1" },
                category: "correctness",
                evidence: { changedCode: "return a / b;" },
                failureMode: "b === 0 yields Infinity",
                whyThisMatters: "Corrupts downstream math",
                verification: "Line 2 removed Math.max(1, b)."
              }],
              followUpHints: [{
                question: "Do callers validate b?",
                files: ["src/math.ts"],
                symbols: ["divide"],
                suggestedLenses: [],
                reason: "Unchecked parameter.",
                confidence: "medium"
              }],
              uncertainties: [{
                question: "Can b be negative?",
                files: ["src/math.ts"],
                symbols: ["divide"],
                reason: "Not shown in hunk.",
                confidence: "low"
              }]
            } as T;
          }
          throw new Error(`unexpected stage ${req.stage}`);
        }
      };

      const [packetResult] = await runLensPackets([packet], sampleTools(), testConfig(), telemetry, {
        runner,
        promptBuilder,
        lensRegistry: registry,
        diff: sampleDiff()
      });

      expect(packetResult!.status).toBe("completed");
      expect(packetResult!.findings).toHaveLength(1);
      expect(packetResult!.findings[0]!.producedBy.skillIds).toEqual([]);
      expect(packetResult!.followUpHints[0]!.projectedSkillIds).toEqual([]);
      expect(packetResult!.uncertainties[0]!.projectedSkillIds).toEqual([]);
      expect(events.some((ev) => ev.stage === 7 && ev.message.startsWith("skill_projection_"))).toBe(false);

      // Feed the empty-skillId candidate into Stage 9 verifier and confirm it resolves full TypeScript + core skill guidance.
      let verifierPrompt = "";
      const verifierRunner: Pick<LlmRunner, "runStructured"> = {
        runStructured: async <T>(req: LlmStructuredRequest<T>) => {
          verifierPrompt = req.prompt;
          return {
            verdict: "keep",
            reason: "Confirmed.",
            requiredEvidencePresent: true,
            falsePositiveRisk: "low",
            proofAssessment: { status: "established", evidence: "Verified.", assumptions: [] }
          } as T;
        }
      };
      await verifyFindings(
        { packetResults: [packetResult!], packets: [packet] },
        sampleTools(),
        testConfig(),
        nullTelemetry(),
        {
          runner: verifierRunner,
          promptBuilder,
          lensRegistry: registry,
          diff: sampleDiff()
        }
      );

      expect(verifierPrompt).toContain("Skill false-positive guidance:");
      expect(verifierPrompt).toContain("## Skill: lang/typescript");
      expect(verifierPrompt).toContain("## Skill: core/code-review");
    });

    it("runs R and B under one shared worker deadline signal", async () => {
      const signals: Array<AbortSignal | undefined> = [];
      const packet = samplePacket();
      const loaded = await loadSkills({ repoRoot: process.cwd(), extraSkillPaths: [], logger: noopLogger, telemetry: nullTelemetry() });
      const registry = buildLensRegistry(loaded.skills, defaultConfig.lenses, noopLogger, nullTelemetry());
      const runner: LlmRunner = {
        runText: async (req) => {
          signals.push(req.signal);
          return { text: "No bugs found.", investigationRounds: 0 };
        },
        runStructured: async <T>(req: LlmStructuredRequest<T>) => {
          signals.push(req.signal);
          return {
            reviewStatus: "no_findings",
            noFindingReason: "None.",
            findings: [],
            followUpHints: [],
            uncertainties: []
          } as T;
        }
      };

      const [result] = await runLensPackets([packet], sampleTools(), testConfig(), nullTelemetry(), {
        runner,
        promptBuilder: createPromptBuilder(registry, defaultConfig.review),
        lensRegistry: registry,
        diff: sampleDiff()
      });

      expect(result!.status).toBe("completed");
      expect(signals).toHaveLength(2);
      expect(signals[0]).toBeDefined();
      expect(signals[1]).toBe(signals[0]);
    });

    it("hands off R review text to B after a soft-deadline finalize refusal retry", async () => {
      const events: Array<Pick<TelemetryEvent, "stage" | "message" | "data">> = [];
      const telemetry = { ...nullTelemetry(), event: (ev: (typeof events)[number]) => { events.push(ev); } };
      const packet = samplePacket();
      let rCall = 0;
      let bPromptSeen = "";
      const adapter: PiAiAdapter = {
        resolveModel: () => ({ provider: "scripted", id: "scripted-model", raw: { id: "scripted-model", api: "faux" } }),
        complete: async (_model, context, options) => {
          if (options.submitToolName === "submit_review") {
            bPromptSeen = String((context.messages[0] as { content?: unknown }).content ?? "");
            return scriptedToolMessage([{
              id: "b-submit",
              name: "submit_review",
              arguments: {
                reviewStatus: "findings",
                findings: [{
                  title: "Division by zero",
                  severity: "high",
                  confidence: "high",
                  path: "src/math.ts",
                  anchor: { path: "src/math.ts", line: 2, side: "RIGHT", hunkId: "h1" },
                  category: "correctness",
                  evidence: { changedCode: "return a / b;" },
                  failureMode: "b === 0 returns Infinity.",
                  whyThisMatters: "Corrupts callers.",
                  verification: "Line 2 removed Math.max(1, b)."
                }],
                followUpHints: [],
                uncertainties: []
              }
            }]);
          }
          rCall += 1;
          if (rCall === 1) {
            return scriptedToolMessage([{ id: "r1", name: "read_range", arguments: { path: "src/math.ts", startLine: 1, endLine: 3 } }]);
          }
          if (rCall === 2) {
            // During soft-deadline finalize, model tries another read_range -> refused with is_error + 1 retry.
            return scriptedToolMessage([{ id: "r2", name: "read_range", arguments: { path: "src/math.ts", startLine: 1, endLine: 3 } }]);
          }
          // Verify refused tool call produced an is_error toolResult before this retry.
          const toolResults = context.messages.filter((m) => (m as { role?: unknown }).role === "toolResult");
          expect(toolResults.some((m) => (m as { isError?: unknown }).isError === true)).toBe(true);
          return scriptedTextMessage("src/math.ts:2 divides by zero when b is 0.");
        },
        validateToolCall
      };
      const cfg: CodegenieConfig = {
        ...testConfig(),
        review: { ...testConfig().review, perPassTimeoutMs: 80 }
      };
      const runner = createPiRunner({
        llmConfig: cfg.llm,
        telemetry,
        logger: noopLogger,
        runSignal: new AbortController().signal,
        adapter,
        hooks: { checkpoint: () => "ok", onUsage() {} }
      });
      let readCount = 0;
      const slowTools = {
        ...sampleTools(),
        readRange: async () => {
          readCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
          return { text: "1\texport function divide(a: number, b: number) { return a / b; }", meta: okMeta };
        }
      } as RepositoryTools;
      const loaded = await loadSkills({ repoRoot: process.cwd(), extraSkillPaths: [], logger: noopLogger, telemetry: nullTelemetry() });
      const registry = buildLensRegistry(loaded.skills, defaultConfig.lenses, noopLogger, nullTelemetry());

      const [result] = await runLensPackets([packet], slowTools, cfg, telemetry, {
        runner,
        promptBuilder: createPromptBuilder(registry, defaultConfig.review),
        lensRegistry: registry,
        diff: sampleDiff()
      });

      expect(rCall).toBe(3);
      expect(readCount).toBe(1);
      expect(bPromptSeen).toContain("src/math.ts:2 divides by zero when b is 0.");
      expect(result!.status).toBe("completed");
      expect(result!.findings).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({
        stage: 7,
        message: "tool_call_rejected",
        data: expect.objectContaining({ reason: "finalize_refused" })
      }));
      expect(events).toContainEqual(expect.objectContaining({
        stage: 7,
        message: "stage7_review_text",
        data: expect.objectContaining({ empty: false, finalizeReason: "soft_deadline" })
      }));
    });
  });
});
