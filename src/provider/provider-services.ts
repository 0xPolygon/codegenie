import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import {
  PI_AI_VERSION,
  type AuthEvent,
  type AuthPrompt,
  type Api,
  type Credential,
  type CredentialStore,
  type Model,
  type Models,
  type OAuthAuth,
  type OAuthCredentials
} from "@earendil-works/pi-ai";
import { loadConfig, type LoadedConfig } from "../config/config-loader.js";
import { ensureCodegenieHome, getCodegeniePaths } from "../config/paths.js";
import { registerSecret } from "../telemetry/redaction.js";
import type { CodegeniePaths, ProviderSettings, ReasoningLevel } from "../types.js";
import { CodegenieError } from "../util/errors.js";
import { filterDeprecatedProviderModels } from "./model-policy.js";
import { localCatalogStatus, supplementalCatalogEntry } from "./local-models.js";
import { syncModels } from "./models-sync.js";
import { getCodegeniePiModels } from "./pi-ai-models.js";
import { loadProviderSettings, saveProviderSettings } from "./provider-settings.js";
import {
  REASONING_USAGE,
  normalizeReasoningLevel,
  modelThinkingLevels,
  parseReasoningLevel,
  splitReasoningSuffix
} from "./reasoning.js";

export { ensureCodegenieHome, getCodegeniePaths, loadProviderSettings, saveProviderSettings };
export type { CodegeniePaths, ProviderSettings };

export type ProviderAuthEntry =
  | { type: "api_key"; apiKey: string; createdAt: string }
  | { type: "oauth"; credentials: OAuthCredentials; createdAt: string };

export type AuthStatus = {
  provider: string;
  configured: boolean;
  source?: "stored" | "environment";
  kind?: "api_key" | "oauth";
};

export interface PiAuthStorage {
  loadAll(): Record<string, ProviderAuthEntry>;
  get(provider: string): ProviderAuthEntry | undefined;
  set(provider: string, entry: ProviderAuthEntry): void;
  delete(provider: string): void;
  clear(): void;
}

export type ProviderModelInfo = {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning: boolean;
  thinkingLevels: string[];
  input: string[];
};

export interface PiModelRegistry {
  listProviders(): string[];
  providerExists(provider: string): boolean;
  listModels(provider?: string): ProviderModelInfo[];
  modelExists(provider: string, modelId: string): boolean;
  authStatus(provider: string): Promise<AuthStatus>;
}

export type ProviderServices = {
  paths: CodegeniePaths;
  authStorage: PiAuthStorage;
  modelRegistry: PiModelRegistry;
  oauthAuth(provider: string): OAuthAuth | undefined;
};

type ProviderConfigLayers = {
  defaults: LoadedConfig;
  effective: LoadedConfig;
};

type InputReader = (message: string) => Promise<string>;
type BrowserOpener = (url: string) => Promise<void> | void;
type PromptInputOptions = {
  allowEmpty?: boolean;
  readInput?: InputReader | undefined;
  signal?: AbortSignal | undefined;
};
type PreferredProviderDefault = {
  modelQuery: string;
  reasoning: ReasoningLevel;
};
type LoginCommandResult = {
  provider: string;
  preferredDefault?: {
    model: ProviderModelInfo;
    reasoning: ReasoningLevel;
  } | undefined;
};

export type RunProviderCommandOptions = {
  yes?: boolean;
  all?: boolean;
  json?: boolean;
  provider?: string;
  apiKeyLogin?: boolean;
  apiKey?: string;
  homeOverride?: string;
  services?: ProviderServices;
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
  readInput?: InputReader;
  openBrowser?: BrowserOpener;
  env?: NodeJS.ProcessEnv;
};

export function createProviderServices(homeOverride?: string): ProviderServices {
  const paths = getCodegeniePaths(homeOverride);
  const authStorage = createFileAuthStorage(paths);
  const models = getCodegeniePiModels(createPiCredentialStore(authStorage), paths);
  return {
    paths,
    authStorage,
    modelRegistry: createPiModelRegistry(authStorage, models),
    oauthAuth: (provider) => models.getProvider(provider)?.auth.oauth
  };
}

export function createFileAuthStorage(paths: CodegeniePaths): PiAuthStorage {
  return {
    loadAll: () => loadAuthFile(paths),
    get: (provider) => loadAuthFile(paths)[provider],
    set: (provider, entry) => {
      ensureCodegenieHome(paths);
      const auth = loadAuthFile(paths);
      auth[provider] = entry;
      writeAuthFile(paths, auth);
      registerAuthEntry(entry);
    },
    delete: (provider) => {
      const auth = loadAuthFile(paths);
      delete auth[provider];
      writeAuthFile(paths, auth);
    },
    clear: () => {
      if (existsSync(paths.authPath)) {
        unlinkSync(paths.authPath);
      }
    }
  };
}

export function createPiCredentialStore(authStorage: PiAuthStorage): CredentialStore {
  const chains = new Map<string, Promise<void>>();
  const enqueue = <T>(provider: string, operation: () => Promise<T>): Promise<T> => {
    const previous = chains.get(provider) ?? Promise.resolve();
    const next = previous.then(operation);
    chains.set(provider, next.then(() => undefined, () => undefined));
    return next;
  };

  return {
    read: async (provider) => providerAuthEntryToCredential(authStorage.get(provider)),
    list: async () => Object.entries(authStorage.loadAll()).map(([providerId, entry]) => ({
      providerId,
      type: entry.type
    })),
    modify: (provider, update) => enqueue(provider, async () => {
      const existing = authStorage.get(provider);
      const current = providerAuthEntryToCredential(existing);
      const updated = await update(current);
      if (updated === undefined) {
        return current;
      }
      authStorage.set(provider, credentialToProviderAuthEntry(updated, existing));
      return updated;
    }),
    delete: (provider) => enqueue(provider, async () => {
      authStorage.delete(provider);
    })
  };
}

function providerAuthEntryToCredential(entry: ProviderAuthEntry | undefined): Credential | undefined {
  if (entry === undefined) {
    return undefined;
  }
  if (entry.type === "api_key") {
    return { type: "api_key", key: entry.apiKey };
  }
  return { ...entry.credentials, type: "oauth" };
}

function credentialToProviderAuthEntry(credential: Credential, existing: ProviderAuthEntry | undefined): ProviderAuthEntry {
  const createdAt = existing?.createdAt ?? new Date().toISOString();
  if (credential.type === "api_key") {
    if (!credential.key) {
      throw new CodegenieError("config_error", "provider returned an API-key credential without a key");
    }
    return { type: "api_key", apiKey: credential.key, createdAt };
  }
  const { type: _type, ...credentials } = credential;
  return { type: "oauth", credentials, createdAt };
}

export function createPiModelRegistry(
  authStorage: PiAuthStorage,
  models: Pick<Models, "getModels" | "getProviders" | "getProvider" | "checkAuth"> = getCodegeniePiModels(createPiCredentialStore(authStorage))
): PiModelRegistry {
  return {
    listProviders: () => models.getProviders().map((provider) => provider.id).sort(),
    providerExists: (provider) => providerKnown(provider, models),
    listModels: (provider) => {
      const providers = provider ? [provider] : models.getProviders().map((entry) => entry.id);
      return providers.flatMap((id) => modelsForProvider(id, models)).sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
    },
    modelExists: (provider, modelId) => modelsForProvider(provider, models).some((model) => model.id === modelId),
    authStatus: async (provider) => {
      const auth = await models.checkAuth(provider);
      return auth ? {
        provider, configured: true,
        source: auth.type === "oauth" || auth.source === "stored credential" ? "stored" : "environment",
        kind: auth.type
      } : { provider, configured: false };
    }
  };
}

export async function runProviderCommand(args: string[], opts: RunProviderCommandOptions = {}): Promise<void> {
  const commandArgs = args[0] === "provider" ? args.slice(1) : args;
  const writeOut = opts.writeOut ?? ((text: string) => output.write(text));
  const [command, ...rawRest] = commandArgs;
  if (command === "sync-models") {
    const paths = opts.services?.paths ?? getCodegeniePaths(opts.homeOverride, opts.env);
    const report = await syncModels({ providers: rawRest, all: opts.all === true, paths });
    let failed = false;
    for (const [provider, result] of Object.entries(report.perProvider)) {
      if (result.status === "failed") {
        writeOut(`${provider}: ${result.error}\n`);
        failed = true;
        continue;
      }
      const added = result.added.length > 0 ? ` (${result.added.join(", ")})` : "";
      const pruned = result.nowBuiltIn.length > 0 ? ` (now built in: ${result.nowBuiltIn.join(", ")})` : "";
      writeOut(`${provider}: +${result.added.length}${added}, ${result.nowBuiltIn.length} now built in${pruned}, ${result.skipped.length} skipped\n`);
    }
    writeOut(`${paths.modelsPath}\n`);
    if (failed) throw new CodegenieError("provider_unavailable", "model catalog sync failed");
    return;
  }

  const services = opts.services ?? createProviderServices(opts.homeOverride);
  const rest = rawRest.map((arg) => arg.startsWith("-") ? arg : resolveProviderAlias(arg));
  switch (command) {
    case "list":
      writeOut(await renderProviderList(services));
      return;
    case "login":
      {
        const result = await commandLogin(rest, services, opts);
        writeOut(`stored credentials for ${result.provider}\n`);
        if (result.preferredDefault !== undefined) {
          const { model, reasoning } = result.preferredDefault;
          writeOut(`default model set to ${model.provider}/${model.id} (${model.name}); reasoning set to ${reasoning}\n`);
        }
      }
      return;
    case "logout":
      {
        const parsed = parseLogoutArgs(rest, opts);
        commandLogout(parsed.args, services, { ...opts, yes: parsed.yes });
        writeOut(parsed.args[0] ? `removed credentials for ${parsed.args[0]}\n` : "removed all stored provider credentials\n");
      }
      return;
    case "auth-status":
      writeOut(await renderAuthStatus(rest.find((arg) => arg !== "--json"), services, opts.json || rest.includes("--json")));
      return;
    case "models": {
      const all = opts.all || rest.includes("--all");
      const query = rest.find((item) => item !== "--all");
      writeOut(await renderModels(query, all, services, opts.env));
      return;
    }
    case "use":
      await commandUse(rawRest[0], services, writeOut, opts.provider);
      return;
    case "config":
      await commandConfig(rest, services, writeOut, opts.env);
      return;
    default:
      throw new CodegenieError("invalid_args", "expected provider command: list, login, logout, auth-status, models, sync-models, use, or config");
  }
}

function parseLogoutArgs(args: string[], opts: RunProviderCommandOptions): { args: string[]; yes: boolean } {
  return {
    args: args.filter((arg) => arg !== "--yes"),
    yes: opts.yes === true || args.includes("--yes")
  };
}

function parseLoginArgs(args: string[], opts: RunProviderCommandOptions): { provider: string; apiKeyLogin: boolean } {
  const provider = args.find((arg) => arg !== "--api-key");
  return {
    provider: requireArg(provider, "provider login <provider>"),
    apiKeyLogin: opts.apiKeyLogin === true || opts.apiKey !== undefined || args.includes("--api-key")
  };
}

async function commandLogin(
  args: string[],
  services: ProviderServices,
  opts: RunProviderCommandOptions
): Promise<LoginCommandResult> {
  const { provider, apiKeyLogin } = parseLoginArgs(args, opts);
  assertProviderExists(provider, services);
  const oauthAuth = services.oauthAuth(provider);
  if (oauthAuth && !apiKeyLogin) {
    let authUrl: string | undefined;
    const loginController = new AbortController();
    const devicePromptControllers: AbortController[] = [];
    try {
      const credentials = await withOAuthFetchConnectionClose(() => oauthAuth.login({
        signal: loginController.signal,
        prompt: (prompt) => handleOAuthPrompt(prompt, authUrl, opts),
        notify: (event) => {
          authUrl = handleOAuthEvent(event, authUrl, opts, devicePromptControllers);
        }
      }, { getDeviceId: () => getOrCreateDeviceId(services.paths) }));
      const { type: _type, ...storedCredentials } = credentials;
      services.authStorage.set(provider, {
        type: "oauth",
        credentials: storedCredentials,
        createdAt: new Date().toISOString()
      });
      return {
        provider,
        preferredDefault: await applyPreferredDefaultAfterLogin(provider, services)
      };
    } finally {
      loginController.abort();
      devicePromptControllers.forEach((controller) => controller.abort());
    }
  }

  const apiKey = opts.apiKey ?? (await promptForInput(`API key for ${provider}: `, { readInput: opts.readInput }));
  registerSecret(apiKey);
  services.authStorage.set(provider, {
    type: "api_key",
    apiKey,
    createdAt: new Date().toISOString()
  });
  return {
    provider,
    preferredDefault: await applyPreferredDefaultAfterLogin(provider, services)
  };
}

async function handleOAuthPrompt(prompt: AuthPrompt, authUrl: string | undefined, opts: RunProviderCommandOptions): Promise<string> {
  if (prompt.type === "manual_code") {
    return promptForBrowserOrManualCode(authUrl, opts, prompt.signal);
  }
  if (prompt.type !== "select") {
    return promptForInput(prompt.message, { readInput: opts.readInput, signal: prompt.signal });
  }

  const writeOut = opts.writeOut ?? ((text: string) => output.write(text));
  writeOut(`${prompt.message}\n`);
  prompt.options.forEach((option, index) => {
    writeOut(`  ${index + 1}. ${option.label}\n`);
  });
  const selected = await promptForInput(`Enter number (1-${prompt.options.length}): `, {
    readInput: opts.readInput,
    signal: prompt.signal
  });
  const index = Number.parseInt(selected, 10) - 1;
  const option = prompt.options[index];
  if (option === undefined) {
    throw new CodegenieError("invalid_args", "selected OAuth option is out of range");
  }
  return option.id;
}

function handleOAuthEvent(
  event: AuthEvent,
  authUrl: string | undefined,
  opts: RunProviderCommandOptions,
  devicePromptControllers: AbortController[]
): string | undefined {
  const writeOut = opts.writeOut ?? ((text: string) => output.write(text));
  switch (event.type) {
    case "auth_url":
      writeOut(`${event.url}\n${browserLoginInstruction()}\n`);
      return event.url;
    case "device_code": {
      writeOut(`${event.verificationUri}\nEnter code: ${event.userCode}\n${deviceCodeLoginInstruction()}\n`);
      const controller = new AbortController();
      devicePromptControllers.push(controller);
      startDeviceCodeBrowserPrompt(event.verificationUri, opts, controller.signal);
      return authUrl;
    }
    case "info":
      writeOut(`${event.message}\n`);
      event.links?.forEach((link) => writeOut(`${link.label ?? "More information"}: ${link.url}\n`));
      return authUrl;
    case "progress":
      (opts.writeErr ?? ((text: string) => process.stderr.write(text)))(`${event.message}\n`);
      return authUrl;
  }
}

function commandLogout(args: string[], services: ProviderServices, opts: RunProviderCommandOptions): void {
  if (!args[0]) {
    if (!opts.yes) {
      throw new CodegenieError("invalid_args", "provider logout without a provider requires --yes confirmation");
    }
    services.authStorage.clear();
    return;
  }
  services.authStorage.delete(args[0]);
}

async function commandUse(
  modelQuery: string | undefined,
  services: ProviderServices,
  writeOut: (text: string) => void,
  flagProvider?: string
): Promise<void> {
  const query = requireArg(modelQuery, "provider use <model>[:reasoning] [--provider <name>]");
  const spec = await parseUseTarget(query, flagProvider, services.modelRegistry);
  const rejection = localCatalogStatus(services.paths).rejected.find(item =>
    item.id === spec.model && (spec.provider === undefined || item.provider === spec.provider));
  if (rejection && spec.provider !== undefined && !services.modelRegistry.modelExists(spec.provider, spec.model)) {
    throw await unknownModelError(query, spec, services);
  }
  const matches = spec.provider === undefined
    ? await findUsableModelMatches(spec.model, services)
    : rankModelMatches(spec.model, services.modelRegistry.listModels(spec.provider));
  const best = matches[0];
  if (!best) {
    if (spec.loggedOutPrefix !== undefined) {
      throw providerLoginRequired(spec.loggedOutPrefix);
    }
    throw await unknownModelError(query, spec, services);
  }
  const settings = loadProviderSettings(services.paths);
  const bestByProvider = new Map<string, RankedModelMatch>();
  for (const candidate of matches) {
    if (!bestByProvider.has(candidate.model.provider)) {
      bestByProvider.set(candidate.model.provider, candidate);
    }
  }
  const providerMatches = [...bestByProvider.values()];
  const tiedProviders = providerMatches.filter(({ rank }) => rank === best.rank);
  const defaultMatch = tiedProviders.find(({ model }) => model.provider === settings.defaultProvider);
  if (tiedProviders.length > 1 && !defaultMatch) {
    throw new CodegenieError(
      "invalid_args",
      `model ${spec.model} matches multiple providers: ${tiedProviders.map(({ model }) => qualifiedModelId(model)).join(", ")}. Choose with --provider <name> or <provider>:<model>.`
    );
  }
  const match = (defaultMatch ?? best).model;
  const requested = spec.reasoning ?? "high";
  const reasoning = requested === "auto" ? "auto" : normalizeReasoningLevel(requested, match.thinkingLevels);
  const next: ProviderSettings = { ...settings, defaultProvider: match.provider, defaultModel: match.id };
  if (reasoning === "auto") {
    delete next.defaultReasoning;
  } else {
    next.defaultReasoning = reasoning;
  }
  saveProviderSettings(next, services.paths);
  writeOut(
    `default model set to ${match.provider}/${match.id} (${match.name}); ` +
    `${reasoning === "auto" ? "reasoning override cleared" : `reasoning set to ${reasoning}${reasoning !== requested ? ` (normalized from ${requested})` : ""}`}\n`
  );

  if (spec.loggedOutPrefix !== undefined) {
    writeOut(
      `provider ${spec.loggedOutPrefix} is not logged in; matched ${qualifiedModelId(match)} instead ` +
      `(run codegenie provider login ${spec.loggedOutPrefix} to use it)\n`
    );
  }
  if (spec.provider !== undefined) {
    const otherModels = matches.filter(({ model, rank }) => rank === best.rank && model.id !== match.id);
    if (otherModels.length > 0) {
      writeOut(`other matches in ${spec.provider}: ${otherModels.map(({ model }) => model.id).join(", ")}\n`);
    }
  } else {
    const alternatives = providerMatches.filter(({ model, rank }) =>
      model.provider !== match.provider && (rank <= 2 || rank === best.rank)
    );
    const alternative = alternatives[0]?.model;
    if (alternative !== undefined) {
      writeOut(
        `also available as ${alternatives.map(({ model }) => qualifiedModelId(model)).join(", ")}; ` +
        `choose with --provider ${alternative.provider} or ${alternative.provider}:${alternative.id}\n`
      );
    }
  }
}

type UseTarget = ReturnType<typeof splitReasoningSuffix> & {
  provider?: string;
  loggedOutPrefix?: string;
};

async function parseUseTarget(
  query: string,
  flagProvider: string | undefined,
  registry: PiModelRegistry
): Promise<UseTarget> {
  const spec = splitReasoningSuffix(query);
  const colon = spec.model.indexOf(":");
  const colonPrefix = colon > 0 ? spec.model.slice(0, colon) : undefined;
  const colonProvider = colonPrefix !== undefined && registry.providerExists(colonPrefix) ? colonPrefix : undefined;
  const flag = flagProvider === undefined ? undefined : resolveProviderAlias(flagProvider);
  if (flag !== undefined && !registry.providerExists(flag)) {
    throw new CodegenieError("invalid_args", `unknown provider ${flagProvider}. Run codegenie provider list, then codegenie provider login <provider>.`);
  }
  if (flag !== undefined && colonProvider !== undefined && flag !== colonProvider) {
    throw new CodegenieError("invalid_args", `conflicting providers ${flag} and ${colonProvider}`);
  }
  const provider = flag ?? colonProvider;
  if (provider !== undefined) {
    if (!(await registry.authStatus(provider)).configured) {
      throw providerLoginRequired(provider);
    }
    return { ...spec, model: colonProvider === undefined ? spec.model : spec.model.slice(colon + 1), provider };
  }

  const slash = spec.model.indexOf("/");
  const prefix = slash > 0 ? spec.model.slice(0, slash) : undefined;
  if (prefix !== undefined && registry.providerExists(prefix)) {
    return (await registry.authStatus(prefix)).configured
      ? { ...spec, model: spec.model.slice(slash + 1), provider: prefix }
      : { ...spec, loggedOutPrefix: prefix };
  }
  return spec;
}

function qualifiedModelId(model: ProviderModelInfo): string {
  return `${model.provider}/${model.id}`;
}

function providerLoginRequired(provider: string): CodegenieError {
  return new CodegenieError("invalid_args", `provider ${provider} is not logged in. Run codegenie provider login ${provider}.`);
}

// `model:mmm` where the model exists but the suffix is not a level reads as a
// level typo, not a missing model: answer with the levels that model takes.
// Ids that really contain a colon (`...-0731:batch`) never reach here because
// the full query matched.
async function unknownModelError(query: string, spec: UseTarget, services: ProviderServices): Promise<CodegenieError> {
  const colon = spec.model.lastIndexOf(":");
  const base = colon > 0 && spec.reasoning === undefined
    ? await findUsableModel(spec.model.slice(0, colon), services, spec.provider)
    : undefined;
  if (base !== undefined) {
    const reasoning = spec.model.slice(colon + 1);
    const levels = base.thinkingLevels.length > 0
      ? `supported levels: ${base.thinkingLevels.join(", ")}`
      : "it does not expose reasoning levels";
    return new CodegenieError(
      "invalid_args",
      `unknown reasoning level ${reasoning} for ${base.provider}/${base.id}; ${levels}`,
      { context: { provider: base.provider, model: base.id, reasoning, supported: [...base.thinkingLevels] } }
    );
  }
  const catalog = localCatalogStatus(services.paths);
  const rejected = catalog.rejected.find(item => item.id === spec.model
    && (spec.provider === undefined || spec.provider === item.provider));
  const detail = rejected
    ? `models.json: ${rejected.id} not loaded: ${rejected.reason}`
    : catalog.warnings[0];
  return new CodegenieError(
    "invalid_args",
    `sorry cannot find model ${query}. please check codegenie provider models for complete list${detail ? `\n${detail}` : ""}`
  );
}

type RankedModelMatch = { model: ProviderModelInfo; rank: number };

function rankModelMatches(query: string, candidates: ProviderModelInfo[]): RankedModelMatch[] {
  const normalizedQuery = normalizeModelSearch(query);
  if (normalizedQuery.length === 0) {
    return [];
  }
  return candidates
    .map((model, index) => ({ model, index, rank: modelMatchRank(normalizedQuery, model.id) }))
    .filter((item): item is RankedModelMatch & { index: number } => item.rank !== undefined)
    .sort((a, b) => a.rank - b.rank || b.index - a.index);
}

async function findUsableModelMatches(query: string, services: ProviderServices, provider?: string): Promise<RankedModelMatch[]> {
  const candidateProviders = provider === undefined ? services.modelRegistry.listProviders() : [provider];
  const candidates = candidateProviders.flatMap((provider) => services.modelRegistry.listModels(provider));
  const ranked = rankModelMatches(query, candidates);
  const providers = [...new Set(ranked.map(({ model }) => model.provider))];
  const statuses = await Promise.all(providers.map((provider) => services.modelRegistry.authStatus(provider)));
  const configured = new Set(statuses.filter((status) => status.configured).map((status) => status.provider));
  return ranked.filter(({ model }) => configured.has(model.provider));
}

async function findUsableModel(query: string, services: ProviderServices, provider?: string): Promise<ProviderModelInfo | undefined> {
  return (await findUsableModelMatches(query, services, provider))[0]?.model;
}

function modelMatchRank(normalizedQuery: string, modelId: string): number | undefined {
  const normalizedModelId = normalizeModelSearch(modelId);
  if (normalizedModelId === normalizedQuery) {
    return 0;
  }
  if (normalizedModelId.startsWith(normalizedQuery)) {
    return 1;
  }
  // A query that is the whole tail of an id (vendor path aside) outranks one
  // buried inside a longer name, e.g. `<vendor>/<query>` over `<vendor>/<query>x`.
  if (normalizedModelId.endsWith(normalizedQuery)) {
    return 2;
  }
  return normalizedModelId.includes(normalizedQuery) ? 3 : undefined;
}

function normalizeModelSearch(value: string): string {
  return value.toLowerCase().replace(/[-.]/gu, "");
}

const PREFERRED_PROVIDER_DEFAULTS: Record<string, PreferredProviderDefault> = {
  "anthropic": { modelQuery: "opus", reasoning: "high" },
  "openai-codex": { modelQuery: "gpt", reasoning: "high" }
};

async function applyPreferredDefaultAfterLogin(
  provider: string,
  services: ProviderServices
): Promise<LoginCommandResult["preferredDefault"]> {
  const preference = PREFERRED_PROVIDER_DEFAULTS[provider];
  if (preference === undefined) {
    return undefined;
  }

  const settings = loadProviderSettings(services.paths);
  if (settings.defaultProvider !== undefined && settings.defaultProvider !== provider) {
    return undefined;
  }
  if (settings.defaultModel !== undefined) {
    return undefined;
  }

  const model = await findUsableModel(preference.modelQuery, services, provider);
  if (model === undefined) {
    return undefined;
  }

  saveProviderSettings(
    {
      ...settings,
      defaultProvider: provider,
      defaultModel: model.id,
      defaultReasoning: preference.reasoning
    },
    services.paths
  );
  return { model, reasoning: preference.reasoning };
}

async function commandConfig(
  args: string[],
  services: ProviderServices,
  writeOut: (text: string) => void,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    const settings = loadProviderSettings(services.paths);
    writeOut(await renderProviderConfig(services, settings, loadResolvedUserConfig(services.paths, env)));
    return;
  }

  const settings = loadProviderSettings(services.paths);
  switch (subcommand) {
    case "set-provider": {
      const provider = requireArg(rest[0], "provider config set-provider <provider>");
      assertProviderExists(provider, services);
      const next = { ...settings, defaultProvider: provider };
      if (next.defaultModel !== undefined && !services.modelRegistry.modelExists(provider, next.defaultModel)) {
        delete next.defaultModel;
      }
      saveProviderSettings(next, services.paths);
      writeOut(`default provider set to ${provider}\n`);
      return;
    }
    case "set-model": {
      const provider = requireArg(rest[0], "provider config set-model <provider> <model>");
      const model = requireArg(rest[1], "provider config set-model <provider> <model>");
      assertProviderExists(provider, services);
      if (!services.modelRegistry.modelExists(provider, model)) {
        throw new CodegenieError("invalid_args", `unknown model ${provider}/${model}`);
      }
      saveProviderSettings({ ...settings, defaultProvider: provider, defaultModel: model, defaultReasoning: "high" }, services.paths);
      writeOut(`default model set to ${provider}/${model}; reasoning set to high\n`);
      return;
    }
    case "set-reasoning": {
      const value = requireArg(rest[0], `provider config set-reasoning ${REASONING_USAGE}`);
      const reasoning = parseReasoningLevel(value, "reasoning");
      if (reasoning === "auto") {
        const next = { ...settings };
        delete next.defaultReasoning;
        saveProviderSettings(next, services.paths);
        writeOut("default reasoning override cleared\n");
        return;
      }
      const current = settings.defaultProvider !== undefined && settings.defaultModel !== undefined
        ? services.modelRegistry.listModels(settings.defaultProvider).find((model) => model.id === settings.defaultModel)
        : undefined;
      const effective = normalizeReasoningLevel(reasoning, current?.thinkingLevels ?? []);
      saveProviderSettings({ ...settings, defaultReasoning: effective }, services.paths);
      writeOut(`default reasoning set to ${effective}${effective !== reasoning ? ` (normalized from ${reasoning})` : ""}\n`);
      return;
    }
    default:
      throw new CodegenieError("invalid_args", `unknown provider config command ${subcommand}`);
  }
}

async function renderProviderList(services: ProviderServices): Promise<string> {
  const rows = await Promise.all(services.modelRegistry.listProviders().map(async (provider) => {
    const status = await services.modelRegistry.authStatus(provider);
    return {
      provider,
      status: renderProviderAuthStatus(status),
      description: providerDescription(provider)
    };
  }));
  const providerWidth = Math.max(22, ...rows.map((row) => row.provider.length));
  const statusWidth = Math.max("not authenticated".length + 2, ...rows.map((row) => row.status.length));
  const byProvider = new Map(rows.map((row) => [row.provider, row]));
  const popularRows = POPULAR_PROVIDER_IDS
    .map((provider) => byProvider.get(provider))
    .filter((row): row is (typeof rows)[number] => row !== undefined);
  const renderRow = (row: (typeof rows)[number]): string =>
    `  ${row.provider.padEnd(providerWidth)}  ${row.status.padEnd(statusWidth)}  ${row.description}`;
  const lines = [];
  if (popularRows.length > 0) {
    lines.push("Popular providers:", ...popularRows.map(renderRow), "");
  }
  lines.push(
    "All available providers:",
    ...rows.map(renderRow),
    "",
    "Run `codegenie provider login <provider>` to authenticate.",
    "Use `codegenie provider login <provider> --api-key` to store an API key instead of OAuth.",
    ""
  );
  return lines.join("\n");
}

const POPULAR_PROVIDER_IDS = [
  "anthropic",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter"
] as const;

function renderProviderAuthStatus(status: AuthStatus): string {
  if (!status.configured) {
    return "✗ not authenticated";
  }
  return status.source === "environment" ? "✓ env configured" : "✓ logged in";
}

function providerDescription(provider: string): string {
  return KNOWN_PROVIDER_DESCRIPTIONS[provider] ?? titleCaseProvider(provider);
}

function titleCaseProvider(provider: string): string {
  return provider
    .split(/[-_]/u)
    .filter(Boolean)
    .map((part) => part.length <= 3 ? part.toUpperCase() : `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

const KNOWN_PROVIDER_DESCRIPTIONS: Record<string, string> = {
  "amazon-bedrock": "Amazon Bedrock",
  "ant-ling": "Ant Ling",
  "anthropic": "Anthropic (Claude Pro/Max OAuth or API key)",
  "antling": "Ant Ling",
  "azure": "Azure OpenAI",
  "cerebras": "Cerebras",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  "deepseek": "DeepSeek",
  "fireworks": "Fireworks",
  "github-copilot": "GitHub Copilot",
  "google": "Google Gemini",
  "google-antigravity": "Antigravity (Gemini, Claude, GPT-OSS)",
  "google-gemini-cli": "Google Cloud Code Assist (Gemini CLI)",
  "google-vertex": "Vertex AI (Gemini via Google Cloud)",
  "groq": "Groq",
  "huggingface": "Hugging Face",
  "kimi-coding": "Kimi For Coding",
  "kimi-for-coding": "Kimi For Coding",
  "mistral": "Mistral",
  "minimax": "MiniMax",
  "minimax-cn": "MiniMax China",
  "mimo": "Xiaomi MiMo",
  "moonshotai": "Moonshot AI",
  "moonshotai-cn": "Moonshot AI China",
  "nvidia": "NVIDIA NIM",
  "nvidia-nim": "NVIDIA NIM",
  "opencode": "OpenCode",
  "opencode-go": "OpenCode Go",
  "opencode-zen": "OpenCode Zen",
  "openai": "OpenAI (API key)",
  "openai-codex": "OpenAI Codex (ChatGPT Plus/Pro OAuth)",
  "openrouter": "OpenRouter",
  "together": "Together AI",
  "together-ai": "Together AI",
  "vercel-ai-gateway": "Vercel AI Gateway",
  "xai": "xAI",
  "xiaomi": "Xiaomi MiMo",
  "xiaomi-token-plan-ams": "Xiaomi MiMo Token Plan (Amsterdam)",
  "xiaomi-token-plan-cn": "Xiaomi MiMo Token Plan (China)",
  "xiaomi-token-plan-sgp": "Xiaomi MiMo Token Plan (Singapore)",
  "zai": "ZAI",
  "zai-coding-cn": "ZAI Coding China"
};

async function renderAuthStatus(provider: string | undefined, services: ProviderServices, json: boolean): Promise<string> {
  const providers = provider ? [provider] : services.modelRegistry.listProviders();
  for (const id of providers) {
    assertProviderExists(id, services);
  }
  const statuses = await Promise.all(providers.map((id) => services.modelRegistry.authStatus(id)));
  if (json) {
    return `${JSON.stringify(provider ? statuses[0] : statuses, null, 2)}\n`;
  }

  const rows = statuses.filter((status) => status.configured).map((status) => {
    // Pi reports AWS profiles and other ambient credentials as api_key too.
    const method = status.kind === "oauth"
      ? "stored OAuth login"
      : status.source === "environment" ? "credentials from environment" : "stored credentials";
    return `${status.provider} (${method})`;
  });
  if (rows.length === 0) {
    return provider ? `No credentials configured for ${provider}.\n` : "No providers are logged in.\n";
  }
  return `${rows.join("\n")}\n`;
}

async function renderModels(query: string | undefined, all: boolean, services: ProviderServices, env?: NodeJS.ProcessEnv): Promise<string> {
  const catalog = localCatalogStatus(services.paths);
  const notices = [...catalog.warnings];
  if (catalog.syncedForPiAi && catalog.syncedForPiAi !== PI_AI_VERSION) {
    notices.push(`models.json synced for pi-ai ${catalog.syncedForPiAi}; run codegenie models sync`);
  }
  const prelude = notices.length ? `${notices.join("\n")}\n` : "";
  const providers = services.modelRegistry.listProviders();
  const current = currentModelSelection(services, env);
  const needle = query?.toLowerCase();
  const matches = services.modelRegistry
    .listModels()
    .filter((model) => !needle || `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(needle));
  const matchedProviders = [...new Set(matches.map((model) => model.provider))];
  const statuses = all ? [] : await Promise.all(matchedProviders.map((provider) => services.modelRegistry.authStatus(provider)));
  const configured = new Set(statuses.filter((status) => status.configured).map((status) => status.provider));
  const rows = all ? matches : matches.filter((model) => configured.has(model.provider));

  if (rows.length === 0) {
    if (query) {
      return `${prelude}No models matched ${query}${all ? "" : " among authenticated providers"}.\n`;
    }
    return [
      `${prelude}No models available for authenticated providers.`,
      "Run `codegenie provider login <provider>` to authenticate, or `codegenie provider models --all` to include unauthenticated providers.",
      ""
    ].join("\n");
  }

  const renderedRows = rows.map((model) => ({
    model,
    name: model.name,
    id: model.id,
    context: formatContextWindow(model.contextWindow),
    thinking: formatThinkingLevels(model),
    current: isCurrentModel(model, current)
  }));
  const nameWidth = Math.max(...renderedRows.map((row) => row.name.length));
  const idWidth = Math.max(...renderedRows.map((row) => row.id.length));
  const contextWidth = Math.max(...renderedRows.map((row) => row.context.length));
  const thinkingWidth = Math.max(...renderedRows.map((row) => row.thinking.length));

  const grouped = new Map<string, typeof renderedRows>();
  for (const provider of providers) {
    const providerRows = renderedRows.filter((row) => row.model.provider === provider);
    if (providerRows.length > 0) {
      grouped.set(provider, providerRows);
    }
  }
  const lines: string[] = [];
  for (const [provider, models] of grouped) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(provider);
    for (const row of models) {
      const catalogEntry = supplementalCatalogEntry(row.model.provider, row.model.id, services.paths);
      const listed = catalogEntry?.entry.listedPrice;
      const rate = (value: number | undefined) => value === undefined ? "unknown" : `$${value}`;
      const price = catalogEntry && listed ? `  [${catalogEntry.source}, listed USD/M: input ${rate(listed.input)}, output ${rate(listed.output)}, cache read ${rate(listed.cacheRead)}, cache write ${rate(listed.cacheWrite)}${listed.tiered ? ", tiered" : ""}]` : "";
      const base = `* ${row.name.padEnd(nameWidth)}  ${row.id.padEnd(idWidth)}  ${row.context.padEnd(contextWidth)}  ${row.thinking.padEnd(thinkingWidth)}${price}`;
      lines.push(row.current ? `${base}  [✓ currently in use]` : base.trimEnd());
    }
  }
  lines.push("");
  return prelude + lines.join("\n");
}

async function renderProviderConfig(
  services: ProviderServices,
  settings: ProviderSettings,
  layers: ProviderConfigLayers
): Promise<string> {
  const effectiveProvider = layers.effective.config.llm.provider;
  const effectiveModel = layers.effective.config.llm.model;
  const effectiveReasoning = layers.effective.config.llm.reasoning ?? "high";
  const effectiveReasoningSource = layers.effective.sources["llm.reasoning"] ?? "built-in";
  const auth = effectiveProvider !== undefined ? await services.modelRegistry.authStatus(effectiveProvider) : undefined;
  const lines = [
    renderProviderConfigSummary(effectiveProvider, effectiveModel, effectiveReasoning),
    "",
    "Provider configuration:",
    "",
    "Paths:",
    `  home       ${services.paths.home}`,
    `  settings   ${services.paths.settingsPath}`,
    `  auth       ${services.paths.authPath}`,
    "",
    "Stored defaults:",
    `  provider   ${settings.defaultProvider ?? "unset"}`,
    `  model      ${settings.defaultModel ?? "unset"}`,
    `  reasoning  ${settings.defaultReasoning ?? "unset"}`,
    "",
    "Effective for reviews:",
    `  provider   ${formatConfigValue(effectiveProvider, layers.effective.sources["llm.provider"])}`,
    `  model      ${formatConfigValue(effectiveModel, layers.effective.sources["llm.model"])}`,
    `  reasoning  ${formatConfigValue(effectiveReasoning, effectiveReasoningSource)}`,
    `  auth       ${auth ? formatProviderAuth(auth) : "not checked; no provider selected"}`,
    "",
    "Commands:",
    "  codegenie provider use <model>[:reasoning] [--provider <name>]",
    "  codegenie provider config set-provider <provider>",
    "  codegenie provider config set-model <provider> <model>",
    `  codegenie provider config set-reasoning ${REASONING_USAGE}`,
    "",
    "Reasoning controls model thinking effort.",
    ""
  ];
  return lines.join("\n");
}

function renderProviderConfigSummary(provider: string | undefined, model: string | undefined, reasoning: ReasoningLevel): string {
  return `⭐ 🧞 You're using ${provider ?? "unset"} ${model ?? "unset"} ${reasoning}`;
}

function formatConfigValue(value: string | undefined, source: string | undefined): string {
  if (value === undefined) {
    return "unset";
  }
  return source === undefined ? value : `${value} (${sourceLabel(source)})`;
}

function sourceLabel(source: string): string {
  switch (source) {
    case "provider-settings":
      return "settings";
    case "user-config":
      return "user config";
    case "repo-config":
      return "repo config";
    case "environment":
      return "environment";
    case "cli":
      return "cli";
    case "defaults":
      return "default";
    case "built-in":
      return "built in";
    default:
      return source;
  }
}

function formatProviderAuth(status: AuthStatus): string {
  if (!status.configured) {
    return `not authenticated (${status.provider})`;
  }
  return status.source === "environment"
    ? `environment credentials (${status.provider})`
    : `logged in (${status.provider})`;
}

function currentModelSelection(
  services: ProviderServices,
  env?: NodeJS.ProcessEnv
): { provider?: string; model?: string } {
  const effective = loadResolvedUserConfig(services.paths, env).effective.config.llm;
  return {
    ...(effective.provider !== undefined ? { provider: effective.provider } : {}),
    ...(effective.model !== undefined ? { model: effective.model } : {})
  };
}

function isCurrentModel(model: ProviderModelInfo, current: { provider?: string; model?: string }): boolean {
  return current.provider === model.provider && current.model === model.id;
}

function formatContextWindow(contextWindow: number | undefined): string {
  return `${contextWindow === undefined ? "unknown" : formatTokenCount(contextWindow)} context`;
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    return `${formatCompactNumber(value / 1_000_000)}M`;
  }
  if (value >= 1_000) {
    return `${formatCompactNumber(value / 1_000)}k`;
  }
  return value.toLocaleString("en-US");
}

function formatCompactNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/u, "");
}

function formatThinkingLevels(model: ProviderModelInfo): string {
  if (model.thinkingLevels.length > 0) {
    return model.thinkingLevels.join(", ");
  }
  return model.reasoning ? "reasoning supported" : "no reasoning";
}

function loadResolvedUserConfig(paths: CodegeniePaths, env?: NodeJS.ProcessEnv): ProviderConfigLayers {
  const base = {
    repoRoot: process.cwd(),
    homeOverride: paths.home,
    loadRepoConfig: false
  } as const;
  return {
    defaults: loadConfig({ ...base, env: {} }),
    effective: loadConfig({
      ...base,
      ...(env !== undefined ? { env } : {})
    })
  };
}

function modelsForProvider(
  provider: string,
  models: Pick<Models, "getModels" | "getProvider"> = getCodegeniePiModels()
): ProviderModelInfo[] {
  if (!providerKnown(provider, models)) {
    return [];
  }
  return filterDeprecatedProviderModels([...models.getModels(provider)]).map((model) => modelInfo(model as Model<Api>));
}

function modelInfo(model: Model<Api>): ProviderModelInfo {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
    reasoning: model.reasoning,
    thinkingLevels: modelThinkingLevels(model),
    input: [...model.input]
  };
}

const PROVIDER_ALIASES: Record<string, string> = {
  "codex": "openai-codex",
  "copilot": "github-copilot",
  "bedrock": "amazon-bedrock",
  "vertex": "google-vertex",
  "gemini": "google",
};

function resolveProviderAlias(provider: string): string {
  return PROVIDER_ALIASES[provider] ?? provider;
}

export function providerKnown(provider: string, models: Pick<Models, "getProvider"> = getCodegeniePiModels()): boolean {
  return models.getProvider(provider) !== undefined;
}

function assertProviderExists(provider: string, services: ProviderServices): void {
  if (!services.modelRegistry.providerExists(provider)) {
    throw new CodegenieError("invalid_args", `unknown provider ${provider}`, {
      context: { available: services.modelRegistry.listProviders() }
    });
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

// Stable installation id for login flows that need one (Sign in with ChatGPT).
// Created lazily on first such login, then reused so the provider sees one host.
function getOrCreateDeviceId(paths: CodegeniePaths): string {
  const deviceIdPath = path.join(paths.home, "device-id");
  if (existsSync(deviceIdPath)) {
    const existing = readFileSync(deviceIdPath, "utf8").trim();
    if (UUID_PATTERN.test(existing)) {
      return existing;
    }
  }
  ensureCodegenieHome(paths);
  const deviceId = randomUUID();
  writeFileSync(deviceIdPath, `${deviceId}\n`, { mode: 0o600 });
  return deviceId;
}

function loadAuthFile(paths: CodegeniePaths): Record<string, ProviderAuthEntry> {
  if (!existsSync(paths.authPath)) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.authPath, "utf8"));
  } catch (cause) {
    throw new CodegenieError("config_error", `failed to parse provider auth file at ${paths.authPath}`, {
      context: { path: paths.authPath },
      cause
    });
  }
  const auth = validateAuthFile(parsed, paths.authPath);
  for (const entry of Object.values(auth)) {
    registerAuthEntry(entry);
  }
  return auth;
}

function validateAuthFile(input: unknown, filePath: string): Record<string, ProviderAuthEntry> {
  if (!isPlainObject(input)) {
    throw invalidAuthFile(filePath, "auth file must contain an object keyed by provider id");
  }
  const output: Record<string, ProviderAuthEntry> = {};
  for (const [provider, value] of Object.entries(input)) {
    if (!isPlainObject(value)) {
      throw invalidAuthFile(filePath, `auth entry for ${provider} must be an object`);
    }
    if (value.type === "api_key") {
      if (typeof value.apiKey !== "string" || value.apiKey.trim() === "" || typeof value.createdAt !== "string") {
        throw invalidAuthFile(filePath, `api key auth entry for ${provider} is malformed`);
      }
      output[provider] = { type: "api_key", apiKey: value.apiKey, createdAt: value.createdAt };
      continue;
    }
    if (value.type === "oauth") {
      if (!isPlainObject(value.credentials) || typeof value.createdAt !== "string") {
        throw invalidAuthFile(filePath, `OAuth auth entry for ${provider} is malformed`);
      }
      const credentials = value.credentials;
      if (
        typeof credentials.access !== "string" ||
        typeof credentials.refresh !== "string" ||
        typeof credentials.expires !== "number"
      ) {
        throw invalidAuthFile(filePath, `OAuth credentials for ${provider} are malformed`);
      }
      output[provider] = {
        type: "oauth",
        credentials: credentials as OAuthCredentials,
        createdAt: value.createdAt
      };
      continue;
    }
    throw invalidAuthFile(filePath, `auth entry for ${provider} must have type api_key or oauth`);
  }
  return output;
}

function invalidAuthFile(filePath: string, reason: string): CodegenieError {
  return new CodegenieError("config_error", `invalid provider auth file at ${filePath}`, {
    context: { path: filePath, reason }
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function writeAuthFile(paths: CodegeniePaths, auth: Record<string, ProviderAuthEntry>): void {
  ensureCodegenieHome(paths);
  const tmpPath = path.join(paths.home, `.auth-${process.pid}-${Date.now()}.tmp`);
  writeFileSync(tmpPath, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, paths.authPath);
}

function registerAuthEntry(entry: ProviderAuthEntry): void {
  if (entry.type === "api_key") {
    registerSecret(entry.apiKey);
    return;
  }
  registerSecret(entry.credentials.access);
  registerSecret(entry.credentials.refresh);
}

async function promptForInput(
  message: string,
  opts: PromptInputOptions = {}
): Promise<string> {
  const rawValue = opts.readInput !== undefined ? await opts.readInput(message) : await defaultPromptInput(message, opts.signal);
  const value = rawValue.trim();
  if (!value && opts.allowEmpty !== true) {
    throw new CodegenieError("invalid_args", "credential value cannot be empty");
  }
  return value;
}

async function defaultPromptInput(message: string, signal?: AbortSignal): Promise<string> {
  const rl = createInterface({ input, output });
  try {
    return signal !== undefined ? await rl.question(message, { signal }) : await rl.question(message);
  } finally {
    rl.close();
  }
}

async function promptForBrowserOrManualCode(authUrl: string | undefined, opts: RunProviderCommandOptions, signal?: AbortSignal): Promise<string> {
  const inputValue = await promptForInput("> ", { allowEmpty: true, readInput: opts.readInput, signal });
  if (inputValue) {
    return inputValue;
  }
  if (!authUrl) {
    throw new CodegenieError("config_error", "OAuth login did not provide an authorization URL");
  }
  try {
    await openBrowserUrl(authUrl, opts);
  } catch (error) {
    const writeErr = opts.writeErr ?? ((text: string) => process.stderr.write(text));
    writeErr(`failed to open browser: ${errorMessage(error)}\n`);
    return promptForInput("Paste the final redirect URL or authorization code: ", { readInput: opts.readInput });
  }
  return waitForManualInputCleanup(signal);
}

async function withOAuthFetchConnectionClose<T>(operation: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const wrappedFetch: typeof fetch = (request, init) =>
    originalFetch(request, fetchInitWithConnectionClose(request, init));
  globalThis.fetch = wrappedFetch;
  try {
    return await operation();
  } finally {
    if (globalThis.fetch === wrappedFetch) {
      globalThis.fetch = originalFetch;
    }
  }
}

function fetchInitWithConnectionClose(request: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): RequestInit {
  const headers = typeof Request !== "undefined" && request instanceof Request
    ? new Headers(request.headers)
    : new Headers();
  new Headers(init?.headers).forEach((value, key) => {
    headers.set(key, value);
  });
  headers.set("connection", "close");
  return { ...init, headers };
}

function waitForManualInputCleanup(signal: AbortSignal | undefined): Promise<string> {
  return new Promise((resolve) => {
    if (signal === undefined) {
      return;
    }
    if (signal.aborted) {
      resolve("");
      return;
    }
    signal.addEventListener("abort", () => resolve(""), { once: true });
  });
}

function browserLoginInstruction(): string {
  return "\n⭐ 🧞 Press enter to open the URL above in your local browser. If the browser is on another machine, copy manually and paste the final redirect URL here.";
}

function deviceCodeLoginInstruction(): string {
  return "\n⭐ 🧞 Press enter to open the URL above in your local browser. If the browser is on another machine, copy the URL and code manually to complete login there.";
}

function startDeviceCodeBrowserPrompt(url: string, opts: RunProviderCommandOptions, signal: AbortSignal): void {
  void promptForInput("> ", { allowEmpty: true, readInput: opts.readInput, signal })
    .then(async (inputValue) => {
      if (!inputValue) {
        await openBrowserUrl(url, opts);
      }
    })
    .catch((error) => {
      if (isAbortError(error)) {
        return;
      }
      const writeErr = opts.writeErr ?? ((text: string) => process.stderr.write(text));
      writeErr(`failed to open browser: ${errorMessage(error)}\n`);
    });
}

async function openBrowserUrl(url: string, opts: RunProviderCommandOptions): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CodegenieError("invalid_args", "OAuth authorization URL must use http or https");
  }
  await (opts.openBrowser ?? openUrlInBrowser)(parsed.href);
}

function openUrlInBrowser(url: string): Promise<void> {
  const { command, args } = browserOpenCommand(process.platform, url);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function browserOpenCommand(platform: NodeJS.Platform, url: string): { command: string; args: string[] } {
  if (platform === "darwin") {
    return { command: "open", args: [url] };
  }
  if (platform === "win32") {
    return { command: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
  }
  return { command: "xdg-open", args: [url] };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function requireArg(value: string | undefined, usage: string): string {
  if (!value) {
    throw new CodegenieError("invalid_args", `usage: codegenie ${usage}`);
  }
  return value;
}
