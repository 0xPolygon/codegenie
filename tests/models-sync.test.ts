import { closeSync, fstatSync, linkSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PI_AI_VERSION } from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import { executeProviderCommand, expandProviderAlias } from "../src/cli/provider-command.js";
import { getCodegeniePaths } from "../src/config/paths.js";
import { syncModels } from "../src/provider/models-sync.js";
import { projectShardRow } from "../src/provider/local-models.js";
import packageMetadata from "../package.json" with { type: "json" };

const sample = JSON.parse(readFileSync(new URL("./fixtures/pi-dev-openrouter-1214.json", import.meta.url), "utf8"));
const builtinId = "deepseek/deepseek-v4.1-flash-1017";
const zeroId = "deepseek/fixture-zero-output-rate";
const dirs: string[] = [];
const now = () => new Date("2026-12-14T16:00:00Z");

function fixtureHome() {
  const home = mkdtempSync(path.join(tmpdir(), "codegenie-model-sync-"));
  dirs.push(home);
  return getCodegeniePaths(home);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("projects the version-matched catalog, prunes built-ins, and atomically replaces the file", async () => {
  const paths = fixtureHome();
  const old = projectShardRow({ ...sample, id: builtinId });
  if (!("entry" in old)) throw new Error(old.skip);
  const previousCatalog = JSON.stringify({
    schemaVersion: 1, source: "https://pi.dev/api/models/providers", syncedAt: now().toISOString(),
    syncedForPiAi: "1.9.0", providers: { openrouter: { models: [old.entry] } }
  });
  writeFileSync(paths.modelsPath, previousCatalog, { mode: 0o644 });
  // An in-place write would also change this link to the original inode.
  const originalPath = path.join(paths.home, "original-models.json");
  linkSync(paths.modelsPath, originalPath);
  const shard = [
    { ...sample, id: builtinId },
    sample,
    { ...sample, id: "image", type: "image" },
    { ...sample, id: "messages", api: "anthropic-messages" },
    { ...sample, id: "no-levels", thinkingLevelMap: undefined },
    { ...sample, id: zeroId, cost: { ...sample.cost, output: 0 } },
    { ...sample, id: "headers", compat: { ...sample.compat, headers: { insecure: "value" } } },
    { ...sample, id: "bad-endpoint", baseUrl: "https://example.invalid" }
  ];
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ models: shard }, {
    headers: { etag: '"fixture"', "last-modified": now().toUTCString() }
  }));

  vi.stubEnv("CODEGENIE_BUILD_VERSION", "fixture-invalid-build-version");
  const report = await syncModels({ paths, fetch, now });
  expect(readFileSync(originalPath, "utf8")).toBe(previousCatalog);
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(`https://pi.dev/api/models/providers/openrouter?types=chat&pi-version=${PI_AI_VERSION}`);
  const headers = new Headers(init?.headers);
  expect(headers.get("user-agent")).toBe(`codegenie/${packageMetadata.version} (pi-ai/${PI_AI_VERSION})`);
  expect(headers.get("accept")).toBe("application/json");
  expect(headers.get("authorization")).toBeNull();
  expect(report.perProvider.openrouter).toEqual({
    status: "updated", added: [sample.id, zeroId], nowBuiltIn: [builtinId], skipped: [
      { id: "image", reason: "unsupported-model-type" },
      { id: "messages", reason: "unsupported-provider-api" },
      { id: "no-levels", reason: "levels-not-stated" },
      { id: "headers", reason: "unrecognized-field compat.headers" },
      { id: "bad-endpoint", reason: "endpoint-mismatch" }
    ]
  });
  const current = openSync(paths.modelsPath, "r");
  let catalog;
  try {
    expect(fstatSync(current).mode & 0o777).toBe(0o600);
    catalog = JSON.parse(readFileSync(current, "utf8"));
  } finally {
    closeSync(current);
  }
  expect(catalog).toMatchObject({
    syncedForPiAi: PI_AI_VERSION, syncedAt: now().toISOString(),
    providers: { openrouter: { lastModified: now().valueOf(), etag: '"fixture"' } }
  });
  const models = catalog.providers.openrouter.models;
  expect(models.map((row: { id: string }) => row.id)).toEqual([sample.id, zeroId]);
  expect(models[0]).not.toHaveProperty("baseUrl");
  expect(models[0].listedPrice).not.toHaveProperty("cacheWrite");
  expect(models[1].listedPrice).not.toHaveProperty("output");
  expect(readdirSync(paths.home).sort()).toEqual(["models.json", "original-models.json"]);
});

test.each([
  [404, `pi.dev has no model catalog compatible with pi-ai ${PI_AI_VERSION}`],
  [400, `pi.dev rejected the catalog request (pi-version ${PI_AI_VERSION}): incompatible request`],
  [500, "pi.dev model catalog returned HTTP 500"],
  [0, "could not fetch or parse pi.dev model catalog"]
])("surfaces HTTP %s or network failure and preserves the old file", async (status, expected) => {
  const paths = fixtureHome();
  const prior = '{"lastGood":true}\n';
  writeFileSync(paths.modelsPath, prior);
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (!status) throw new TypeError("mock transport failure");
    return new Response("incompatible request", { status });
  }));
  const output = vi.fn();
  await expect(executeProviderCommand(["provider", "sync-models", "openrouter"], {
    homeOverride: paths.home, writeOut: output
  })).rejects.toMatchObject({ code: "provider_unavailable" });
  expect(output).toHaveBeenCalledWith(`openrouter: ${expected}\n`);
  expect(readFileSync(paths.modelsPath, "utf8")).toBe(prior);
});

test("uses a valid build release version in the honest User-Agent", async () => {
  vi.stubEnv("CODEGENIE_BUILD_VERSION", "3.1.4-rc.1+build.2");
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json([sample]));
  await syncModels({ paths: fixtureHome(), fetch, now });
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("user-agent")).toBe(
    `codegenie/3.1.4-rc.1+build.2 (pi-ai/${PI_AI_VERSION})`
  );
});

test("rejects an unsupported provider before fetching", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const args = expandProviderAlias(["models", "sync", "anthropic"]);
  expect(args).toEqual(["provider", "sync-models", "anthropic"]);
  await expect(executeProviderCommand(args!, { homeOverride: fixtureHome().home })).rejects.toMatchObject({
    code: "invalid_args", message: expect.stringContaining("supported: openrouter")
  });
  expect(fetch).not.toHaveBeenCalled();
});

test("accepts keyed model values and preserves the previous snapshot on a malformed object", async () => {
  const paths = fixtureHome();
  const report = await syncModels({ paths, now, fetch: async () => Response.json({ [sample.id]: sample }) });
  const prior = readFileSync(paths.modelsPath, "utf8");
  expect(report.perProvider.openrouter?.added).toEqual([sample.id]);
  const failure = await syncModels({ paths, now, fetch: async () => Response.json({ error: "shard missing" }) });
  expect(failure.perProvider.openrouter).toMatchObject({ status: "failed", error: "pi.dev returned an invalid model catalog" });
  expect(readFileSync(paths.modelsPath, "utf8")).toBe(prior);
});
