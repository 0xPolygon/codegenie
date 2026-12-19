import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { applyModelOverrides, modelProviderRouting, requiresAutomaticSubmitToolChoice, effortWireProtocol } from "../src/provider/models-override.js";
import { getCodegeniePiModels } from "../src/provider/pi-ai-models.js";
import { createPiRunner, createRealPiAiAdapter } from "../src/llm/pi-runner.js";
import { nullTelemetry } from "./helpers/git.js";

const routing = {
  order: ["deepseek", "fireworks", "together"],
  quantizations: ["int8", "fp8", "fp16", "bf16", "fp32", "unknown"]
};
const catalogModel = () => getCodegeniePiModels().getModel("openrouter", "deepseek/deepseek-v4.1-flash")!;

describe("OpenAI Responses tool and effort framing", () => {
  it.each([
    { provider: "openai-codex", auth: "oauth", endpoint: "https://chatgpt.com/backend-api/codex/responses" },
    { provider: "openai", auth: "api_key", endpoint: "https://api.openai.com/v1/responses" },
    { provider: "openai", auth: "oauth", endpoint: "https://api.openai.com/v1/responses" }
  ] as const)("keeps $provider ($auth) tools and effort at the request level", async ({ provider, auth, endpoint }) => {
    const codex = provider === "openai-codex";
    const chatGPTSignIn = provider === "openai" && auth === "oauth";
    const fixtureAccess = codex ? "x." + Buffer.from(JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: "fixture" }
    })).toString("base64url") + ".x" : "fixture-chatgpt-access";
    const models = getCodegeniePiModels({
      read: async (providerId) => providerId !== provider ? undefined : auth === "oauth"
        ? { type: "oauth", access: fixtureAccess, refresh: "", expires: Date.now() + 3_600_000 }
        : { type: "api_key", key: "sk-fixture-openai-key" },
      list: async () => [{ providerId: provider, type: auth }],
      modify: async () => { throw new Error("offline fixture must not refresh"); },
      delete: async () => undefined
    });
    const adapter = createRealPiAiAdapter({ models });
    const model = (await adapter.resolveModel({ provider, model: "gpt-6-luna" }))!;
    const catalog = models.getModel(provider, model.id)!;
    const original = structuredClone(catalog);
    expect(catalog.compat).toMatchObject({
      supportsAdditionalTools: true, supportsToolSearch: true, supportsMidConvoEffort: true
    });
    expect(model.raw).toMatchObject({ compat: {
      supportsAdditionalTools: false, supportsToolSearch: false, supportsMidConvoEffort: false
    } });

    const menu = [
      { name: "read_range", description: "Read source",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "submit_review", description: "Submit the review",
        parameters: { type: "object", properties: {} } }
    ];
    const user = { role: "user", content: "Review the changed code.", timestamp: 0 };
    const history = [
      user,
      {
        role: "assistant", api: catalog.api, provider: model.provider, model: model.id,
        providerThinkingLevel: "high", content: [{
          type: "toolCall", id: "call_read|fc_read", name: "read_range", arguments: { path: "src/file.ts" }
        }], timestamp: 1, stopReason: "toolUse",
        usage: { totalTokens: 10, input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }
      },
      {
        role: "toolResult", toolCallId: "call_read|fc_read", toolName: "read_range",
        content: [{ type: "text", text: "10\treturn value;" }], isError: false, timestamp: 2
      }
    ];
    const bodies: Array<{
      input: Array<{ type?: string; tools?: unknown[] }>;
      reasoning: { effort?: string };
      tools?: unknown[];
      max_output_tokens?: number;
    }> = [];
    vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
      expect(url).toBe(endpoint);
      const body = request.body;
      const text = typeof body === "string" ? body : zstdDecompressSync(body as Uint8Array).toString("utf8");
      bodies.push(JSON.parse(text));
      return new Response("offline request captured", { status: 400 });
    });
    try {
      for (const [selected, wireEffort] of [["high", "high"], ["minimal", "low"], ["medium", "medium"], ["low", "low"]] as const) {
        const context = { messages: selected === "high" ? [user] : history, tools: menu };
        const options = {
          reasoning: selected, submitToolName: "submit_review", transport: "sse", maxRetries: 0,
          toolChoice: selected === "minimal" ? { type: "tool", name: "submit_review" } : "auto",
          sessionId: "responses-request-effort-fixture", cacheRetention: "short", maxTokens: 8192
        };
        const beforeCount = bodies.length;
        const legacy = await adapter.complete({ ...model, raw: catalog }, context, options);
        expect(bodies.length, legacy.errorMessage).toBe(beforeCount + 1);
        const updated = await adapter.complete(model, context, options);
        expect(bodies.length, updated.errorMessage).toBe(beforeCount + 2);
        const before = bodies.at(-2)!;
        const after = bodies.at(-1)!;
        // Pi pins Codex to the initial (high) effort. Later selections still use an update.
        expect(before.reasoning.effort).toBe(codex ? "high" : chatGPTSignIn ? wireEffort : "medium");
        expect(before.input.some(item => item.type === "configuration_update")).toBe(
          !chatGPTSignIn && (!codex || selected !== "high")
        );
        if (!codex) {
          expect(before.max_output_tokens).toBe(chatGPTSignIn ? undefined : 8192);
        }
        expect(before.tools).toBeUndefined();
        expect(after.reasoning.effort).toBe(wireEffort);
        expect(after.input.some(item => item.type === "configuration_update")).toBe(false);
        expect(after.input.some(item => item.type === "additional_tools")).toBe(false);
        const oldTools = before.input.find(item => item.type === "additional_tools")?.tools;
        expect(oldTools).toHaveLength(menu.length);
        expect(after.tools).toEqual(oldTools);
        expect(effortWireProtocol(catalog, selected, menu.length)).toBeUndefined();
        expect(effortWireProtocol(model.raw, selected, menu.length)).toEqual({
          wireEffort, toolPlacement: "top_level", configurationUpdate: false
        });
        const normalize = (body: typeof before) => {
          const copy = structuredClone(body);
          if (!chatGPTSignIn) delete copy.reasoning.effort;
          delete copy.tools;
          copy.input = copy.input.filter(item => item.type !== "configuration_update" && item.type !== "additional_tools");
          return copy;
        };
        expect(normalize(after)).toEqual(normalize(before));
      }
      expect(bodies).toHaveLength(8);
      expect(catalog).toEqual(original);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves OpenRouter reasoning details across a tool continuation", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-key");
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, request: RequestInit) => {
      bodies.push(JSON.parse(request.body as string));
      if (bodies.length > 1) return new Response("offline capture", { status: 400 });
      const common = { id: "fixture", object: "chat.completion.chunk", created: 1, model: "openai/gpt-6-luna" };
      const chunks = [
        { ...common, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Inspect the caller.",
          reasoning_details: [{ type: "reasoning.encrypted", id: "rs-fixture", data: "encrypted-fixture" }] }, finish_reason: null }] },
        { ...common, choices: [{ index: 0, delta: { reasoning_details: [
          { type: "reasoning.text", index: 0, text: "First thought." },
          { type: "reasoning.text", index: 0, signature: "signature-0" },
          { type: "reasoning.text", index: 1, text: "Second thought." },
          { type: "reasoning.text", index: 1, signature: "signature-1" }
        ] }, finish_reason: null }] },
        { ...common, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-1", type: "function",
          function: { name: "read_range", arguments: '{"path":"src/file.ts"}' } }] }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
      ];
      return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    });
    try {
      const adapter = createRealPiAiAdapter({ models: getCodegeniePiModels() });
      const model = (await adapter.resolveModel({ provider: "openrouter", model: "openai/gpt-6-luna" }))!;
      const user = { role: "user", content: "Review the change.", timestamp: 0 };
      const tools = [{ name: "read_range", description: "Read source", parameters: Type.Object({ path: Type.String() }) }];
      const options = { reasoning: "high", submitToolName: "submit_review", maxRetries: 0 };
      const first = await adapter.complete(model, { messages: [user], tools }, options);
      expect(first.stopReason).toBe("toolUse");
      expect(first.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "toolCall", id: "call-1", name: "read_range" })]));
      await adapter.complete(model, { messages: [user, first, { role: "toolResult", toolCallId: "call-1", toolName: "read_range",
        content: [{ type: "text", text: "source" }], isError: false, timestamp: 1 }], tools }, options);
      expect(bodies).toHaveLength(2);
      const messages = bodies[1]!.messages as Array<Record<string, unknown>>;
      expect(messages.find(message => message.role === "assistant")).toMatchObject({
        reasoning_details: [
          { type: "reasoning.encrypted", id: "rs-fixture", data: "encrypted-fixture" },
          { type: "reasoning.text", index: 0, text: "First thought.", signature: "signature-0" },
          { type: "reasoning.text", index: 1, text: "Second thought.", signature: "signature-1" }
        ],
        tool_calls: [expect.objectContaining({ id: "call-1" })]
      });
      expect(messages.find(message => message.role === "tool")).toMatchObject({ tool_call_id: "call-1" });
      expect(bodies[1]!.reasoning).toEqual({ effort: "high" });
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it.each([
    ["openrouter", "openai/gpt-6-luna"],
    ["azure", "gpt-6-luna"]
  ] as const)("leaves %s/%s compatibility unchanged", (provider, id) => {
    const original = getCodegeniePiModels().getModel(provider, id)!;
    expect(applyModelOverrides(original)).toBe(original);
    expect(effortWireProtocol(original, "high", 1)).toBeUndefined();
  });

  it.each([
    { provider: "openrouter", id: "openai/gpt-6-luna", keyVar: "OPENROUTER_API_KEY",
      endpoint: "https://openrouter.ai/api/v1/chat/completions" },
    { provider: "azure", id: "gpt-6-luna", keyVar: "AZURE_OPENAI_API_KEY",
      endpoint: "https://fixture.openai.azure.com/openai/v1/responses" }
  ])("preserves the $provider transport body byte for byte", async ({ provider, id, keyVar, endpoint }) => {
    vi.stubEnv(keyVar, "test-only-key");
    if (provider === "azure") {
      vi.stubEnv("AZURE_OPENAI_BASE_URL", "https://fixture.openai.azure.com/openai/v1");
      vi.stubEnv("AZURE_OPENAI_DEPLOYMENT_NAME_MAP", undefined);
    }
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
      const { origin, pathname } = new URL(url);
      expect(origin + pathname).toBe(endpoint);
      expect(typeof request.body).toBe("string");
      bodies.push(request.body as string);
      return new Response("offline request captured", { status: 400 });
    });
    try {
      const models = getCodegeniePiModels();
      const adapter = createRealPiAiAdapter({ models });
      const request = { provider, model: id };
      const model = (await adapter.resolveModel(request))!;
      const catalog = models.getModel(provider, model.id)!;
      const context = {
        messages: [{ role: "user", content: "Review the changed code.", timestamp: 0 }],
        tools: [{ name: "submit_review", description: "Submit the review", parameters: {
          type: "object", properties: {}
        } }]
      };
      const options = { submitToolName: "submit_review", reasoning: "high", toolChoice: "auto", maxRetries: 0 };
      const original = await adapter.complete({ ...model, raw: catalog }, context, options);
      expect(bodies.length, original.errorMessage).toBe(1);
      const updated = await adapter.complete(model, context, options);
      expect(bodies.length, updated.errorMessage).toBe(2);
      expect(bodies[1]).toBe(bodies[0]);
      expect(JSON.parse(bodies[0]!)).toMatchObject({
        model: request.model, reasoning: { effort: "high" }, tool_choice: "auto"
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe("Anthropic request-level effort", () => {
  const models = getCodegeniePiModels({
    read: async provider => provider === "anthropic" || provider === "openrouter"
      ? { type: "api_key", key: "fixture-claude-key" } : undefined,
    list: async () => [],
    modify: async () => { throw new Error("unexpected auth refresh"); },
    delete: async () => undefined
  });
  const adapter = createRealPiAiAdapter({ models });
  const effortBetas = ["mid-conversation-output-config-2026-07-01", "thinking-binding-controls-2026-08-01"];
  const context = {
    messages: [{ role: "user", content: "Review the changed code.", timestamp: 0 }],
    tools: [
      { name: "read_range", description: "Read source", parameters: Type.Object({ path: Type.String() }) },
      { name: "submit_review", description: "Submit the review", parameters: Type.Object({}) }
    ]
  };
  const options = { submitToolName: "submit_review", maxRetries: 0, cacheRetention: "none" };

  type Capture = {
    body: string;
    betas: string[];
  };
  function captureMessages(endpoint = "https://api.anthropic.com/v1/messages") {
    const captures: Capture[] = [];
    vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
      const { origin, pathname } = new URL(url);
      expect(origin + pathname).toBe(endpoint);
      expect(typeof request.body).toBe("string");
      captures.push({
        body: request.body as string,
        betas: (new Headers(request.headers).get("anthropic-beta") ?? "").split(",").map(beta => beta.trim()).filter(Boolean)
      });
      return new Response("offline request captured", { status: 401 });
    });
    return captures;
  }

  it.each([
    { provider: "anthropic", id: "claude-opus-5-5", endpoint: undefined },
    { provider: "anthropic", id: "claude-sonnet-5-5", endpoint: undefined },
    { provider: "openrouter", id: "anthropic/claude-opus-5.5", endpoint: "https://openrouter.ai/api/v1/messages" }
  ] as const)("pins $provider/$id effort without changing the tool request", async ({ provider, id, endpoint }) => {
    const catalog = models.getModel(provider, id)!;
    const original = structuredClone(catalog);
    const adjusted = (await adapter.resolveModel({ provider, model: id }))!;
    expect(catalog.compat).toMatchObject({ supportsMidConvoEffort: true });
    expect(adjusted.raw).toEqual({ ...catalog, compat: { ...catalog.compat, supportsMidConvoEffort: false } });
    const captured = captureMessages(endpoint);

    try {
      for (const reasoning of ["low", "medium", "high", "max"] as const) {
        // Opus and Sonnet 5.5 must keep adaptive thinking even when a submit
        // is requested. Codegenie downgrades the tool choice to auto.
        const toolChoice = reasoning === "max" ? { type: "tool", name: "submit_review" } : "auto";
        await adapter.complete({ ...adjusted, raw: catalog }, context, { ...options, reasoning, toolChoice });
        await adapter.complete(adjusted, context, { ...options, reasoning, toolChoice });
        const before = captured.at(-2)!;
        const after = captured.at(-1)!;
        const native = JSON.parse(before.body);
        const fixed = JSON.parse(after.body);
        expect(native.output_config).toEqual({ effort: "low" });
        expect(native.messages.at(-1)).toEqual({ role: "system", content: [], output_config: { effort: reasoning } });
        expect(native.thinking.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
        expect(before.betas).toEqual(expect.arrayContaining(effortBetas));
        expect(after.betas).toEqual(before.betas.filter(beta => !effortBetas.includes(beta)));
        expect(fixed.tool_choice).toEqual({ type: "auto" });
        expect(fixed.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["read_range", "submit_review"]));
        native.messages.pop();
        delete native.thinking.block_binding;
        native.output_config.effort = reasoning;
        expect(fixed).toEqual(native);
        expect(effortWireProtocol(catalog, reasoning, 2)).toBeUndefined();
        expect(effortWireProtocol(adjusted.raw, reasoning, 2)).toEqual({
          wireEffort: fixed.output_config.effort, configurationUpdate: false
        });
      }
      expect(captured).toHaveLength(8);
      expect(catalog).toEqual(original);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves forced-submit bodies with disabled thinking byte-identical", async () => {
    const id = "claude-haiku-5-5";
    const catalog = models.getModel("anthropic", id)!;
    const adjusted = (await adapter.resolveModel({ provider: "anthropic", model: id }))!;
    const captured = captureMessages();
    try {
      const opts = { ...options, reasoning: "high", toolChoice: { type: "tool", name: "submit_review" } };
      await adapter.complete({ ...adjusted, raw: catalog }, context, opts);
      await adapter.complete(adjusted, context, opts);
      expect(captured).toHaveLength(2);
      expect(captured[1]!.body).toBe(captured[0]!.body);
      expect(captured[1]!.betas).toEqual(captured[0]!.betas.filter(beta => !effortBetas.includes(beta)));
      const body = JSON.parse(captured[1]!.body);
      expect(body.thinking).toEqual({ type: "disabled" });
      expect(body.tool_choice).toEqual({ type: "tool", name: "submit_review" });
      expect(body).not.toHaveProperty("output_config");
      expect(effortWireProtocol(adjusted.raw, undefined, 2)).toEqual({ configurationUpdate: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses literal effort in model call and debug telemetry and separates cache keys", async () => {
    const id = "claude-opus-5-5";
    const catalog = models.getModel("anthropic", id)!;
    const adjusted = (await adapter.resolveModel({ provider: "anthropic", model: id }))!;
    const captured = captureMessages();
    const recordModelCall = vi.fn();
    const writeDebug = vi.fn(async () => {});
    const get = vi.fn(async (_key: string) => ({ status: "miss", reason: "not_found" }) as const);
    const put = vi.fn(async () => ({ status: "write" }) as const);
    const noop = () => {};
    try {
      for (const ref of [{ ...adjusted, raw: catalog }, adjusted]) {
        const runner = createPiRunner({
          llmConfig: { provider: "anthropic", model: id, maxConcurrentCalls: 1, reasoning: "high" },
          adapter: { ...adapter, resolveModel: () => ref },
          logger: { debug: noop, info: noop, warn: noop, error: noop },
          telemetry: { ...nullTelemetry(), recordModelCall, writeDebug },
          cache: { runFingerprint: "anthropic-effort", get, put },
          runSignal: new AbortController().signal,
          hooks: { checkpoint: () => "ok", onUsage: noop }
        });
        await expect(runner.runStructured({
          stage: 7, prompt: "Test request", schema: Type.Object({}), templateVersion: "test", timeoutMs: 5_000,
          tools: [{ ...context.tools[0]!, execute: async () => ({ text: "fixture" }) }],
          toolBudget: { maxInvestigationRounds: 2, maxResultChars: 1_000 }
        })).rejects.toMatchObject({ code: "llm_call_failed" });
      }
      expect(captured).toHaveLength(2);
      expect(JSON.parse(captured[0]!.body).output_config.effort).toBe("low");
      expect(JSON.parse(captured[1]!.body).output_config.effort).toBe("high");
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[0]).not.toEqual(get.mock.calls[1]);
      expect(recordModelCall).toHaveBeenCalledTimes(2);
      expect(recordModelCall.mock.calls[0]![0]).not.toHaveProperty("wireEffort");
      expect(recordModelCall.mock.calls[1]![0]).toMatchObject({ wireEffort: "high", configurationUpdate: false });
      expect(writeDebug).toHaveBeenCalledWith("llm-calls", expect.stringMatching(/\.request$/u), expect.objectContaining({
        provider: expect.objectContaining({ wireEffort: "high", configurationUpdate: false })
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("model routing overrides", () => {
  it("preserves catalog metadata and unrelated compatibility settings without mutation", () => {
    const original: Model<"openai-completions"> = {
      ...catalogModel(), api: "openai-completions",
      compat: { supportsDeveloperRole: false, requiresReasoningContentOnAssistantMessages: true,
        openRouterRouting: { data_collection: "deny", zdr: true, only: ["crusoe/fp8"], order: ["crusoe/fp8"],
          quantizations: ["fp8"], allow_fallbacks: false, require_parameters: true } }
    };
    const before = structuredClone(original);
    const result = applyModelOverrides(original);
    expect(result).toEqual({ ...before, compat: { ...before.compat, thinkingFormat: "openrouter" } });
    expect(result.thinkingLevelMap).toEqual(original.thinkingLevelMap);
    expect(original).toEqual(before);
    expect(applyModelOverrides(result)).toEqual(result);
  });

  it.each([
    { provider: "deepseek" },
    { id: "other/deepseek-v4.1-flash" },
    { id: "deepseek-other/model" },
    { id: "z-ai-other/glm-5.3" },
    { id: "anthropic/claude-opus-4" },
    { provider: "zai", id: "z-ai/glm-5.3-flash" },
    { api: "openai-responses" as const }
  ])("leaves unmatched models alone: %j", (change) => {
    const model = { ...catalogModel(), ...change };
    expect(applyModelOverrides(model)).toBe(model);
    expect(requiresAutomaticSubmitToolChoice(model)).toBe(false);
  });

  it.each(["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-pro", "deepseek/deepseek-r1", "deepseek/deepseek-chat", "deepseek/future-model:free"])("sets default upstream and precision preferences for OpenRouter DeepSeek model %s", (id) => {
    const original = { ...catalogModel(), id };
    const result = applyModelOverrides(original);
    expect(modelProviderRouting(result)).toEqual(routing);
    expect(requiresAutomaticSubmitToolChoice(original)).toBe(true);
    expect(requiresAutomaticSubmitToolChoice(result)).toBe(true);
    expect(result.thinkingLevelMap).toEqual(original.thinkingLevelMap);
  });

  it("filters explicitly sub-8-bit hosts from the dated 1214 catalog fixture", () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/openrouter-deepseek-1214-endpoints.json", import.meta.url), "utf8")) as {
      endpoints: Array<{ tag: string; quantization: string; supportedParameters: string[] }>;
    };
    const quantizations = modelProviderRouting(applyModelOverrides(catalogModel()))?.quantizations ?? [];
    const eligible = fixture.endpoints.filter(endpoint => quantizations.includes(endpoint.quantization));
    expect(eligible.map(endpoint => endpoint.tag)).toEqual(["inferact-vllm", "cloudflare", "deepseek", "crusoe/fp8"]);
    expect(eligible.find(endpoint => endpoint.tag === "inferact-vllm")?.supportedParameters).toEqual(["reasoning", "reasoning_effort"]);
    expect(eligible.find(endpoint => endpoint.tag === "crusoe/fp8")?.supportedParameters).toEqual(
      expect.arrayContaining(["tools", "tool_choice"])
    );
  });

  it.each(["z-ai/glm-5.3-flash", "z-ai/glm-5.3", "z-ai/future-model:free"])("routes OpenRouter Z.AI models without changing capabilities: %s", id => {
    const original: Model<"openai-completions"> = { ...catalogModel(), api: "openai-completions", id,
      compat: { supportsDeveloperRole: false, thinkingFormat: "openrouter", openRouterRouting: { data_collection: "deny", only: ["old"], allow_fallbacks: true } } };
    const before = structuredClone(original);
    const result = applyModelOverrides(original);
    expect(modelProviderRouting(result)).toEqual({ only: ["together", "fireworks", "cloudflare"], order: ["together", "fireworks", "cloudflare"], allow_fallbacks: false, data_collection: "deny" });
    expect(result).toEqual({ ...before, compat: { ...before.compat, openRouterRouting: modelProviderRouting(result) } });
    expect(original).toEqual(before);
    expect(applyModelOverrides(result)).toEqual(result);
    expect(requiresAutomaticSubmitToolChoice(result)).toBe(false);
  });

  it.each([
    ["deepseek/deepseek-v4.1-flash", false], ["deepseek/deepseek-v4.1-flash", true],
    ["deepseek/deepseek-v4.1-flash-1214", false], ["deepseek/deepseek-v4.1-flash-1214", true],
    ["z-ai/glm-5.3-flash", false], ["z-ai/glm-5.3-flash", true]
  ] as const)("serializes %s routing in the actual Pi request body (forced submit: %s)", async (modelId, forced) => {
    const expectedRouting = modelId.startsWith("deepseek/") ? routing : {
      only: ["together", "fireworks", "cloudflare"], order: ["together", "fireworks", "cloudflare"], allow_fallbacks: false
    };
    vi.stubEnv("OPENROUTER_API_KEY", "test-only-key");
    try {
      const catalogBefore = structuredClone(getCodegeniePiModels().getModel("openrouter", modelId));
      const adapter = createRealPiAiAdapter();
      const model = (await adapter.resolveModel({ provider: "openrouter", model: modelId }))!;
      expect(modelProviderRouting(model.raw)).toEqual(expectedRouting);
      let payload: unknown;
      // Inspect Pi's serialized request before transport; never send a paid call.
      await adapter.complete(model, { messages: [{ role: "user", content: "test", timestamp: 0 }], tools: [{ name: "submit_review", description: "Submit", parameters: { type: "object", properties: {} } }] }, {
        submitToolName: "submit_review", reasoning: "low", maxRetries: 0,
        ...(forced ? { toolChoice: { type: "tool", name: "submit_review" } } : {}),
        onPayload: (body: unknown) => { payload = body; throw new Error("stop before network"); }
      });
      expect(payload).toMatchObject({ model: model.id, provider: expectedRouting, stream: true, reasoning: { effort: "low" } });
      expect(payload).not.toHaveProperty("output_config");
      expect(effortWireProtocol(model.raw, "low", 1)).toBeUndefined();
      expect((payload as { provider: object }).provider).not.toHaveProperty("require_parameters");
      if (forced) expect(payload).toMatchObject({ tool_choice: modelId.startsWith("deepseek/") ? "auto" : { type: "function", function: { name: "submit_review" } } });
      expect((payload as { tools: unknown[] }).tools).toHaveLength(1);
      expect(getCodegeniePiModels().getModel(model.provider, model.id)).toEqual(catalogBefore);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Anthropic models that cannot disable thinking (issue #46)", () => {
  const anthropicModel = (id: string) => getCodegeniePiModels().getModel("anthropic", id)!;

  // Pi's catalog marks these models thinkingLevelMap.off === null. Opus 5.5,
  // Sonnet 5.5 and Fable 5.1/5.2 reject a forced tool_choice with HTTP 400;
  // Fable 5 accepts it but takes the automatic path too (accepted deviation).
  it.each(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2", "claude-fable-5"])("submits %s with automatic tool choice", (id) => {
    expect(anthropicModel(id).thinkingLevelMap?.off).toBeNull();
    expect(requiresAutomaticSubmitToolChoice(anthropicModel(id))).toBe(true);
  });

  it.each(["claude-opus-5", "claude-opus-4-8", "claude-sonnet-5", "claude-sonnet-4-6", "claude-haiku-5-5"])("keeps forced submit for %s", (id) => {
    expect(requiresAutomaticSubmitToolChoice(anthropicModel(id))).toBe(false);
  });

  it("applies only to the Anthropic Messages API", () => {
    expect(requiresAutomaticSubmitToolChoice({ ...anthropicModel("claude-opus-5-5"), api: "bedrock-converse-stream" })).toBe(false);
  });

  it.each([
    ["claude-opus-5-5", false], ["claude-fable-5-2", false], ["claude-opus-5", true], ["claude-haiku-5-5", true]
  ] as const)("serializes the submit request %s accepts in the actual Pi request body (forced: %s)", async (modelId, forced) => {
    const home = mkdtempSync(path.join(tmpdir(), "codegenie-46-"));
    vi.stubEnv("CODEGENIE_HOME", home);
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only-key");
    try {
      const adapter = createRealPiAiAdapter();
      const model = (await adapter.resolveModel({ provider: "anthropic", model: modelId }))!;
      let payload: unknown;
      // Inspect Pi's serialized request before transport; never send a paid call.
      await adapter.complete(model, { messages: [{ role: "user", content: "test", timestamp: 0 }], tools: [{ name: "submit_plan", description: "Submit", parameters: { type: "object", properties: {} } }] }, {
        submitToolName: "submit_plan", reasoning: "high", maxRetries: 0, toolChoice: { type: "tool", name: "submit_plan" },
        onPayload: (body: unknown) => { payload = body; throw new Error("stop before network"); }
      }).catch(() => undefined);
      if (forced) {
        expect(payload).toMatchObject({ tool_choice: { type: "tool", name: "submit_plan" }, thinking: { type: "disabled" } });
      } else {
        // Default settings: the 400-rejected named choice must not be sent, and
        // the configured effort still reaches the model.
        expect(payload).toMatchObject({ tool_choice: { type: "auto" }, thinking: { type: "adaptive" }, output_config: { effort: "high" } });
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
