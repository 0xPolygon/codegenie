import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { PI_AI_VERSION, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createPiRunner, createRealPiAiAdapter } from "../src/llm/pi-runner.js";
import { projectShardRow } from "../src/provider/local-models.js";
import { modelProviderRouting, requiresAutomaticSubmitToolChoice } from "../src/provider/models-override.js";
import { getCodegeniePiModels } from "../src/provider/pi-ai-models.js";
import {
  createFileAuthStorage, createPiCredentialStore, getCodegeniePaths, loadProviderSettings, runProviderCommand
} from "../src/provider/provider-services.js";
import { clearRegisteredSecretsForTests, stripCredentials } from "../src/telemetry/redaction.js";

import { defaultConfig } from "../src/config/schema.js";
import { SubmitPacketReviewSchema } from "../src/llm/schemas.js";
import { createRunTelemetry } from "../src/telemetry/run-artifacts.js";

const id = "deepseek/deepseek-v4.1-flash-1214";
const provider = "openrouter";
const key = "fixture-only-secret-for-model-registration";
const dirs: string[] = [];
const row: unknown = JSON.parse(readFileSync(new URL("./fixtures/pi-dev-openrouter-1214.json", import.meta.url), "utf8"));

function fixtureHome() {
  const home = mkdtempSync(path.join(tmpdir(), "codegenie-model-registration-"));
  dirs.push(home);
  const paths = getCodegeniePaths(home);
  const projected = projectShardRow(row);
  if (!("entry" in projected)) throw new Error(projected.skip);
  writeFileSync(paths.modelsPath, JSON.stringify({
    schemaVersion: 1, source: "https://pi.dev/api/models/providers", syncedForPiAi: PI_AI_VERSION,
    syncedAt: "2026-12-14T16:00:00.000Z",
    providers: { openrouter: { models: [projected.entry, { ...projected.entry, id: "deepseek/deepseek-v4.1-flash-1017", contextWindow: 1 }] } }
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
  expect(output).toContain("synced, listed USD/M: input $0.15, output $0.6, cache read $0.003, cache write unknown");
  const singleton = getCodegeniePiModels(undefined, paths);
  expect(singleton.getModel(provider, "deepseek/deepseek-v4.1-flash-1017")?.contextWindow).toBeGreaterThan(1);
  expect(singleton.getAllModels(provider).filter(model => model.id === id)).toHaveLength(1);
});

test("review resolution retains request compatibility and wrapped credential redaction", async () => {
  const { home, paths, auth } = fixtureHome();
  const adapter = createRealPiAiAdapter({ codegenieHome: home });
  const resolved = await adapter.resolveModel({ provider, model: id });
  expect(resolved?.localCatalogEntry?.id).toBe(id);
  const raw = resolved?.raw as Model<Api>;
  expect(raw.compat).toMatchObject({ requiresReasoningContentOnAssistantMessages: true });
  expect(modelProviderRouting(raw)).toMatchObject({ only: ["deepseek", "fireworks", "together"], allow_fallbacks: false });
  expect(requiresAutomaticSubmitToolChoice(raw)).toBe(true);

  clearRegisteredSecretsForTests();
  const models = getCodegeniePiModels(createPiCredentialStore(auth), paths);
  const model = models.getModel(provider, id)!;
  expect((await models.getAuth(model.provider))?.auth.apiKey).toBe(key);
  expect(stripCredentials(key)).not.toContain(key);
});

test("binds the catalog bytes and effective model overrides in run.json", async () => {
  const { home, paths } = fixtureHome();
  const catalogHash = createHash("sha256").update(readFileSync(paths.modelsPath)).digest("hex");
  const run = createRunTelemetry({ codegenieHome: home, telemetryConfig: { ...defaultConfig.telemetry, enabled: true } });
  const { runDir } = await run.attachRunDirectory(home);
  const real = createRealPiAiAdapter({ codegenieHome: home });
  const builtinId = "deepseek/deepseek-v4.1-flash-1017";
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
    expect(data.modelCatalog.modelsUsed[`${provider}/${idUsed}`].overrides.openRouterRouting).toMatchObject({
      only: ["deepseek", "fireworks", "together"], allow_fallbacks: false
    });
  }
  expect(data.modelCatalog).toMatchObject({
    piAi: PI_AI_VERSION, local: { sha256: catalogHash, loaded: 1, shadowed: 1 },
    modelsUsed: {
      [`${provider}/${id}`]: { source: "local", local: local?.localCatalogEntry, endpoint: "https://openrouter.ai/api/v1" },
      [`${provider}/${builtinId}`]: { source: "builtin" }
    }
  });
});
