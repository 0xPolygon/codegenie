import { PI_AI_VERSION, type Api, type Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { CompatSchemasByApi } from "@earendil-works/pi-ai/providers/compat-schema";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Check } from "typebox/value";
import { z } from "zod";
import { getCodegeniePaths } from "../config/paths.js";
import type { CodegeniePaths } from "../types.js";

export const LOCAL_CATALOG_SOURCE = "https://pi.dev/api/models/providers";
export const SUPPORTED_LOCAL_APIS = [{ provider: "openrouter", api: "openai-completions" }] as const;
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const text = z.string().min(1).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
const int = z.number().int().positive();
const positiveRate = z.number().positive();
const level = text.nullable().default(null);
const emptyRates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const listedPriceSchema = z.strictObject({
  input: positiveRate.optional(), output: positiveRate.optional(),
  cacheRead: positiveRate.optional(), cacheWrite: positiveRate.optional(), tiered: z.boolean()
});
const localEntrySchema = z.strictObject({
  id: text,
  name: text,
  api: z.literal("openai-completions"),
  reasoning: z.boolean(),
  thinkingLevelMap: z.strictObject({
    off: level, minimal: level, low: level, medium: level, high: level, xhigh: level, max: level
  }).prefault({}),
  input: z.array(z.enum(["text", "image"])),
  contextWindow: int,
  maxTokens: int,
  inputLimits: z.strictObject({
    images: z.strictObject({
      resize: z.strictObject({
        maxWidth: int.optional(), maxHeight: int.optional(),
        maxBytes: int.optional(), jpegQuality: int.optional()
      }).optional()
    }).optional()
  }).optional(),
  compat: z.strictObject({
    thinkingFormat: z.literal("openrouter").optional(),
    supportsStrictMode: z.boolean().optional(),
    sendSessionAffinityHeaders: z.boolean().optional(),
    requiresReasoningContentOnAssistantMessages: z.boolean().optional(),
    supportsMidConvoSystemMessages: z.boolean().optional(),
    cacheControlFormat: z.literal("anthropic").optional()
  }).optional(),
  listedPrice: listedPriceSchema
});
export type LocalModelEntry = z.output<typeof localEntrySchema>;
const entrySchema = localEntrySchema.superRefine((entry, ctx) => {
  if (entry.reasoning && !levels.some(key => key !== "off" && entry.thinkingLevelMap[key] !== null)) {
    ctx.addIssue({ code: "custom", message: "levels-not-stated" });
  }
  if (entry.compat && !Check(CompatSchemasByApi["openai-completions"], entry.compat)) {
    ctx.addIssue({ code: "custom", message: "invalid-compat" });
  }
});
const providerHeader = z.strictObject({
  lastModified: z.number().int().nonnegative().optional(),
  etag: text.optional()
});
const header = z.strictObject({
  schemaVersion: z.literal(1),
  source: z.literal(LOCAL_CATALOG_SOURCE),
  syncedAt: z.iso.datetime(),
  syncedForPiAi: text
});
export const localModelsFileSchema = header.extend({
  providers: z.strictObject({
    openrouter: providerHeader.extend({ models: z.array(entrySchema) }).optional()
  })
});
const rawFileSchema = header.extend({ providers: z.record(z.string(), z.unknown()) });
const rawSectionSchema = providerHeader.extend({ models: z.array(z.unknown()) });
const rateFields = {
  input: z.unknown(), output: z.unknown(), cacheRead: z.unknown(), cacheWrite: z.unknown()
};
const remoteShape = localEntrySchema.omit({ listedPrice: true }).extend({
  type: z.literal("chat").optional(),
  provider: z.literal("openrouter").optional(),
  baseUrl: z.string(),
  cost: z.strictObject({
    ...rateFields,
    tiers: z.array(z.strictObject({ inputTokensAbove: z.unknown(), ...rateFields })).optional()
  }).optional()
});
export type LocalCatalogStatus = {
  state: "absent" | "loaded" | "ignored" | "disabled";
  sha256?: string;
  schemaVersion?: number;
  source?: string;
  syncedAt?: string;
  syncedForPiAi?: string;
  loaded: number;
  shadowed: number;
  rejected: { provider: string; id: string; reason: string }[];
  warnings: string[];
};
type CatalogSource = "local" | "bundled";
type CatalogEntry = { source: CatalogSource; entry: LocalModelEntry; model: Model<Api> };
type Catalog = { status: LocalCatalogStatus; entries: Map<string, CatalogEntry> };
const snapshots = new Map<string, Catalog>();
let bundled: Catalog | undefined;
let disabled = false;

export function disableLocalCatalog(): void {
  disabled = true;
}

function status(state: LocalCatalogStatus["state"]): LocalCatalogStatus {
  return { state, loaded: 0, shadowed: 0, rejected: [], warnings: [] };
}

function fieldError(error: z.ZodError): string {
  const unexpected = error.issues.find(issue => issue.code === "unrecognized_keys");
  if (unexpected) return `unrecognized-field ${[...unexpected.path, unexpected.keys[0]].join(".")}`;
  const issue = error.issues[0];
  if (issue?.code === "custom") return issue.message;
  return issue?.path.length ? `invalid-field ${issue.path.join(".")}` : "invalid-entry";
}

export function supportedLocalApi(provider: string, api: unknown): boolean {
  return SUPPORTED_LOCAL_APIS.some(pair => pair.provider === provider && pair.api === api);
}

export function localBuiltinModels(provider: string): readonly Model<Api>[] {
  return provider === "openrouter" ? getBuiltinModels("openrouter") : [];
}

export function trustedLocalEndpoint(provider: string, api: string, builtin: readonly Model<Api>[]): string | undefined {
  const endpoints = new Set(builtin.filter(model => model.provider === provider && model.api === api).map(model => model.baseUrl));
  const endpoint = endpoints.values().next().value;
  return endpoints.size === 1 && endpoint ? endpoint : undefined;
}

export function shardRowId(row: unknown): string {
  const id = rawField(row, "id");
  return typeof id === "string" && text.safeParse(id).success ? id : "(unknown)";
}

function rawField(row: unknown, key: string): unknown {
  return typeof row === "object" && row !== null ? (row as Record<string, unknown>)[key] : undefined;
}

export function projectShardRow(
  row: unknown,
  provider = "openrouter",
  builtin = localBuiltinModels(provider)
): { entry: LocalModelEntry } | { skip: string } {
  const type = rawField(row, "type");
  if (type !== undefined && type !== "chat") return { skip: "unsupported-model-type" };
  const api = rawField(row, "api");
  if (!supportedLocalApi(provider, api) || (rawField(row, "provider") ?? provider) !== provider) {
    return { skip: "unsupported-provider-api" };
  }
  const endpoint = trustedLocalEndpoint(provider, "openai-completions", builtin);
  if (!endpoint) return { skip: "ambiguous-endpoint" };
  if (rawField(row, "baseUrl") !== endpoint) return { skip: "endpoint-mismatch" };
  const parsed = remoteShape.safeParse(row);
  if (!parsed.success) return { skip: fieldError(parsed.error) };
  const { baseUrl: _url, provider: _provider, type: _type, cost, ...data } = parsed.data;
  const listedPrice: LocalModelEntry["listedPrice"] = { tiered: Boolean(cost?.tiers?.length) };
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const rate = positiveRate.safeParse(cost?.[key]);
    if (rate.success) listedPrice[key] = rate.data;
  }
  const result = entrySchema.safeParse({ ...data, listedPrice });
  return result.success ? { entry: result.data } : { skip: fieldError(result.error) };
}

function resolveEntry(provider: string, row: unknown, builtin: readonly Model<Api>[], source: CatalogSource) {
  const api = rawField(row, "api");
  if (!supportedLocalApi(provider, api)) return { reason: "unsupported-provider-api" } as const;
  const baseUrl = trustedLocalEndpoint(provider, "openai-completions", builtin);
  if (!baseUrl) return { reason: "ambiguous-endpoint" } as const;
  const parsed = entrySchema.safeParse(row);
  if (!parsed.success) return { reason: fieldError(parsed.error) } as const;
  const { listedPrice: _listed, compat, inputLimits, ...fields } = parsed.data;
  const model: Model<Api> = {
    ...fields, type: "chat", provider, baseUrl, cost: { ...emptyRates }, label: source === "local" ? "synced" : "bundled",
    // Strict parsing of the JSON leaves absent optional properties absent.
    ...(compat === undefined ? {} : { compat: compat as NonNullable<Model<"openai-completions">["compat"]> }),
    ...(inputLimits === undefined ? {} : { inputLimits: inputLimits as NonNullable<Model<Api>["inputLimits"]> })
  };
  return { model, entry: parsed.data, source };
}

export function readLocalCatalog(
  paths: Pick<CodegeniePaths, "modelsPath">,
  builtinModels = localBuiltinModels
): Catalog {
  return readCatalog(paths.modelsPath, "local", builtinModels);
}

function readCatalog(file: string | URL, source: CatalogSource, builtinModels = localBuiltinModels): Catalog {
  const name = source === "local" ? "models.json" : "bundled-models.json";
  const catalog: Catalog = { status: status("absent"), entries: new Map() };
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      catalog.status.state = "ignored";
      catalog.status.warnings.push(`${name} could not be read`);
    }
    return catalog;
  }
  catalog.status.sha256 = createHash("sha256").update(bytes).digest("hex");
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch {
    catalog.status.state = "ignored";
    catalog.status.warnings.push(`${name} is not valid JSON`);
    return catalog;
  }
  const parsed = rawFileSchema.safeParse(data);
  if (!parsed.success) {
    catalog.status.state = "ignored";
    catalog.status.warnings.push(`${name} ignored: ${fieldError(parsed.error)}`);
    return catalog;
  }
  const { providers, ...metadata } = parsed.data;
  Object.assign(catalog.status, metadata, { state: "loaded" });
  if (source === "bundled" && metadata.syncedForPiAi !== PI_AI_VERSION) {
    catalog.status.state = "ignored";
    catalog.status.warnings.push(`${name} ignored: synced for pi-ai ${metadata.syncedForPiAi}; installed pi-ai is ${PI_AI_VERSION}`);
    return catalog;
  }
  for (const [provider, value] of Object.entries(providers)) {
    const section = rawSectionSchema.safeParse(value);
    if (!section.success) {
      catalog.status.rejected.push({ provider, id: "(section)", reason: fieldError(section.error) });
      continue;
    }
    const builtin = builtinModels(provider);
    const builtinIds = new Set(builtin.map(model => model.id));
    for (const row of section.data.models) {
      const id = shardRowId(row);
      if (builtinIds.has(id)) {
        catalog.status.shadowed += 1;
        continue;
      }
      const resolved = resolveEntry(provider, row, builtin, source);
      const key = `${provider}/${id}`;
      if ("reason" in resolved) {
        catalog.status.rejected.push({ provider, id, reason: resolved.reason });
      } else if (catalog.entries.has(key)) {
        catalog.status.rejected.push({ provider, id, reason: "duplicate-id" });
      } else {
        catalog.entries.set(key, resolved);
      }
    }
  }
  catalog.status.loaded = catalog.entries.size;
  return catalog;
}

function snapshot(paths: Pick<CodegeniePaths, "modelsPath">): Catalog {
  if (disabled) return { status: status("disabled"), entries: new Map() };
  const cached = snapshots.get(paths.modelsPath);
  if (cached) return cached;
  const catalog = readLocalCatalog(paths);
  snapshots.set(paths.modelsPath, catalog);
  return catalog;
}

export function localCatalogStatus(paths = getCodegeniePaths()): LocalCatalogStatus {
  return snapshot(paths).status;
}

function bundledSnapshot(): Catalog {
  if (bundled === undefined) {
    bundled = readCatalog(new URL("../../bundled-models.json", import.meta.url), "bundled");
    for (const warning of bundled.status.warnings) console.warn(warning);
  }
  return bundled;
}

export function bundledCatalogStatus(): LocalCatalogStatus {
  return bundledSnapshot().status;
}

export function supplementalCatalogModels(provider: string, builtin: readonly Model<Api>[], paths = getCodegeniePaths()): Model<Api>[] {
  const seen = new Set(builtin.map(model => model.id));
  const baseUrl = trustedLocalEndpoint(provider, "openai-completions", builtin);
  const models: Model<Api>[] = [];
  for (const catalog of [snapshot(paths), bundledSnapshot()]) {
    for (const { model } of catalog.entries.values()) {
      if (model.provider !== provider || model.baseUrl !== baseUrl || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
    }
  }
  return models;
}

export function supplementalCatalogEntry(provider: string, id: string, paths = getCodegeniePaths()): CatalogEntry | undefined {
  const key = `${provider}/${id}`;
  return snapshot(paths).entries.get(key) ?? bundledSnapshot().entries.get(key);
}
