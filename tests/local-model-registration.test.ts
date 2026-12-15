import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { PI_AI_VERSION, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createPiRunner, createRealPiAiAdapter } from "../src/llm/pi-runner.js";
import { projectShardRow } from "../src/provider/local-models.js";
import { applyModelOverrides, modelProviderRouting, requiresAutomaticSubmitToolChoice } from "../src/provider/models-override.js";
import { getCodegeniePiModels } from "../src/provider/pi-ai-models.js";
import {
  createFileAuthStorage, createPiCredentialStore, getCodegeniePaths, loadProviderSettings, runProviderCommand
} from "../src/provider/provider-services.js";
import { clearRegisteredSecretsForTests, stripCredentials } from "../src/telemetry/redaction.js";

import { defaultConfig } from "../src/config/schema.js";
import { SubmitPacketReviewSchema } from "../src/llm/schemas.js";
import { createRunTelemetry } from "../src/telemetry/run-artifacts.js";

const id = "deepseek/deepseek-v4.1-flash-1214";
const builtinId = "deepseek/deepseek-v4.1-flash-1017";
const provider = "openrouter";
const expectedRouting = {
  order: ["deepseek", "fireworks", "together"],
  quantizations: ["int8", "fp8", "fp16", "bf16", "fp32", "unknown"]
};
const key = "fixture-only-secret-for-model-registration";
const dirs: string[] = [];
const row: unknown = JSON.parse(readFileSync(new URL("./fixtures/pi-dev-openrouter-1214.json", import.meta.url), "utf8"));

function fixtureHome({ userCatalog = true } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "codegenie-model-registration-"));
  dirs.push(home);
  const paths = getCodegeniePaths(home);
  const projected = projectShardRow(row);
  if (!("entry" in projected)) throw new Error(projected.skip);
  if (userCatalog) writeFileSync(paths.modelsPath, JSON.stringify({
    schemaVersion: 1, source: "https://pi.dev/api/models/providers", syncedForPiAi: PI_AI_VERSION,
    syncedAt: "2026-12-14T16:00:00.000Z",
    providers: { openrouter: { models: [
      { ...projected.entry, name: "User catalog 1214" }, { ...projected.entry, id: builtinId, contextWindow: 1 }
    ] } }
  }));
  const auth = createFileAuthStorage(paths);
  auth.set(provider, { type: "api_key", apiKey: key, createdAt: "2026-12-14T16:00:00.000Z" });
  return { home, paths, auth };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  clearRegisteredSecretsForTests();
});

test.each([["high", "high"], ["medium", "high"], ["xhigh", "max"]])(
  "selects the synced model at %s using the stated levels", async (suffix, effective) => {
    const { home, paths } = fixtureHome();
    await runProviderCommand(["provider", "use", `openrouter/${id}:${suffix}`], { homeOverride: home, writeOut() {} });
    expect(loadProviderSettings(paths)).toEqual({ defaultProvider: provider, defaultModel: id, defaultReasoning: effective });
  }
);

test("lists synced prices while keeping the built-in entry authoritative", async () => {
  const { home, paths } = fixtureHome();
  let output = "";
  await runProviderCommand(["provider", "models", "1214"], { homeOverride: home, writeOut: value => { output += value; } });
  expect(output).toContain("local, listed USD/M: input $0.15, output $0.6, cache read $0.003, cache write unknown");
  const singleton = getCodegeniePiModels(undefined, paths);
  expect(singleton.getModel(provider, id)).toMatchObject({ name: "User catalog 1214", label: "synced" });
  expect(singleton.getModel(provider, builtinId)?.contextWindow).toBeGreaterThan(1);
  expect(singleton.getAllModels(provider).filter(model => model.id === id)).toHaveLength(1);
});

test("resolves and selects the bundled 1214 at high without a user catalog", async () => {
  const { home, paths } = fixtureHome({ userCatalog: false });
  await runProviderCommand(["provider", "use", `openrouter/${id}:high`], { homeOverride: home, writeOut() {} });
  expect(loadProviderSettings(paths)).toEqual({ defaultProvider: provider, defaultModel: id, defaultReasoning: "high" });
  let output = "";
  await runProviderCommand(["provider", "models", "1214"], { homeOverride: home, writeOut: value => { output += value; } });
  expect(output).toContain("bundled, listed USD/M");
  const adapter = createRealPiAiAdapter({ codegenieHome: home });
  const model = await adapter.resolveModel({ provider, model: id });
  expect(model).toMatchObject({ catalogUse: { source: "bundled", bundled: { id }, endpoint: "https://openrouter.ai/api/v1" } });
  expect(model?.localCatalogEntry?.id).toBe(id);
  expect(model?.raw).toMatchObject({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  expect(await adapter.resolveModel({ provider, model: "z-ai/glm-5.3:free" })).toBeUndefined();
});

test("review resolution retains request compatibility and wrapped credential redaction", async () => {
  const { home, paths, auth } = fixtureHome();
  const adapter = createRealPiAiAdapter({ codegenieHome: home });
  const resolved = await adapter.resolveModel({ provider, model: id });
  expect(resolved?.localCatalogEntry?.id).toBe(id);
  const raw = resolved?.raw as Model<Api>;
  expect(raw.compat).toMatchObject({ requiresReasoningContentOnAssistantMessages: true });
  expect(modelProviderRouting(raw)).toEqual(expectedRouting);
  expect(requiresAutomaticSubmitToolChoice(raw)).toBe(true);

  clearRegisteredSecretsForTests();
  const models = getCodegeniePiModels(createPiCredentialStore(auth), paths);
  const model = models.getModel(provider, id)!;
  expect((await models.getAuth(model.provider))?.auth.apiKey).toBe(key);
  expect(stripCredentials(key)).not.toContain(key);
});

test.each([[builtinId, false], [id, true], [id, false]] as const)(
  "serializes exact %s (user catalog: %s) with fallback eligibility and DeepSeek submit compatibility", async (modelId, userCatalog) => {
  const { home, paths } = fixtureHome({ userCatalog });
  const adapter = createRealPiAiAdapter({ codegenieHome: home });
  const resolved = await adapter.resolveModel({ provider, model: modelId });
  expect(resolved?.id).toBe(modelId);
  expect(resolved?.localCatalogEntry?.id).toBe(modelId === id ? id : undefined);
  const catalogModel = getCodegeniePiModels(undefined, paths).getModel(provider, modelId) as Model<"openai-completions">;
  const restricted = { ...resolved!, raw: applyModelOverrides({
    ...catalogModel, compat: { ...catalogModel.compat, openRouterRouting: { data_collection: "deny", zdr: true } }
  }) };

  const captured: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return Response.json({ error: { message: "capture complete" } }, { status: 400 });
  };
  const submit = { name: "submit_review", description: "Submit", parameters: { type: "object", properties: {} } };
  const options = { fetch, reasoning: "high", maxRetries: 0, submitToolName: "submit_review" };
  const user = { role: "user", content: "Review the fixture.", timestamp: 0 };
  await adapter.complete(resolved!, {
    messages: [user],
    tools: [{ ...submit, name: "read_range" }, submit]
  }, options);
  const continuation = await adapter.complete(restricted, {
    messages: [
      user, { role: "assistant", api: "openai-completions", provider, model: modelId, timestamp: 1,
        usage: { input: 4, output: 2, totalTokens: 6, cacheRead: 0, cacheWrite: 0 }, stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "Retain this reasoning.", thinkingSignature: "reasoning_content" },
          { type: "toolCall", id: "fixture_call", name: "read_range", arguments: {} }
        ] },
      { role: "toolResult", toolCallId: "fixture_call", toolName: "read_range", timestamp: 2,
        content: [{ type: "text", text: "Example file." }], isError: false }
    ],
    tools: [submit]
  }, { ...options, toolChoice: { type: "tool", name: "submit_review" } });

  expect(captured, continuation.errorMessage).toHaveLength(2);
  expect(captured[0]).toMatchObject({ model: modelId, reasoning: { effort: "high" }, tools: [
    { function: { name: "read_range" } }, { function: { name: "submit_review" } }
  ] });
  expect(captured[0]).toHaveProperty("provider", expectedRouting);
  expect(captured[1]).toMatchObject({ model: modelId, reasoning: { effort: "high" }, tool_choice: "auto",
    tools: [{ function: { name: "submit_review" } }],
    messages: expect.arrayContaining([expect.objectContaining({ role: "assistant", reasoning_content: "Retain this reasoning." })])
  });
  expect(captured[1]).toHaveProperty("provider", { ...expectedRouting, data_collection: "deny", zdr: true });
});

test("binds the catalog bytes and effective model overrides in run.json", async () => {
  const { home, paths } = fixtureHome();
  const catalogHash = createHash("sha256").update(readFileSync(paths.modelsPath)).digest("hex");
  const run = createRunTelemetry({ codegenieHome: home, telemetryConfig: { ...defaultConfig.telemetry, enabled: true } });
  const { runDir } = await run.attachRunDirectory(home);
  const real = createRealPiAiAdapter({ codegenieHome: home });
  const local = await real.resolveModel({ provider, model: id });
  const builtin = await real.resolveModel({ provider, model: builtinId });
  for (const model of [local!, builtin!]) {
    const runner = createPiRunner({
      llmConfig: { provider, model: model.id, reasoning: "high", maxConcurrentCalls: 1 },
      telemetry: run.recorder, logger: run.logger, runSignal: new AbortController().signal,
      adapter: {
        ...real, resolveModel: () => model,
        complete: async () => ({
          role: "assistant", provider, model: model.id, stopReason: "toolUse",
          content: [{ type: "toolCall", id: "submit", name: "submit_review",
            arguments: { findings: [], followUpHints: [], uncertainties: [] }, argumentParse: { state: "strict" } }]
        })
      },
      hooks: { checkpoint: () => "ok", onUsage() {} }
    });
    await runner.runStructured({ stage: 7, prompt: "fixture", schema: SubmitPacketReviewSchema,
      templateVersion: "fixture", timeoutMs: 1000 });
  }
  await run.finalize({ status: "completed_full", exitCode: 0 });
  const data = JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8"));
  for (const idUsed of [id, builtinId]) {
    expect(data.modelCatalog.modelsUsed[`${provider}/${idUsed}`].overrides.openRouterRouting).toEqual(expectedRouting);
  }
  expect(data.modelCatalog).toMatchObject({
    piAi: PI_AI_VERSION, local: { sha256: catalogHash, loaded: 1, shadowed: 1 },
    modelsUsed: {
      [`${provider}/${id}`]: { source: "local", local: local?.localCatalogEntry, endpoint: "https://openrouter.ai/api/v1" },
      [`${provider}/${builtinId}`]: { source: "builtin" }
    }
  });
});
