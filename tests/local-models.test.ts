import { PI_AI_VERSION, type Api, type Model } from "@earendil-works/pi-ai";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getCodegeniePaths } from "../src/config/paths.js";
import {
  LOCAL_CATALOG_SOURCE, bundledCatalogStatus, localBuiltinModels, localModelsFileSchema,
  projectShardRow, readLocalCatalog, type LocalModelEntry
} from "../src/provider/local-models.js";
import { modelThinkingLevels, normalizeReasoningLevel } from "../src/provider/reasoning.js";

const provider = "openrouter";
const id = "deepseek/deepseek-v4.1-flash-1214";
const row: unknown = JSON.parse(readFileSync(new URL("./fixtures/pi-dev-openrouter-1214.json", import.meta.url), "utf8"));
const dirs: string[] = [];
const header = {
  schemaVersion: 1, source: LOCAL_CATALOG_SOURCE,
  syncedAt: "2026-12-14T16:00:00.000Z", syncedForPiAi: PI_AI_VERSION
};

function paths() {
  const directory = mkdtempSync(path.join(tmpdir(), "codegenie-local-models-"));
  dirs.push(directory);
  return getCodegeniePaths(directory);
}

function localFixture(): LocalModelEntry {
  const projected = projectShardRow(row);
  if (!("entry" in projected)) throw new Error(projected.skip);
  return projected.entry;
}

function catalog(providers: Record<string, unknown>) {
  const home = paths();
  writeFileSync(home.modelsPath, JSON.stringify({ ...header, providers }));
  return readLocalCatalog(home);
}

afterEach(() => {
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("local catalog boundary", () => {
  test("projects the 1214 shard row with explicit levels, unknown cache write and the trusted endpoint", () => {
    const entry = localFixture();
    expect(entry).not.toHaveProperty("baseUrl");
    expect(entry.listedPrice).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003, tiered: false });
    const result = catalog({ openrouter: { models: [entry] } });
    const model = result.entries.get(`openrouter/${id}`)?.model;
    expect(model).toMatchObject({
      id, baseUrl: "https://openrouter.ai/api/v1", label: "synced",
      compat: { requiresReasoningContentOnAssistantMessages: true },
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    });
    expect(model?.thinkingLevelMap).toEqual({
      off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max"
    });
    expect(result.status).toMatchObject({ state: "loaded", loaded: 1, shadowed: 0, rejected: [] });
    expect(result.status.sha256).toMatch(/^[\da-f]{64}$/u);
  });

  test("ignores a built-in ID before attempting to validate the shadowed entry", () => {
    const known = localBuiltinModels(provider).find(model => model.id === "deepseek/deepseek-v4.1-flash-1017")!;
    const result = catalog({ openrouter: { models: [
      { ...localFixture(), id: known.id, contextWindow: 1, headers: { Authorization: "fake" } }
    ] } });
    expect(result.status).toMatchObject({ loaded: 0, shadowed: 1, rejected: [] });
    expect(result.entries.size).toBe(0);
  });

  test.each([
    ["baseUrl", { baseUrl: "https://example.invalid" }, "unrecognized-field baseUrl"],
    ["headers", { headers: {} }, "unrecognized-field headers"],
    ["compat headers", { compat: { headers: {} } }, "unrecognized-field compat.headers"],
    ["compat baseUrl", { compat: { baseUrl: "https://example.invalid" } }, "unrecognized-field compat.baseUrl"],
    ["routing", { compat: { openRouterRouting: {} } }, "unrecognized-field compat.openRouterRouting"],
    ["resize", { inputLimits: { images: { resize: { extra: 1 } } } }, "unrecognized-field inputLimits.images.resize.extra"],
    ["API", { api: "anthropic-messages" }, "unsupported-provider-api"],
    ["absent levels", { thinkingLevelMap: undefined }, "levels-not-stated"],
    ["null levels", { thinkingLevelMap: { off: null, low: null, high: null, max: null } }, "levels-not-stated"]
  ])("rejects %s and retains a valid sibling", (_name, fields, reason) => {
    const valid = localFixture();
    const result = catalog({ openrouter: { models: [{ ...valid, id: "invalid", ...fields }, valid] } });
    expect(result.status).toMatchObject({ loaded: 1, rejected: [{ provider, id: "invalid", reason }] });
  });

  test.each(["unknown-provider", "openai-codex"])("rejects unsupported provider %s", unsupported => {
    const result = catalog({ [unsupported]: { models: [localFixture()] } });
    expect(result.status.rejected).toEqual([{ provider: unsupported, id, reason: "unsupported-provider-api" }]);
  });

  test("completes missing capabilities and only normalizes to a declared level", () => {
    const result = catalog({ openrouter: { models: [{ ...localFixture(), thinkingLevelMap: { high: "high" } }] } });
    const model = result.entries.get(`openrouter/${id}`)?.model;
    expect(model?.thinkingLevelMap).toMatchObject({ low: null, medium: null });
    expect(modelThinkingLevels(model)).toEqual(["high"]);
    expect(normalizeReasoningLevel("low", modelThinkingLevels(model))).toBe("high");
  });

  test.each(["{", JSON.stringify({ ...header, schemaVersion: 14, providers: {} })])(
    "ignores an unreadable or unsupported file", bytes => {
      const home = paths();
      writeFileSync(home.modelsPath, bytes);
      const result = readLocalCatalog(home);
      expect(result.status).toMatchObject({ state: "ignored", loaded: 0 });
      expect(result.status.warnings).toHaveLength(1);
    }
  );

  test.each([[], ["https://a.invalid", "https://b.invalid"]])(
    "rejects a missing or ambiguous built-in endpoint", (...urls: string[]) => {
      const home = paths();
      const builtin = localBuiltinModels(provider).find(model => model.api === "openai-completions")!;
      writeFileSync(home.modelsPath, JSON.stringify({ ...header, providers: { openrouter: { models: [localFixture()] } } }));
      const result = readLocalCatalog(home, (): Model<Api>[] => urls.map(baseUrl => ({ ...builtin, provider, baseUrl })));
      expect(result.status.rejected).toEqual([{ provider, id, reason: "ambiguous-endpoint" }]);
    }
  );

  test("explicit disable skips the user file and keeps the bundle", async () => {
    vi.resetModules();
    const loader = await import("../src/provider/local-models.js");
    const home = paths();
    writeFileSync(home.modelsPath, JSON.stringify({ ...header, providers: { openrouter: { models: [localFixture()] } } }));
    loader.disableLocalCatalog();
    expect(loader.localCatalogStatus(home).state).toBe("disabled");
    const model = loader.supplementalCatalogModels(provider, localBuiltinModels(provider), home).find(entry => entry.id === id);
    expect(model).toMatchObject({ label: "bundled", provider });
  });

  test("the shipped bundle passes the same schema and loader for the pinned pi-ai version", () => {
    const raw: unknown = JSON.parse(readFileSync(new URL("../bundled-models.json", import.meta.url), "utf8"));
    const checked = localModelsFileSchema.parse(raw);
    const { models } = checked.providers.openrouter!;
    expect(checked.syncedForPiAi).toBe(PI_AI_VERSION);
    expect(models.filter(({ id }) => id.endsWith(":free"))).toEqual([]);
    expect(models).toEqual(expect.arrayContaining([expect.objectContaining({
      id, thinkingLevelMap: expect.objectContaining({ high: "high" })
    })]));
    expect(bundledCatalogStatus()).toMatchObject({ state: "loaded", loaded: models.length, shadowed: 0, rejected: [] });
  });

  test("ignores an incompatible bundle with one notice and still loads the user catalog", async () => {
    vi.resetModules();
    vi.doMock("@earendil-works/pi-ai", async (importOriginal) => ({
      ...await importOriginal<typeof import("@earendil-works/pi-ai")>(), PI_AI_VERSION: "0.0.0"
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const loader = await import("../src/provider/local-models.js");
      const home = paths();
      const builtin = localBuiltinModels(provider);
      expect(loader.supplementalCatalogModels(provider, builtin, home)).toEqual([]);
      expect(loader.bundledCatalogStatus()).toMatchObject({ state: "ignored", loaded: 0, syncedForPiAi: PI_AI_VERSION });
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("bundled-models.json ignored"));
      const withUser = paths();
      writeFileSync(withUser.modelsPath, JSON.stringify({ ...header, providers: { openrouter: { models: [localFixture()] } } }));
      expect(loader.supplementalCatalogModels(provider, builtin, withUser)).toMatchObject([{ id, label: "synced" }]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("@earendil-works/pi-ai");
      vi.resetModules();
    }
  });
});
