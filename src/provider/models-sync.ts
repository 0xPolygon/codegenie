import { PI_AI_VERSION } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import pLimit from "p-limit";
import { getCodegeniePaths } from "../config/paths.js";
import { redactThenTruncate } from "../telemetry/redaction.js";
import type { CodegeniePaths } from "../types.js";
import { CodegenieError } from "../util/errors.js";
import packageMetadata from "../../package.json" with { type: "json" };
import {
  LOCAL_CATALOG_SOURCE, SUPPORTED_LOCAL_APIS, localBuiltinModels, localModelsFileSchema,
  projectShardRow, shardRowId, type LocalModelEntry
} from "./local-models.js";

type ProviderReport = {
  status: "updated" | "failed";
  added: string[];
  nowBuiltIn: string[];
  skipped: { id: string; reason: string }[];
  error?: string;
};
export type SyncReport = { perProvider: Record<string, ProviderReport> };
type CatalogSection = { models: LocalModelEntry[]; etag?: string; lastModified?: number };

export async function syncModels(opts: {
  providers?: string[];
  all?: boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  paths?: CodegeniePaths;
} = {}): Promise<SyncReport> {
  const supported = [...new Set<string>(SUPPORTED_LOCAL_APIS.map(pair => pair.provider))];
  const requested = [...new Set(opts.providers)];
  for (const provider of requested) {
    if (!supported.includes(provider)) {
      throw new CodegenieError("invalid_args", `unsupported catalog provider ${provider}; supported: ${supported.join(", ")}`);
    }
  }
  const providers = opts.all || requested.length === 0 ? supported : requested;
  const paths = opts.paths ?? getCodegeniePaths();
  const fetchCatalog = opts.fetch ?? fetch;
  const buildVersion = process.env.CODEGENIE_BUILD_VERSION?.trim();
  const packageVersion = buildVersion !== undefined && isReleaseVersion(buildVersion) ? buildVersion : packageMetadata.version;
  if (!isReleaseVersion(packageVersion)) throw new CodegenieError("config_error", "invalid Codegenie package version");
  const prior = readPreviousCatalog(paths.modelsPath);
  const updated: Record<string, CatalogSection> = {};
  const limit = pLimit(4);
  const results = await Promise.all(providers.map(provider => limit(async () => {
    const report: ProviderReport = { status: "failed", added: [], nowBuiltIn: [], skipped: [] };
    try {
      const url = new URL(`${LOCAL_CATALOG_SOURCE}/${provider}`);
      url.searchParams.set("types", "chat");
      url.searchParams.set("pi-version", PI_AI_VERSION);
      const response = await fetchCatalog(url, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { accept: "application/json", "User-Agent": `codegenie/${packageVersion} (pi-ai/${PI_AI_VERSION})` }
      });
      if (response.status !== 200) {
        report.error = await catalogHttpError(response);
        return [provider, report] as const;
      }
      const rows = parseShard(await response.json());
      const builtin = localBuiltinModels(provider);
      const builtinIds = new Set(builtin.map(model => model.id));
      const entries = new Map<string, LocalModelEntry>();
      for (const row of rows) {
        const id = shardRowId(row);
        if (builtinIds.has(id)) continue;
        const projected = projectShardRow(row, provider, builtin);
        if ("skip" in projected) report.skipped.push({ id, reason: projected.skip });
        else if (entries.has(id)) report.skipped.push({ id, reason: "duplicate-id" });
        else entries.set(id, projected.entry);
      }
      const oldRows = asRecord(asRecord(prior?.providers)?.[provider])?.models;
      if (Array.isArray(oldRows)) {
        report.nowBuiltIn = [...new Set(oldRows.map(shardRowId).filter(id => builtinIds.has(id)))].sort();
      }
      const etag = response.headers.get("etag");
      const lastModified = Date.parse(response.headers.get("last-modified") ?? "");
      updated[provider] = {
        models: [...entries.values()],
        ...(etag ? { etag } : {}),
        ...(Number.isFinite(lastModified) && lastModified >= 0 ? { lastModified } : {})
      };
      report.added = [...entries.keys()];
      report.status = "updated";
    } catch (error) {
      report.error = error instanceof InvalidShard ? error.message : "could not fetch or parse pi.dev model catalog";
    }
    return [provider, report] as const;
  })));

  if (Object.keys(updated).length > 0) {
    // Only openrouter is supported, so a successful fetch replaces the
    // entire supported snapshot and advances its version provenance.
    const catalog = localModelsFileSchema.parse({
      schemaVersion: 1, source: LOCAL_CATALOG_SOURCE, syncedForPiAi: PI_AI_VERSION,
      syncedAt: (opts.now?.() ?? new Date()).toISOString(), providers: updated
    });
    writeCatalog(paths, catalog);
  }
  return { perProvider: Object.fromEntries(results) };
}

function isReleaseVersion(version: string): boolean {
  return version.length <= 64 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(version);
}

async function catalogHttpError(response: Response): Promise<string> {
  switch (response.status) {
    case 404:
      return `pi.dev has no model catalog compatible with pi-ai ${PI_AI_VERSION}`;
    case 400: {
      const body = redactThenTruncate((await response.text()).replace(/\s+/gu, " ").trim(), 200);
      return `pi.dev rejected the catalog request (pi-version ${PI_AI_VERSION}): ${body}`;
    }
    default:
      return `pi.dev model catalog returned HTTP ${response.status}`;
  }
}

class InvalidShard extends Error {}

function parseShard(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  const object = asRecord(data);
  if (object) {
    if (Array.isArray(object.models)) return object.models;
    const rows = Object.values(object);
    if (rows.every(row => typeof asRecord(row)?.id === "string")) return rows;
  }
  throw new InvalidShard("pi.dev returned an invalid model catalog");
}

function readPreviousCatalog(file: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CodegenieError("config_error", "could not read the previous models.json", { cause: error });
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function writeCatalog(paths: CodegeniePaths, catalog: unknown): void {
  const tmp = `${paths.modelsPath}.${randomUUID()}.tmp`;
  let owned = false;
  try {
    mkdirSync(paths.home, { recursive: true, mode: 0o700 });
    const fd = openSync(tmp, "wx", 0o600);
    owned = true;
    try {
      writeFileSync(fd, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, paths.modelsPath);
    owned = false;
  } catch (error) {
    throw new CodegenieError("config_error", "could not write models.json", { cause: error });
  } finally {
    if (owned) unlinkSync(tmp);
  }
}
