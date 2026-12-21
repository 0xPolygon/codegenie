import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import {
  ANTHROPIC_THINKING_BINDING_BETA,
  requiresStableWireTools
} from "../src/provider/models-override.js";
import { getCodegeniePiModels } from "../src/provider/pi-ai-models.js";
import { createPiRunner, createRealPiAiAdapter } from "../src/llm/pi-runner.js";
import { createFieldRepair } from "../src/llm/field-repair.js";
import {
  SubmitPacketReviewSchema,
  SubmitVerificationVerdictSchema,
  type SubmitPacketReview,
  type SubmitVerificationVerdict
} from "../src/llm/schemas.js";
import { expandVerifierRevision, promotedCompletionIssues } from "../src/llm/verifier-revision.js";
import type { ToolDefinition } from "../src/llm/llm-runner.js";
import type { CandidateFinding } from "../src/types.js";
import { nullTelemetry } from "./helpers/git.js";

type WireProtocol = "anthropic-messages" | "openai-completions";

type WireRequest = {
  system?: unknown;
  tools?: unknown[];
  messages?: unknown[];
  thinking?: unknown;
  output_config?: unknown;
  tool_choice?: unknown;
};

type PrefixViolation = {
  fromTurn: number;
  toTurn: number;
  kind: "system_changed" | "tools_changed" | "message_prefix_modified" | "conversation_replaced_with_replayed_thinking";
  detail: string;
};

type FlaggedException = {
  fromTurn: number;
  toTurn: number;
  kind: "tools_narrowed_for_finalize" | "tools_changed_for_field_repair" | "conversation_replaced";
  detail: string;
};

type AppendOnlyInspection = {
  violations: PrefixViolation[];
  flaggedExceptions: FlaggedException[];
};

function toolNameOf(tool: unknown, protocol: WireProtocol): string | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  if (protocol === "anthropic-messages") {
    return typeof (tool as { name?: unknown }).name === "string" ? (tool as { name: string }).name : undefined;
  }
  const fn = (tool as { function?: { name?: unknown } }).function;
  return typeof fn?.name === "string" ? fn.name : undefined;
}

// On Anthropic Messages, Pi moves the prompt-caching `cache_control` breakpoint
// to the latest user message on each turn, which can wrap a bare string user
// message into a single text block and unwrap it on the following turn. Strip
// only that transport cache hint so every real content, thinking, signature,
// tool_use and tool_result byte is compared strictly.
function normalizeAnthropicCacheBreakpoint(message: unknown): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  if (record.role === "user" && typeof record.content === "string") {
    return { ...record, content: [{ type: "text", text: record.content }] };
  }
  if (!Array.isArray(record.content)) return record;
  return {
    ...record,
    content: record.content.map((block) => {
      if (!block || typeof block !== "object" || Array.isArray(block)) return block;
      const { cache_control: _cacheControl, ...rest } = block as Record<string, unknown>;
      return rest;
    })
  };
}

function normalizeMessageForPrefixCheck(message: unknown, protocol: WireProtocol): unknown {
  return protocol === "anthropic-messages" ? normalizeAnthropicCacheBreakpoint(message) : message;
}

function hasReplayedThinkingOrAssistantTurn(messages: unknown[], protocol: WireProtocol): boolean {
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const record = msg as Record<string, unknown>;
    if (record.role === "assistant") return true;
    if (protocol === "anthropic-messages" && Array.isArray(record.content)) {
      if (record.content.some((block) => block && typeof block === "object" && (
        (block as { type?: unknown }).type === "thinking"
        || (block as { type?: unknown }).type === "redacted_thinking"
        || "signature" in (block as Record<string, unknown>)
      ))) {
        return true;
      }
    }
    if (protocol === "openai-completions" && ("reasoning_content" in record || "reasoning" in record)) {
      return true;
    }
  }
  return false;
}

function inspectAppendOnlySession(
  requests: WireRequest[],
  protocol: WireProtocol,
  submitToolName: string
): AppendOnlyInspection {
  const violations: PrefixViolation[] = [];
  const flaggedExceptions: FlaggedException[] = [];

  for (let i = 1; i < requests.length; i += 1) {
    const prev = requests[i - 1]!;
    const next = requests[i]!;
    const prevMessages = Array.isArray(prev.messages) ? prev.messages : [];
    const nextMessages = Array.isArray(next.messages) ? next.messages : [];
    const prevTools = Array.isArray(prev.tools) ? prev.tools : [];
    const nextTools = Array.isArray(next.tools) ? next.tools : [];

    // 1. System prompt must stay byte-identical across turns.
    if (JSON.stringify(prev.system ?? null) !== JSON.stringify(next.system ?? null)) {
      violations.push({
        fromTurn: i - 1,
        toTurn: i,
        kind: "system_changed",
        detail: "system field changed between consecutive requests"
      });
    }

    // 2. Detect explicit conversation replacement (fresh single-user conversation).
    const isFreshSingleUserConversation = protocol === "anthropic-messages"
      ? nextMessages.length === 1 && (nextMessages[0] as { role?: unknown } | undefined)?.role === "user"
      : (
        (nextMessages.length === 1 && (nextMessages[0] as { role?: unknown } | undefined)?.role === "user")
        || (nextMessages.length === 2
          && (nextMessages[0] as { role?: unknown } | undefined)?.role === "system"
          && (nextMessages[1] as { role?: unknown } | undefined)?.role === "user")
      );

    if (nextMessages.length <= prevMessages.length && isFreshSingleUserConversation) {
      if (hasReplayedThinkingOrAssistantTurn(nextMessages, protocol)) {
        violations.push({
          fromTurn: i - 1,
          toTurn: i,
          kind: "conversation_replaced_with_replayed_thinking",
          detail: "replacement conversation unexpectedly retained assistant or thinking content"
        });
      } else {
        flaggedExceptions.push({
          fromTurn: i - 1,
          toTurn: i,
          kind: "conversation_replaced",
          detail: `fresh conversation started (${prevMessages.length} -> ${nextMessages.length} messages, no replayed thinking)`
        });
      }
      continue;
    }

    // 3. Tools must stay byte-identical; non-adaptive-Anthropic finalize/field-repair
    // narrowing is classified as a flagged exception rather than silently ignored.
    if (JSON.stringify(prevTools) !== JSON.stringify(nextTools)) {
      const prevNames = prevTools.map((tool) => toolNameOf(tool, protocol));
      const nextNames = nextTools.map((tool) => toolNameOf(tool, protocol));
      const prevSubmitTool = prevTools.find((tool) => toolNameOf(tool, protocol) === submitToolName);
      const nextIsOnlySubmitTool = nextTools.length === 1 && nextNames[0] === submitToolName;
      const narrowedToExactSubmitTool = prevTools.length > 1
        && nextIsOnlySubmitTool
        && prevSubmitTool !== undefined
        && JSON.stringify(prevSubmitTool) === JSON.stringify(nextTools[0]);
      const fieldRepairSubmitSchemaChange = nextIsOnlySubmitTool
        && prevSubmitTool !== undefined;

      if (narrowedToExactSubmitTool) {
        flaggedExceptions.push({
          fromTurn: i - 1,
          toTurn: i,
          kind: "tools_narrowed_for_finalize",
          detail: `tools narrowed [${prevNames.join(", ")}] -> [${nextNames.join(", ")}]`
        });
      } else if (fieldRepairSubmitSchemaChange) {
        flaggedExceptions.push({
          fromTurn: i - 1,
          toTurn: i,
          kind: "tools_changed_for_field_repair",
          detail: `submit tool updated for field repair [${prevNames.join(", ")}] -> [${nextNames.join(", ")}]`
        });
      } else {
        violations.push({
          fromTurn: i - 1,
          toTurn: i,
          kind: "tools_changed",
          detail: `tools changed [${prevNames.join(", ")}] -> [${nextNames.join(", ")}]`
        });
      }
    }

    // 4. Messages must be strictly append-only: messages[0..n-1] byte-identical,
    // and only newly appended messages follow.
    if (nextMessages.length <= prevMessages.length) {
      violations.push({
        fromTurn: i - 1,
        toTurn: i,
        kind: "message_prefix_modified",
        detail: `message count did not grow (${prevMessages.length} -> ${nextMessages.length})`
      });
      continue;
    }

    for (let m = 0; m < prevMessages.length; m += 1) {
      const prevSerialized = JSON.stringify(normalizeMessageForPrefixCheck(prevMessages[m], protocol));
      const nextSerialized = JSON.stringify(normalizeMessageForPrefixCheck(nextMessages[m], protocol));
      if (prevSerialized !== nextSerialized) {
        violations.push({
          fromTurn: i - 1,
          toTurn: i,
          kind: "message_prefix_modified",
          detail: `messages[${m}] mutated between turns ${i - 1} and ${i}`
        });
      }
    }
  }

  return { violations, flaggedExceptions };
}

function assertAppendOnlySession(
  requests: WireRequest[],
  protocol: WireProtocol,
  submitToolName: string,
  expectedExceptions: Array<Pick<FlaggedException, "fromTurn" | "toTurn" | "kind">> = []
): void {
  const result = inspectAppendOnlySession(requests, protocol, submitToolName);
  expect(result.violations).toEqual([]);
  expect(
    result.flaggedExceptions.map(({ fromTurn, toTurn, kind }) => ({ fromTurn, toTurn, kind }))
  ).toEqual(expectedExceptions);
}

function anthropicSse(events: Array<{ event: string; data: unknown }>): Response {
  const text = events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function anthropicTextTurn(input: {
  id: string;
  model?: string;
  thinking: string;
  signature: string;
  text: string;
  stopReason?: "end_turn" | "max_tokens";
}): Response {
  const events: Array<{ event: string; data: unknown }> = [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: input.id,
          type: "message",
          role: "assistant",
          model: input.model ?? "anthropic/claude-opus-5.5",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 100, output_tokens: 1 }
        }
      }
    },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: input.thinking } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: input.signature } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } }
  ];
  if (input.text.length > 0) {
    events.push(
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: input.text } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } }
    );
  }
  events.push(
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: input.stopReason ?? "end_turn" }, usage: { output_tokens: 20 } } },
    { event: "message_stop", data: { type: "message_stop" } }
  );
  return anthropicSse(events);
}

function openaiTextTurn(input: {
  id: string;
  model: string;
  reasoning: string;
  text: string;
  finishReason?: "stop" | "length";
}): Response {
  const common = { id: input.id, object: "chat.completion.chunk", created: 1, model: input.model };
  const chunks = [
    { ...common, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: input.reasoning }, finish_reason: null }] },
    ...(input.text.length > 0
      ? [{ ...common, choices: [{ index: 0, delta: { content: input.text }, finish_reason: null }] }]
      : []),
    {
      ...common,
      choices: [{ index: 0, delta: {}, finish_reason: input.finishReason ?? "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
    }
  ];
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function anthropicToolTurn(input: {
  id: string;
  model?: string;
  thinking: string;
  signature: string;
  toolId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
}): Response {
  return anthropicSse([
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: input.id,
          type: "message",
          role: "assistant",
          model: input.model ?? "anthropic/claude-opus-5.5",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 100, output_tokens: 1 }
        }
      }
    },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: input.thinking } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: input.signature } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: input.toolId, name: input.toolName, input: {} } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(input.toolArgs) } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } } },
    { event: "message_stop", data: { type: "message_stop" } }
  ]);
}

function openaiToolTurn(input: {
  id: string;
  model: string;
  reasoning: string;
  toolId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
}): Response {
  const common = { id: input.id, object: "chat.completion.chunk", created: 1, model: input.model };
  const chunks = [
    { ...common, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: input.reasoning }, finish_reason: null }] },
    {
      ...common,
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: input.toolId,
            type: "function",
            function: { name: input.toolName, arguments: JSON.stringify(input.toolArgs) }
          }]
        },
        finish_reason: null
      }]
    },
    {
      ...common,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
    }
  ];
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function promotedCandidate(): { candidate: CandidateFinding; findingUpdates: Record<string, unknown> } {
  const candidate: CandidateFinding = {
    id: "promoted-666",
    path: "src/auth.ts",
    title: "Revoked session remains accepted",
    severity: "high",
    confidence: "high",
    category: "security",
    failureMode: "Revoked token still passes middleware.",
    whyThisMatters: "Logged-out users retain access.",
    verification: "Check session revocation lookup.",
    anchor: { path: "src/auth.ts", line: 10, side: "RIGHT", hunkId: "h1" },
    evidence: { changedCode: "Checks token without revocation." },
    changedLine: true,
    producedBy: { kind: "packet", stage: 7, packetId: "p", lensId: "core/code-review", skillIds: [] },
    provenance: {
      source: "uncertainty_promotion",
      sourceKind: "uncertainty",
      sourcePacketId: "p",
      files: [],
      symbols: [],
      question: "Is access revoked?",
      reason: "Investigate"
    }
  };
  const findingUpdates = {
    title: candidate.title,
    failureMode: candidate.failureMode,
    whyThisMatters: candidate.whyThisMatters,
    verification: candidate.verification,
    category: candidate.category,
    confidence: "high"
  };
  return { candidate, findingUpdates };
}

describe("Append-only conversation wire invariant (#666)", () => {
  const noop = () => {};
  const opusModelId = "anthropic/claude-opus-5.5";
  const deepseekModelId = "deepseek/deepseek-v4.1-flash-1214";

  it("keeps Stage 7 strictly append-only on OpenRouter Opus across tool turns, budget/finalize notice, refused tool call and mid-session field repair", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const captures: Array<{ body: WireRequest; betas: string[] }> = [];
    const responses = [
      // Turn 0 (initial): ordinary tool call
      anthropicToolTurn({
        id: "msg_s7_1",
        thinking: "Inspect src/a.ts first.",
        signature: "sig-s7-1",
        toolId: "toolu_read_1",
        toolName: "read_range",
        toolArgs: { path: "src/a.ts" }
      }),
      // Turn 1 (tool-continuation): second tool call hits the soft/hard budget -> finalize notice appended
      anthropicToolTurn({
        id: "msg_s7_2",
        thinking: "Inspect src/b.ts before deciding.",
        signature: "sig-s7-2",
        toolId: "toolu_read_2",
        toolName: "read_range",
        toolArgs: { path: "src/b.ts" }
      }),
      // Turn 2 (finalize): refused repository tool call -> finalize_refused is_error tool_result appended
      anthropicToolTurn({
        id: "msg_s7_3",
        thinking: "Try reading src/c.ts during finalize.",
        signature: "sig-s7-3",
        toolId: "toolu_refused_3",
        toolName: "read_range",
        toolArgs: { path: "src/c.ts" }
      }),
      // Turn 3 (finalize retry): invalid submit triggers mid-session field repair (replaceConversation: false)
      anthropicToolTurn({
        id: "msg_s7_4",
        thinking: "Submit finding (accidentally omitting required verification).",
        signature: "sig-s7-4",
        toolId: "toolu_bad_submit_4",
        toolName: "submit_review",
        toolArgs: {
          reviewStatus: "findings",
          findings: [{
            path: "src/a.ts",
            title: "Missing null check",
            severity: "high",
            confidence: "high",
            category: "correctness",
            failureMode: "Dereferences undefined input.",
            whyThisMatters: "Crashes handler on empty payloads.",
            evidence: { changedCode: "input.value.trim()" }
          }],
          followUpHints: [],
          uncertainties: []
        }
      }),
      // Turn 4 (field repair): supplies the missing field value
      anthropicToolTurn({
        id: "msg_s7_5",
        thinking: "Supply the missing verification field.",
        signature: "sig-s7-5",
        toolId: "toolu_fixed_submit_5",
        toolName: "submit_review",
        toolArgs: {
          findings: [{
            verification: "Verified in src/a.ts line 10 that input can be undefined."
          }]
        }
      })
    ];
    vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
      const { origin, pathname } = new URL(url);
      expect(origin + pathname).toBe("https://openrouter.ai/api/v1/messages");
      captures.push({
        body: JSON.parse(request.body as string) as WireRequest,
        betas: (new Headers(request.headers).get("anthropic-beta") ?? "").split(",").map((b) => b.trim()).filter(Boolean)
      });
      return responses.shift()!;
    });

    const execute = vi.fn(async (args: Record<string, unknown>) => ({ text: `10\t// ${String(args.path)}` }));
    const readTool: ToolDefinition = {
      name: "read_range",
      description: "Read source lines",
      parameters: Type.Object({ path: Type.String() }),
      execute
    };
    try {
      const model = (await adapter.resolveModel({ provider: "openrouter", model: opusModelId }))!;
      expect(requiresStableWireTools(model.raw as Parameters<typeof requiresStableWireTools>[0])).toBe(true);
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: opusModelId, maxConcurrentCalls: 1, reasoning: "high" },
        adapter: { ...adapter, resolveModel: () => model },
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        telemetry: nullTelemetry(),
        runSignal: new AbortController().signal,
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runStructured<SubmitPacketReview>({
        stage: 7,
        prompt: "Review src/a.ts for defects.",
        schema: SubmitPacketReviewSchema,
        templateVersion: "test",
        timeoutMs: 10_000,
        tools: [readTool],
        toolBudget: { maxInvestigationRounds: 1, maxResultChars: 24 }
      });

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]!.verification).toContain("Verified in src/a.ts line 10");
      expect(execute).toHaveBeenCalledTimes(2);
      expect(captures).toHaveLength(5);

      // Strict append-only invariant across all 5 turns: ZERO violations, ZERO exceptions.
      assertAppendOnlySession(captures.map((c) => c.body), "anthropic-messages", "submit_review", []);

      // Confirm each lifecycle phase genuinely ran on the wire:
      // Turn 1: ordinary tool result; Turn 2: budget + finalize notice;
      // Turn 3: finalize_refused is_error tool_result; Turn 4: mid-session field repair.
      expect(JSON.stringify(captures[1]!.body.messages)).toContain("10\\t// src/a.ts");
      expect(JSON.stringify(captures[2]!.body.messages)).toContain("result budget is used up");
      expect(JSON.stringify(captures[2]!.body.messages)).toContain("Call submit_review now");
      expect(JSON.stringify(captures[4]!.body.messages)).toContain("repair-field-diagnostics");

      const turn3Messages = captures[3]!.body.messages as Array<{ role: string; content: unknown }>;
      const refusedResult = turn3Messages
        .flatMap((m) => Array.isArray(m.content) ? m.content : [])
        .find((b): b is Record<string, unknown> => Boolean(
          b && typeof b === "object"
          && (b as { type?: unknown }).type === "tool_result"
          && (b as { tool_use_id?: unknown }).tool_use_id === "toolu_refused_3"
        ));
      expect(refusedResult).toMatchObject({ type: "tool_result", tool_use_id: "toolu_refused_3", is_error: true });
      expect(String(refusedResult?.content)).toContain("tool rejected: finalization is active");

      const finalRequestJson = JSON.stringify(captures[4]!.body.messages);
      for (const sig of ["sig-s7-1", "sig-s7-2", "sig-s7-3", "sig-s7-4"]) {
        expect(finalRequestJson).toContain(sig);
      }
      for (const capture of captures) {
        expect(capture.body.tool_choice).toEqual({ type: "auto" });
        expect(capture.betas).toContain(ANTHROPIC_THINKING_BINDING_BETA);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("keeps Stage 7 messages strictly append-only on OpenRouter DeepSeek and explicitly flags finalize/field-repair tool narrowing", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const captures: WireRequest[] = [];
    const responses = [
      // Turn 0 (initial): ordinary tool call
      openaiToolTurn({
        id: "cmpl_s7_1",
        model: deepseekModelId,
        reasoning: "Read src/a.ts.",
        toolId: "call_read_1",
        toolName: "read_range",
        toolArgs: { path: "src/a.ts" }
      }),
      // Turn 1 (tool-continuation): second tool call hits budget -> finalize notice appended
      openaiToolTurn({
        id: "cmpl_s7_2",
        model: deepseekModelId,
        reasoning: "Read src/b.ts.",
        toolId: "call_read_2",
        toolName: "read_range",
        toolArgs: { path: "src/b.ts" }
      }),
      // Turn 2 (finalize): refused repository tool call -> finalize_refused tool result appended
      openaiToolTurn({
        id: "cmpl_s7_3",
        model: deepseekModelId,
        reasoning: "Try reading src/c.ts during finalize.",
        toolId: "call_refused_3",
        toolName: "read_range",
        toolArgs: { path: "src/c.ts" }
      }),
      // Turn 3 (finalize retry): invalid submit triggers mid-session field repair (replaceConversation: false)
      openaiToolTurn({
        id: "cmpl_s7_4",
        model: deepseekModelId,
        reasoning: "Submit finding missing verification.",
        toolId: "call_bad_submit_4",
        toolName: "submit_review",
        toolArgs: {
          reviewStatus: "findings",
          findings: [{
            path: "src/a.ts",
            title: "Missing null check",
            severity: "high",
            confidence: "high",
            category: "correctness",
            failureMode: "Dereferences undefined input.",
            whyThisMatters: "Crashes handler on empty payloads.",
            evidence: { changedCode: "input.value.trim()" }
          }],
          followUpHints: [],
          uncertainties: []
        }
      }),
      // Turn 4 (field repair): supplies the missing field value
      openaiToolTurn({
        id: "cmpl_s7_5",
        model: deepseekModelId,
        reasoning: "Supply verification field.",
        toolId: "call_fixed_submit_5",
        toolName: "submit_review",
        toolArgs: {
          findings: [{
            verification: "Verified in src/a.ts line 10 that input can be undefined."
          }]
        }
      })
    ];
    vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
      const { origin, pathname } = new URL(url);
      expect(origin + pathname).toBe("https://openrouter.ai/api/v1/chat/completions");
      captures.push(JSON.parse(request.body as string) as WireRequest);
      return responses.shift()!;
    });

    const execute = vi.fn(async (args: Record<string, unknown>) => ({ text: `10\t// ${String(args.path)}` }));
    const readTool: ToolDefinition = {
      name: "read_range",
      description: "Read source lines",
      parameters: Type.Object({ path: Type.String() }),
      execute
    };
    try {
      const model = (await adapter.resolveModel({ provider: "openrouter", model: deepseekModelId }))!;
      expect(requiresStableWireTools(model.raw as Parameters<typeof requiresStableWireTools>[0])).toBe(false);
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: deepseekModelId, maxConcurrentCalls: 1, reasoning: "high" },
        adapter: { ...adapter, resolveModel: () => model },
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        telemetry: nullTelemetry(),
        runSignal: new AbortController().signal,
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runStructured<SubmitPacketReview>({
        stage: 7,
        prompt: "Review src/a.ts for defects.",
        schema: SubmitPacketReviewSchema,
        templateVersion: "test",
        timeoutMs: 10_000,
        tools: [readTool],
        toolBudget: { maxInvestigationRounds: 1, maxResultChars: 24 }
      });

      expect(result.findings).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(captures).toHaveLength(5);

      // Messages[0..n-1] are strictly append-only across all 5 turns; the deliberate #664
      // non-adaptive-Anthropic tool changes (finalize submit-only narrowing and field-repair
      // submit schema update) are asserted as explicit flagged exceptions, never silent passes.
      assertAppendOnlySession(captures, "openai-completions", "submit_review", [
        { fromTurn: 1, toTurn: 2, kind: "tools_narrowed_for_finalize" },
        { fromTurn: 3, toTurn: 4, kind: "tools_changed_for_field_repair" }
      ]);

      expect(JSON.stringify(captures[1]!.messages)).toContain("10\\t// src/a.ts");
      expect(JSON.stringify(captures[2]!.messages)).toContain("result budget is used up");
      expect(JSON.stringify(captures[2]!.messages)).toContain("Call submit_review now");
      expect(JSON.stringify(captures[4]!.messages)).toContain("repair-field-diagnostics");

      const turn3Messages = captures[3]!.messages as Array<Record<string, unknown>>;
      const refusedMsg = turn3Messages.find((m) => m.role === "tool" && m.tool_call_id === "call_refused_3");
      expect(String(refusedMsg?.content)).toContain("tool rejected: finalization is active");
      for (const capture of captures) {
        expect(capture.tool_choice).toBe("auto");
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("keeps Stage 9 verifier loop strictly append-only on OpenRouter Opus across tool turn and mid-session field repair", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const { candidate, findingUpdates } = promotedCandidate();
    const captures: WireRequest[] = [];
    const responses = [
      anthropicToolTurn({
        id: "msg_s9_1",
        thinking: "Inspect auth middleware.",
        signature: "sig-s9-1",
        toolId: "toolu_s9_read_1",
        toolName: "read_range",
        toolArgs: { path: "src/auth.ts" }
      }),
      anthropicToolTurn({
        id: "msg_s9_2",
        thinking: "Submit revision missing severity.",
        signature: "sig-s9-2",
        toolId: "toolu_s9_v1",
        toolName: "submit_verdict",
        toolArgs: { verdict: "revise", reason: "Confirmed", requiredEvidencePresent: true, falsePositiveRisk: "low", findingUpdates }
      }),
      anthropicToolTurn({
        id: "msg_s9_3",
        thinking: "Supply missing severity.",
        signature: "sig-s9-3",
        toolId: "toolu_s9_v2",
        toolName: "submit_verdict",
        toolArgs: { "findingUpdates.severity": "low" }
      })
    ];
    vi.stubGlobal("fetch", async (_url: string, request: RequestInit) => {
      captures.push(JSON.parse(request.body as string) as WireRequest);
      return responses.shift()!;
    });

    try {
      const model = (await adapter.resolveModel({ provider: "openrouter", model: opusModelId }))!;
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: opusModelId, maxConcurrentCalls: 1, reasoning: "high" },
        adapter: { ...adapter, resolveModel: () => model },
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        telemetry: nullTelemetry(),
        runSignal: new AbortController().signal,
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runStructured<SubmitVerificationVerdict>({
        stage: 9,
        prompt: "Verify promoted candidate.",
        schema: SubmitVerificationVerdictSchema,
        templateVersion: "test",
        timeoutMs: 10_000,
        tools: [{ name: "read_range", description: "Read source", parameters: Type.Object({ path: Type.String() }), execute: async () => ({ text: "10\treturn next();" }) }],
        toolBudget: { maxInvestigationRounds: 2, maxResultChars: 1000 },
        validateSubmit(value) {
          try { expandVerifierRevision(candidate, value); return { ok: true }; }
          catch (error) { return { ok: false, classification: "invalid_tool_arguments", details: String(error) }; }
        },
        schemaRepair: {
          replaceConversation: false,
          replacementGroups: [["finalFinding", "findingUpdates"]],
          createFieldRepair: (schema, retained) =>
            createFieldRepair(schema, retained, true, [["finalFinding", "findingUpdates"]], promotedCompletionIssues(candidate, retained))
        }
      });

      expect(expandVerifierRevision(candidate, result).finalFinding).toMatchObject({ ...findingUpdates, severity: "low" });
      expect(captures).toHaveLength(3);
      assertAppendOnlySession(captures, "anthropic-messages", "submit_verdict", []);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("keeps Stage 9 messages append-only on OpenRouter DeepSeek and flags field-repair tool narrowing explicitly", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const { candidate, findingUpdates } = promotedCandidate();
    const captures: WireRequest[] = [];
    const responses = [
      openaiToolTurn({
        id: "cmpl_s9_1",
        model: deepseekModelId,
        reasoning: "Read auth middleware.",
        toolId: "call_s9_read_1",
        toolName: "read_range",
        toolArgs: { path: "src/auth.ts" }
      }),
      openaiToolTurn({
        id: "cmpl_s9_2",
        model: deepseekModelId,
        reasoning: "Submit revision missing severity.",
        toolId: "call_s9_v1",
        toolName: "submit_verdict",
        toolArgs: { verdict: "revise", reason: "Confirmed", requiredEvidencePresent: true, falsePositiveRisk: "low", findingUpdates }
      }),
      openaiToolTurn({
        id: "cmpl_s9_3",
        model: deepseekModelId,
        reasoning: "Supply missing severity.",
        toolId: "call_s9_v2",
        toolName: "submit_verdict",
        toolArgs: { "findingUpdates.severity": "low" }
      })
    ];
    vi.stubGlobal("fetch", async (_url: string, request: RequestInit) => {
      captures.push(JSON.parse(request.body as string) as WireRequest);
      return responses.shift()!;
    });

    try {
      const model = (await adapter.resolveModel({ provider: "openrouter", model: deepseekModelId }))!;
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: deepseekModelId, maxConcurrentCalls: 1, reasoning: "high" },
        adapter: { ...adapter, resolveModel: () => model },
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        telemetry: nullTelemetry(),
        runSignal: new AbortController().signal,
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runStructured<SubmitVerificationVerdict>({
        stage: 9,
        prompt: "Verify promoted candidate.",
        schema: SubmitVerificationVerdictSchema,
        templateVersion: "test",
        timeoutMs: 10_000,
        tools: [{ name: "read_range", description: "Read source", parameters: Type.Object({ path: Type.String() }), execute: async () => ({ text: "10\treturn next();" }) }],
        toolBudget: { maxInvestigationRounds: 2, maxResultChars: 1000 },
        validateSubmit(value) {
          try { expandVerifierRevision(candidate, value); return { ok: true }; }
          catch (error) { return { ok: false, classification: "invalid_tool_arguments", details: String(error) }; }
        },
        schemaRepair: {
          replaceConversation: false,
          replacementGroups: [["finalFinding", "findingUpdates"]],
          createFieldRepair: (schema, retained) =>
            createFieldRepair(schema, retained, true, [["finalFinding", "findingUpdates"]], promotedCompletionIssues(candidate, retained))
        }
      });

      expect(expandVerifierRevision(candidate, result).finalFinding).toMatchObject({ ...findingUpdates, severity: "low" });
      expect(captures).toHaveLength(3);
      assertAppendOnlySession(captures, "openai-completions", "submit_verdict", [
        { fromTurn: 1, toTurn: 2, kind: "tools_changed_for_field_repair" }
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { label: "OpenRouter Opus", modelId: opusModelId, protocol: "anthropic-messages" as const },
    { label: "OpenRouter DeepSeek", modelId: deepseekModelId, protocol: "openai-completions" as const }
  ])("explicitly flags history-replacing repair (replaceConversation: true) on $label with fresh conversation and zero replayed thinking", async ({ modelId, protocol }) => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const captures: WireRequest[] = [];
    const repairedArgs = {
      reviewStatus: "findings",
      findings: [{
        path: "src/a.ts",
        title: "Incomplete finding",
        severity: "high",
        confidence: "high",
        category: "correctness",
        failureMode: "Dereferences undefined input.",
        whyThisMatters: "Crashes handler on empty payloads.",
        verification: "Verified in src/a.ts.",
        evidence: { changedCode: "input.value.trim()" }
      }],
      followUpHints: [],
      uncertainties: []
    };
    const invalidArgs = {
      reviewStatus: "findings",
      findings: [{ path: "src/a.ts", title: "Incomplete finding" }],
      followUpHints: [],
      uncertainties: []
    };
    const responses = protocol === "anthropic-messages"
      ? [
        anthropicToolTurn({
          id: "msg_rep_1",
          thinking: "Read src/a.ts before submitting.",
          signature: "sig-replace-1",
          toolId: "toolu_rep_read_1",
          toolName: "read_range",
          toolArgs: { path: "src/a.ts" }
        }),
        anthropicToolTurn({
          id: "msg_rep_2",
          thinking: "Emit invalid submit to force replacement repair.",
          signature: "sig-replace-2",
          toolId: "toolu_rep_bad_2",
          toolName: "submit_review",
          toolArgs: invalidArgs
        }),
        anthropicToolTurn({
          id: "msg_rep_3",
          thinking: "Fresh conversation repaired submit.",
          signature: "sig-replace-3",
          toolId: "toolu_rep_ok_3",
          toolName: "submit_review",
          toolArgs: repairedArgs
        })
      ]
      : [
        openaiToolTurn({
          id: "cmpl_rep_1",
          model: modelId,
          reasoning: "prior-reasoning-turn-1",
          toolId: "call_rep_read_1",
          toolName: "read_range",
          toolArgs: { path: "src/a.ts" }
        }),
        openaiToolTurn({
          id: "cmpl_rep_2",
          model: modelId,
          reasoning: "prior-reasoning-turn-2",
          toolId: "call_rep_bad_2",
          toolName: "submit_review",
          toolArgs: invalidArgs
        }),
        openaiToolTurn({
          id: "cmpl_rep_3",
          model: modelId,
          reasoning: "fresh-reasoning-turn-3",
          toolId: "call_rep_ok_3",
          toolName: "submit_review",
          toolArgs: repairedArgs
        })
      ];
    vi.stubGlobal("fetch", async (_url: string, request: RequestInit) => {
      captures.push(JSON.parse(request.body as string) as WireRequest);
      return responses.shift()!;
    });

    try {
      const model = (await adapter.resolveModel({ provider: "openrouter", model: modelId }))!;
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: modelId, maxConcurrentCalls: 1, reasoning: "high" },
        adapter: { ...adapter, resolveModel: () => model },
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        telemetry: nullTelemetry(),
        runSignal: new AbortController().signal,
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runStructured<SubmitPacketReview>({
        stage: 7,
        prompt: "Review src/a.ts for defects.",
        schema: SubmitPacketReviewSchema,
        templateVersion: "test",
        timeoutMs: 10_000,
        tools: [{ name: "read_range", description: "Read source", parameters: Type.Object({ path: Type.String() }), execute: async () => ({ text: "1\tok" }) }],
        toolBudget: { maxInvestigationRounds: 2, maxResultChars: 100 },
        schemaRepair: {
          replaceConversation: true,
          buildPrompt: () => "Fresh replacement repair prompt: call submit_review with a valid object."
        }
      });

      expect(result.findings).toHaveLength(1);
      expect(captures).toHaveLength(3);

      // Without declaring the replacement exception, strict inspection flags it (never silent).
      const inspection = inspectAppendOnlySession(captures, protocol, "submit_review");
      expect(inspection.violations).toEqual([]);
      expect(inspection.flaggedExceptions).toEqual([
        expect.objectContaining({ fromTurn: 1, toTurn: 2, kind: "conversation_replaced" })
      ]);
      expect(() => assertAppendOnlySession(captures, protocol, "submit_review", [])).toThrow();

      // Confirm the replacement turn truly starts fresh with no prior thinking blocks or reasoning.
      expect(captures[2]!.messages).toHaveLength(1);
      const turn2Json = JSON.stringify(captures[2]!.messages);
      expect(turn2Json).not.toContain("sig-replace-1");
      expect(turn2Json).not.toContain("sig-replace-2");
      expect(turn2Json).not.toContain("prior-reasoning-turn-1");
      expect(turn2Json).not.toContain("prior-reasoning-turn-2");

      assertAppendOnlySession(captures, protocol, "submit_review", [
        { fromTurn: 1, toTurn: 2, kind: "conversation_replaced" }
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("reports concrete violations when system, tools, or any earlier message byte is mutated", () => {
    const base: WireRequest = {
      system: "Review carefully.",
      tools: [{ name: "read_range", input_schema: { type: "object" } }, { name: "submit_review", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Review src/a.ts", cache_control: { type: "ephemeral" } }] }
      ]
    };
    const validNext: WireRequest = {
      system: "Review carefully.",
      tools: [{ name: "read_range", input_schema: { type: "object" } }, { name: "submit_review", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "Review src/a.ts" },
        { role: "assistant", content: [{ type: "thinking", thinking: "Check", signature: "sig-1" }] },
        { role: "user", content: [{ type: "text", text: "Continue.", cache_control: { type: "ephemeral" } }] }
      ]
    };

    expect(inspectAppendOnlySession([base, validNext], "anthropic-messages", "submit_review")).toEqual({
      violations: [],
      flaggedExceptions: []
    });

    // Mutated system
    const badSystem = inspectAppendOnlySession([base, { ...validNext, system: "Edited system." }], "anthropic-messages", "submit_review");
    expect(badSystem.violations).toEqual([expect.objectContaining({ kind: "system_changed" })]);

    // Mutated tools (not a submit narrowing)
    const badTools = inspectAppendOnlySession([base, { ...validNext, tools: [{ name: "different_tool" }] }], "anthropic-messages", "submit_review");
    expect(badTools.violations).toEqual([expect.objectContaining({ kind: "tools_changed" })]);

    // Retaining only a repository tool (or mutating its schema) must be a hard violation, never a submit exception
    const repoOnlyTools = inspectAppendOnlySession([base, { ...validNext, tools: [base.tools![0]!] }], "anthropic-messages", "submit_review");
    expect(repoOnlyTools.violations).toEqual([expect.objectContaining({ kind: "tools_changed" })]);
    expect(repoOnlyTools.flaggedExceptions).toEqual([]);

    const mutatedRepoOnlyTools = inspectAppendOnlySession([
      base,
      { ...validNext, tools: [{ name: "read_range", input_schema: { type: "object", additionalProperties: false } }] }
    ], "anthropic-messages", "submit_review");
    expect(mutatedRepoOnlyTools.violations).toEqual([expect.objectContaining({ kind: "tools_changed" })]);
    expect(mutatedRepoOnlyTools.flaggedExceptions).toEqual([]);

    // Mutated earlier message text
    const badPrefix = inspectAppendOnlySession([
      base,
      { ...validNext, messages: [{ role: "user", content: "Review src/a.ts (edited)" }, ...validNext.messages!.slice(1)] }
    ], "anthropic-messages", "submit_review");
    expect(badPrefix.violations).toEqual([expect.objectContaining({ kind: "message_prefix_modified" })]);

    // Mutated thinking signature in an earlier assistant turn
    const turn2WithEditedSig: WireRequest = {
      ...validNext,
      messages: [
        { role: "user", content: "Review src/a.ts" },
        { role: "assistant", content: [{ type: "thinking", thinking: "Check", signature: "sig-TAMPERED" }] },
        { role: "user", content: "Continue." },
        { role: "assistant", content: [{ type: "text", text: "Done." }] }
      ]
    };
    const badThinking = inspectAppendOnlySession([base, validNext, turn2WithEditedSig], "anthropic-messages", "submit_review");
    expect(badThinking.violations).toEqual([expect.objectContaining({ fromTurn: 1, toTurn: 2, kind: "message_prefix_modified" })]);

    // Narrowing tools on Anthropic is flagged and fails strict assertion when not explicitly expected
    const narrowed: WireRequest = { ...validNext, tools: [base.tools![1]!] };
    const narrowedResult = inspectAppendOnlySession([base, narrowed], "anthropic-messages", "submit_review");
    expect(narrowedResult.flaggedExceptions).toEqual([expect.objectContaining({ kind: "tools_narrowed_for_finalize" })]);
    expect(() => assertAppendOnlySession([base, narrowed], "anthropic-messages", "submit_review", [])).toThrow();

    // A buggy replacement that retains a thinking block / signature is a hard violation
    const badReplace: WireRequest = {
      ...base,
      messages: [{ role: "user", content: [{ type: "thinking", thinking: "stale", signature: "sig-old" }] }]
    };
    const badReplaceResult = inspectAppendOnlySession([validNext, badReplace], "anthropic-messages", "submit_review");
    expect(badReplaceResult.violations).toEqual([expect.objectContaining({ kind: "conversation_replaced_with_replayed_thinking" })]);
  });

  it.each([
    {
      name: "OpenRouter Opus (anthropic-messages)",
      protocol: "anthropic-messages" as const,
      modelId: opusModelId,
      toolTurn: (i: number, path: string) => anthropicToolTurn({
        id: `msg_r_${i}`,
        thinking: `Inspect ${path}.`,
        signature: `sig-r-${i}`,
        toolId: `toolu_r_${i}`,
        toolName: "read_range",
        toolArgs: { path }
      }),
      textTurn: (id: string, text: string, stopReason: "end_turn" | "max_tokens" = "end_turn") => anthropicTextTurn({
        id,
        thinking: "Summarize findings.",
        signature: `sig-${id}`,
        text,
        stopReason
      })
    },
    {
      name: "OpenRouter DeepSeek (openai-completions)",
      protocol: "openai-completions" as const,
      modelId: deepseekModelId,
      toolTurn: (i: number, path: string) => openaiToolTurn({
        id: `cmpl_r_${i}`,
        model: deepseekModelId,
        reasoning: `Inspect ${path}.`,
        toolId: `call_r_${i}`,
        toolName: "read_range",
        toolArgs: { path }
      }),
      textTurn: (id: string, text: string, stopReason: "end_turn" | "max_tokens" = "end_turn") => openaiTextTurn({
        id,
        model: deepseekModelId,
        reasoning: "Summarize findings.",
        text,
        finishReason: stopReason === "max_tokens" ? "length" : "stop"
      })
    }
  ])("keeps Stage 7 runText strictly append-only with fixed non-submit tools on $name", async ({ protocol, modelId, toolTurn, textTurn }) => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const captures: WireRequest[] = [];
    const responses = [
      // Turn 0 (initial): ordinary read_range call
      toolTurn(1, "src/a.ts"),
      // Turn 1 (tool-continuation): second read_range call exhausts tool budget -> finalize notice appended
      toolTurn(2, "src/b.ts"),
      // Turn 2 (finalize): model still tries read_range -> refused with is_error result, 1 retry
      toolTurn(3, "src/c.ts"),
      // Turn 3 (finalize retry): plain-text review returned
      textTurn("final_ok", "Bug in src/a.ts:1: unguarded division.")
    ];
    let executedReads = 0;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      captures.push(JSON.parse(String(init?.body ?? "{}")) as WireRequest);
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra request");
      return next;
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const readRangeTool: ToolDefinition = {
        name: "read_range",
        description: "Read a file range",
        parameters: Type.Object({ path: Type.String() }),
        execute: async () => {
          executedReads += 1;
          return { text: `1\tconst read = ${executedReads};` };
        }
      };
      const model = (await adapter.resolveModel({ provider: "openrouter", model: modelId }))!;
      const finalizeReasons: string[] = [];
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: modelId, reasoning: "high", maxConcurrentCalls: 1 },
        telemetry: nullTelemetry(),
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        runSignal: new AbortController().signal,
        adapter: { ...adapter, resolveModel: () => model },
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runText({
        stage: 7,
        systemPrompt: "You are an expert code reviewer",
        prompt: "Review the assigned hunks in this change. List concrete bugs in them or caused by them, with file:line and why.",
        finishInstruction: "Stop calling tools and give your final review in plain text.",
        templateVersion: "p7.37",
        timeoutMs: 10_000,
        tools: [readRangeTool],
        toolBudget: { maxInvestigationRounds: 1, maxResultChars: 10_000 },
        telemetryContext: { stage7Phase: "review" },
        onFinalize: (reason) => finalizeReasons.push(reason)
      });

      expect(result.text).toBe("Bug in src/a.ts:1: unguarded division.");
      expect(result.finalizeReason).toBe("tool_budget_exhausted");
      expect(finalizeReasons).toEqual(["tool_budget_exhausted"]);
      expect(executedReads).toBe(2);
      expect(captures).toHaveLength(4);

      // Strictly append-only with ZERO exceptions across all 4 turns.
      assertAppendOnlySession(captures, protocol, "submit_review", []);

      // Wire tools stay byte-identical on every turn (including finalize) and never include submit_review.
      for (const req of captures) {
        const names = (req.tools ?? []).map((tool) => toolNameOf(tool, protocol));
        expect(names).toEqual(["read_range"]);
        expect(names).not.toContain("submit_review");
        expect(JSON.stringify(req.tools)).toBe(JSON.stringify(captures[0]!.tools));
      }

      // Refused finalize tool call gets an is_error tool result and never mentions "submit".
      const finalTurnJson = JSON.stringify(captures[3]!.messages);
      expect(finalTurnJson).toContain("Stop calling tools and give your final review in plain text.");
      expect(finalTurnJson).not.toContain("submit_review");
      if (protocol === "anthropic-messages") {
        expect(captures[3]!.system).toBeDefined();
        expect(JSON.stringify(captures[3]!.system)).toContain("You are an expert code reviewer");
        const toolResults = (captures[3]!.messages ?? [])
          .flatMap((m) => Array.isArray((m as { content?: unknown }).content) ? (m as { content: unknown[] }).content : [])
          .filter((b) => (b as { type?: unknown }).type === "tool_result");
        expect(toolResults.some((b) => (b as { is_error?: unknown }).is_error === true)).toBe(true);
      } else {
        const messages = captures[3]!.messages as Array<{ role?: string; content?: string }>;
        expect(messages[0]?.role).toBe("system");
        expect(messages[0]?.content).toContain("You are an expert code reviewer");
        expect(messages.some((m) => m.role === "tool" && String(m.content).includes("finalization is active; repository tools are closed"))).toBe(true);
        expect(messages.some((m) => m.role === "tool" && String(m.content).includes("Give your final review in plain text now."))).toBe(true);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("handles runText immediate return, empty/deadline/budget finalization, second-empty '' return, and length-stop error", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const runCase = async (
      responses: Response[],
      opts?: { checkpoint?: () => "ok" | "exhausted"; timeoutMs?: number; readDelayMs?: number }
    ) => {
      const captures: WireRequest[] = [];
      const queue = [...responses];
      vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        captures.push(JSON.parse(String(init?.body ?? "{}")) as WireRequest);
        const next = queue.shift();
        if (!next) throw new Error("unexpected extra request");
        return next;
      }));
      const readRangeTool: ToolDefinition = {
        name: "read_range",
        description: "Read a file range",
        parameters: Type.Object({ path: Type.String() }),
        execute: async () => {
          if (opts?.readDelayMs) await new Promise((r) => setTimeout(r, opts.readDelayMs));
          return { text: "1\tok" };
        }
      };
      const model = (await adapter.resolveModel({ provider: "openrouter", model: deepseekModelId }))!;
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: deepseekModelId, reasoning: "high", maxConcurrentCalls: 1 },
        telemetry: nullTelemetry(),
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        runSignal: new AbortController().signal,
        adapter: { ...adapter, resolveModel: () => model },
        hooks: { checkpoint: opts?.checkpoint ?? (() => "ok"), onUsage: noop }
      });
      const result = await runner.runText({
        stage: 7,
        systemPrompt: "You are an expert code reviewer",
        prompt: "Review this change.",
        finishInstruction: "Stop calling tools and give your final review in plain text.",
        templateVersion: "p7.37",
        timeoutMs: opts?.timeoutMs ?? 10_000,
        tools: [readRangeTool],
        toolBudget: { maxInvestigationRounds: 4, maxResultChars: 10_000 },
        telemetryContext: { stage7Phase: "review" }
      });
      return { result, captures };
    };

    try {
      // 1. Immediate text return on tool-free complete stop (1 call, no finalize).
      const immediate = await runCase([
        openaiTextTurn({ id: "imm", model: deepseekModelId, reasoning: "No tools needed.", text: "No bugs found." })
      ]);
      expect(immediate.result).toMatchObject({ text: "No bugs found.", investigationRounds: 0 });
      expect(immediate.result.finalizeReason).toBeUndefined();
      expect(immediate.captures).toHaveLength(1);

      // 2. Empty response triggers finalize once, then returns text.
      const emptyRecovered = await runCase([
        openaiTextTurn({ id: "e1", model: deepseekModelId, reasoning: "Thinking only.", text: "   " }),
        openaiTextTurn({ id: "e2", model: deepseekModelId, reasoning: "Now writing.", text: "Found 1 bug." })
      ]);
      expect(emptyRecovered.result).toMatchObject({ text: "Found 1 bug.", finalizeReason: "plain_text_or_empty_response" });
      expect(emptyRecovered.captures).toHaveLength(2);
      assertAppendOnlySession(emptyRecovered.captures, "openai-completions", "submit_review", []);

      // 3. Second empty response after finalize returns "" cleanly (never throws).
      const doubleEmpty = await runCase([
        openaiTextTurn({ id: "de1", model: deepseekModelId, reasoning: "Empty 1.", text: "" }),
        openaiTextTurn({ id: "de2", model: deepseekModelId, reasoning: "Empty 2.", text: "   " })
      ]);
      expect(doubleEmpty.result).toMatchObject({ text: "", finalizeReason: "plain_text_or_empty_response" });
      expect(doubleEmpty.captures).toHaveLength(2);

      // 4. Budget exhausted triggers finalize once and returns text.
      let checks = 0;
      const budgetFinalized = await runCase([
        openaiToolTurn({ id: "b1", model: deepseekModelId, reasoning: "Read.", toolId: "c1", toolName: "read_range", toolArgs: { path: "a.ts" } }),
        openaiTextTurn({ id: "b2", model: deepseekModelId, reasoning: "Done.", text: "Budget review." })
      ], { checkpoint: () => (++checks <= 1 ? "ok" : "exhausted") });
      expect(budgetFinalized.result).toMatchObject({ text: "Budget review.", finalizeReason: "budget_exhausted" });
      expect(budgetFinalized.captures).toHaveLength(2);

      // 5. Soft deadline triggers finalize once and returns text.
      const deadlineFinalized = await runCase([
        openaiToolTurn({ id: "d1", model: deepseekModelId, reasoning: "Read.", toolId: "c1", toolName: "read_range", toolArgs: { path: "a.ts" } }),
        openaiTextTurn({ id: "d2", model: deepseekModelId, reasoning: "Done.", text: "Deadline review." })
      ], { timeoutMs: 80, readDelayMs: 110 });
      expect(deadlineFinalized.result).toMatchObject({ text: "Deadline review.", finalizeReason: "soft_deadline" });
      expect(deadlineFinalized.captures).toHaveLength(2);

      // 6. Length-truncated stop raises an error and never returns partial text.
      await expect(runCase([
        openaiTextTurn({ id: "len", model: deepseekModelId, reasoning: "Cut off.", text: "Partial bug report...", finishReason: "length" })
      ])).rejects.toMatchObject({ code: "llm_call_failed" });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      name: "OpenRouter Opus (anthropic-messages)",
      protocol: "anthropic-messages" as const,
      modelId: opusModelId,
      toolTurn: (i: number, path: string) => anthropicToolTurn({
        id: `msg_sd_${i}`,
        thinking: `Inspect ${path}.`,
        signature: `sig-sd-${i}`,
        toolId: `toolu_sd_${i}`,
        toolName: "read_range",
        toolArgs: { path }
      }),
      textTurn: (id: string, text: string) => anthropicTextTurn({
        id,
        thinking: "Write final review after refusal.",
        signature: `sig-${id}`,
        text
      })
    },
    {
      name: "OpenRouter DeepSeek (openai-completions)",
      protocol: "openai-completions" as const,
      modelId: deepseekModelId,
      toolTurn: (i: number, path: string) => openaiToolTurn({
        id: `cmpl_sd_${i}`,
        model: deepseekModelId,
        reasoning: `Inspect ${path}.`,
        toolId: `call_sd_${i}`,
        toolName: "read_range",
        toolArgs: { path }
      }),
      textTurn: (id: string, text: string) => openaiTextTurn({
        id,
        model: deepseekModelId,
        reasoning: "Write final review after refusal.",
        text
      })
    }
  ])("allows one refused-tool retry with is_error result after soft-deadline handoff on $name", async ({ protocol, modelId, toolTurn, textTurn }) => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const captures: WireRequest[] = [];
    const responses = [
      toolTurn(1, "src/a.ts"),
      toolTurn(2, "src/b.ts"),
      textTurn("sd_final", "src/a.ts:2 divides by zero after soft deadline.")
    ];
    let executedReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      captures.push(JSON.parse(String(init?.body ?? "{}")) as WireRequest);
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra request");
      return next;
    }));

    try {
      const model = (await adapter.resolveModel({ provider: "openrouter", model: modelId }))!;
      const readRangeTool: ToolDefinition = {
        name: "read_range",
        description: "Read a file range",
        parameters: Type.Object({ path: Type.String() }),
        execute: async () => {
          executedReads += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
          return { text: "1\tconst x = 1;" };
        }
      };
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: modelId, reasoning: "high", maxConcurrentCalls: 1 },
        telemetry: nullTelemetry(),
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        runSignal: new AbortController().signal,
        adapter: { ...adapter, resolveModel: () => model },
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runText({
        stage: 7,
        systemPrompt: "You are an expert code reviewer",
        prompt: "Review this change.",
        finishInstruction: "Stop calling tools and give your final review in plain text.",
        templateVersion: "p7.37",
        timeoutMs: 80,
        tools: [readRangeTool],
        toolBudget: { maxInvestigationRounds: 4, maxResultChars: 10_000 },
        telemetryContext: { stage7Phase: "review" }
      });

      expect(result).toMatchObject({
        text: "src/a.ts:2 divides by zero after soft deadline.",
        finalizeReason: "soft_deadline",
        investigationRounds: 1
      });
      expect(executedReads).toBe(1);
      expect(captures).toHaveLength(3);
      assertAppendOnlySession(captures, protocol, "submit_review", []);

      if (protocol === "anthropic-messages") {
        const toolResults = (captures[2]!.messages ?? [])
          .flatMap((m) => Array.isArray((m as { content?: unknown }).content) ? (m as { content: unknown[] }).content : [])
          .filter((b) => (b as { type?: unknown }).type === "tool_result");
        expect(toolResults.some((b) => (b as { is_error?: unknown }).is_error === true)).toBe(true);
      } else {
        const messages = captures[2]!.messages as Array<{ role?: string; content?: string }>;
        expect(messages.some((m) => m.role === "tool" && String(m.content).includes("finalization is active; repository tools are closed"))).toBe(true);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      name: "OpenRouter Opus (anthropic-messages)",
      modelId: opusModelId,
      response: () => anthropicTextTurn({ id: "notool_opus", thinking: "Review.", signature: "sig-nt", text: "No bugs found." })
    },
    {
      name: "OpenRouter DeepSeek (openai-completions)",
      modelId: deepseekModelId,
      response: () => openaiTextTurn({ id: "notool_ds", model: deepseekModelId, reasoning: "Review.", text: "No bugs found." })
    }
  ])("omits both tools and tool_choice on wire for no-tool Stage 7 runText on $name", async ({ modelId, response }) => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-openrouter-key");
    const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
    const captures: WireRequest[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      captures.push(JSON.parse(String(init?.body ?? "{}")) as WireRequest);
      return response();
    }));

    try {
      const model = (await adapter.resolveModel({ provider: "openrouter", model: modelId }))!;
      const runner = createPiRunner({
        llmConfig: { provider: "openrouter", model: modelId, reasoning: "high", maxConcurrentCalls: 1 },
        telemetry: nullTelemetry(),
        logger: { debug: noop, info: noop, warn: noop, error: noop },
        runSignal: new AbortController().signal,
        adapter: { ...adapter, resolveModel: () => model },
        hooks: { checkpoint: () => "ok", onUsage: noop }
      });

      const result = await runner.runText({
        stage: 7,
        systemPrompt: "You are an expert code reviewer",
        prompt: "Review this change. Answer in plain text.",
        finishInstruction: "Give your final review in plain text.",
        templateVersion: "p7.37",
        timeoutMs: 10_000,
        tools: [],
        telemetryContext: { stage7Phase: "review" }
      });

      expect(result.text).toBe("No bugs found.");
      expect(captures).toHaveLength(1);
      expect("tools" in captures[0]!).toBe(false);
      expect("tool_choice" in captures[0]!).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
