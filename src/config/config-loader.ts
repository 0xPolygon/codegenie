import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  codegenieConfigSchema,
  defaultConfig,
  PLAN_STAGE_IGNORED,
  rawConfigSchema,
  REASONING_LEVELS,
  reasoningLevelSchema,
  withoutPlanStage,
  type RawCodegenieConfig
} from "./schema.js";
import { getCodegeniePaths } from "./paths.js";
import { getCodegeniePiModels, splitProviderQualifiedModel } from "../provider/pi-ai-models.js";
import { loadProviderSettings } from "../provider/provider-settings.js";
import type {
  ClassificationPathRule,
  CodegenieConfig,
  CodegeniePaths,
  ConfigSource,
  ConfigWarning,
  GitHubReviewMode,
  ReasoningLevel
} from "../types.js";
import { CodegenieError } from "../util/errors.js";
import { safeDiagnosticLine } from "../util/review-health.js";

type RawPathRule = NonNullable<NonNullable<RawCodegenieConfig["classification"]>["pathRules"]>[number];

export type CliConfigOverrides = {
  budgetBoost?: number;
  compositionReasoningStepDown?: boolean;
  skipSvgReview?: boolean;
  maxTimeMs?: number;
  lenses?: string[];
  provider?: string;
  model?: string;
  reasoning?: ReasoningLevel | "auto";
  cacheEnabled?: boolean;
  reviewMode?: GitHubReviewMode;
};

export type LoadConfigOptions = {
  repoRoot: string;
  homeOverride?: string;
  env?: NodeJS.ProcessEnv;
  cli?: CliConfigOverrides;
  actionStageModels?: NonNullable<CodegenieConfig["llm"]["stages"]>;
  loadRepoConfig?: boolean;
};

export type LoadedConfig = {
  config: CodegenieConfig;
  paths: CodegeniePaths;
  warnings: ConfigWarning[];
  sources: Record<string, ConfigSource>;
  repoRemovedEnabledLenses: string[];
};

const DEFAULT_SOURCE_PATHS = [
  "lenses.enabled",
  "lenses.disabled",
  "lenses.restrictTo",
  "lenses.extraSkillPaths",
  "review.verify",
  "review.traceDependents",
  "review.compositionReasoningStepDown",
  "review.skipSvgReview",
  "review.maxFindings",
  "review.softCommentCap",
  "review.minConfidence",
  "review.minInlineConfidence",
  "review.concurrency",
  "review.maxTime",
  "review.perPassTimeoutMs",
  "review.budgetBoost",
  "review.maxBudgetTokens",
  "github.summaryWhenNoFindings",
  "github.reviewMode",
  "classification.pathRules",
  "llm.maxConcurrentCalls",
  "cache.enabled",
  "cache.dir",
  "telemetry.enabled",
  "telemetry.logLevel",
  "telemetry.debugTrace",
  "telemetry.runDir",
  "telemetry.retainRuns",
  "eval.logsDir"
];

const REPO_SAFE_REVIEW_KEYS = new Set(["maxFindings", "softCommentCap", "budgetBoost", "maxTime", "compositionReasoningStepDown", "skipSvgReview"]);
const CREDENTIAL_KEY_PATTERN = /(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|credentials|auth)/i;

export function loadConfig(opts: LoadConfigOptions): LoadedConfig {
  const env = opts.env ?? process.env;
  const repoRoot = path.resolve(opts.repoRoot);
  const paths = getCodegeniePaths(opts.homeOverride, env);
  const warnings: ConfigWarning[] = [];
  const sources = defaultSources();
  const config = structuredClone(defaultConfig) as CodegenieConfig;

  const userConfig = readConfigIfPresent(paths.configTomlPath, "user-config");
  if (userConfig) {
    if (userConfig.github?.reviewMode !== undefined) {
      warnings.push({ source: "user-config", key: "github.reviewMode",
        message: "user config cannot set github.reviewMode; use the repository config or an explicit review mode" });
    }
    if (userConfig.review?.toolSurface !== undefined) {
      warnings.push({ source: "user-config", key: "review.toolSurface",
        message: "review.toolSurface is retired and ignored (Plan 154: single tool surface)" });
    }
    if (userConfig.llm?.stages?.plan !== undefined) {
      warnings.push({ source: "user-config", key: "llm.stages.plan", message: PLAN_STAGE_IGNORED });
    }
    applyRawConfig(config, userConfig, "user-config", sources);
  }

  const providerSettings = loadProviderSettings(paths);
  if (providerSettings.defaultProvider !== undefined) {
    config.llm.provider = providerSettings.defaultProvider;
    sources["llm.provider"] = "provider-settings";
  }
  if (providerSettings.defaultModel !== undefined) {
    config.llm.model = providerSettings.defaultModel;
    sources["llm.model"] = "provider-settings";
  }
  if (providerSettings.defaultReasoning !== undefined) {
    config.llm.reasoning = providerSettings.defaultReasoning;
    sources["llm.reasoning"] = "provider-settings";
  }

  let repoRemovedEnabledLenses: string[] = [];
  if (opts.loadRepoConfig !== false) {
    const repoConfigPath = path.join(repoRoot, "codegenie.toml");
    const repoConfig = readConfigIfPresent(repoConfigPath, "repo-config");
    if (repoConfig) {
      const safeRepoConfig = filterRepoConfig(repoConfig, warnings);
      if (safeRepoConfig.lenses?.enabled !== undefined) {
        const enabled = new Set(safeRepoConfig.lenses.enabled);
        repoRemovedEnabledLenses = config.lenses.enabled.filter((id) => !enabled.has(id));
      }
      applyRawConfig(config, safeRepoConfig, "repo-config", sources);
    }
  }

  applyEnvironment(config, env, sources);
  applyCliOverrides(config, opts.cli ?? {}, sources, paths);
  const cliModelOverride = opts.cli?.provider !== undefined || opts.cli?.model !== undefined;
  const cliReasoningOverride = opts.cli?.reasoning !== undefined && opts.cli.reasoning !== "auto";
  const cliOverridesStage = Object.values(config.llm.stages ?? {}).some(selection =>
    cliModelOverride && selection.model !== undefined || cliReasoningOverride && selection.reasoning !== undefined);
  clearStageOverridesForRun(config, {
    model: Boolean(env.CODEGENIE_PROVIDER || env.CODEGENIE_MODEL || cliModelOverride),
    reasoning: Boolean(env.CODEGENIE_REASONING || cliReasoningOverride)
  }, warnings, cliOverridesStage ? "cli" : "environment");

  if (opts.actionStageModels !== undefined) {
    config.llm.stages = structuredClone(opts.actionStageModels);
    sources["llm.stages"] = "github-action";
  }

  const validated = codegenieConfigSchema.safeParse(config);
  if (!validated.success) {
    throw new CodegenieError("config_error", "resolved configuration is invalid", {
      context: { issues: validated.error.issues }
    });
  }

  return {
    config: validated.data as CodegenieConfig,
    paths,
    warnings,
    sources,
    repoRemovedEnabledLenses
  };
}

export function applyRepoConfigLayer(
  baseConfig: CodegenieConfig,
  repoRoot: string
): { config: CodegenieConfig; warnings: ConfigWarning[] } {
  const config = structuredClone(baseConfig) as CodegenieConfig;
  const warnings: ConfigWarning[] = [];
  const sources = defaultSources();
  const repoConfig = readConfigIfPresent(path.join(path.resolve(repoRoot), "codegenie.toml"), "repo-config");
  if (repoConfig) {
    const safeRepoConfig = filterRepoConfig(repoConfig, warnings);
    applyRawConfig(config, safeRepoConfig, "repo-config", sources);
  }

  const validated = codegenieConfigSchema.safeParse(config);
  if (!validated.success) {
    throw new CodegenieError("config_error", "resolved configuration is invalid after repo config", {
      context: { issues: validated.error.issues }
    });
  }

  return { config: validated.data as CodegenieConfig, warnings };
}

/** Normalize supported legacy options and reject retired settings. */
export function removeRetiredReviewOptions(parsed: unknown): void {
  if (parsed && typeof parsed === "object" && "review" in parsed && parsed.review &&
      typeof parsed.review === "object" && "changeChecks" in parsed.review) {
    if (parsed.review.changeChecks === false) delete parsed.review.changeChecks;
    else if (parsed.review.changeChecks === true) {
      throw new CodegenieError("config_error", "review.changeChecks has been retired");
    }
  }
  if (parsed && typeof parsed === "object" && "review" in parsed && parsed.review &&
      typeof parsed.review === "object" && "stage7Instructions" in parsed.review) {
    if (parsed.review.stage7Instructions === "v1") delete parsed.review.stage7Instructions;
    else if (parsed.review.stage7Instructions === "v2") {
      throw new CodegenieError("config_error", "review.stage7Instructions v2 has been retired");
    }
  }
  if (parsed && typeof parsed === "object" && "review" in parsed &&
      parsed.review && typeof parsed.review === "object" && "adaptiveThinking" in parsed.review) {
    delete parsed.review.adaptiveThinking;
  }
  if (parsed && typeof parsed === "object" && "llm" in parsed &&
      parsed.llm && typeof parsed.llm === "object" && "forceSubmitToolChoice" in parsed.llm) {
    delete parsed.llm.forceSubmitToolChoice;
  }
  if (parsed && typeof parsed === "object" && "review" in parsed &&
      parsed.review && typeof parsed.review === "object" && "traceDependents" in parsed.review) {
    const mode = parsed.review.traceDependents;
    if (mode === "dependencies" || mode === "all") {
      throw new CodegenieError("config_error", `review.traceDependents = "${mode}" has been retired. Use "off" or "leads".`);
    }
  }
}

function readConfigIfPresent(filePath: string, source: ConfigSource): RawCodegenieConfig | undefined {
  if (!existsSync(filePath)) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = parseToml(readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new CodegenieError("config_error", `failed to parse config file at ${filePath}`, {
      context: { path: filePath },
      cause
    });
  }

  if (source === "repo-config") {
    assertNoCredentialKeys(parsed, filePath);
  }

  removeRetiredReviewOptions(parsed);
  const result = rawConfigSchema.safeParse(parsed);
  if (!result.success) {
    const unknownKeys = result.error.issues.flatMap(issue => issue.code === "unrecognized_keys"
      ? issue.keys.map(key => [...issue.path.map(String), key].join(".")) : []);
    const diagnostic = unknownKeys.length > 0 ? ` (unknown keys: ${safeDiagnosticLine(unknownKeys.join(", "))})` : "";
    throw new CodegenieError("config_error", `invalid config file at ${filePath}${diagnostic}`, {
      context: { path: filePath, issues: result.error.issues }
    });
  }
  return result.data;
}

function applyRawConfig(
  config: CodegenieConfig,
  raw: RawCodegenieConfig,
  source: ConfigSource,
  sources: Record<string, ConfigSource>
): void {
  if (raw.lenses?.enabled !== undefined) {
    config.lenses.enabled = [...raw.lenses.enabled];
    sources["lenses.enabled"] = source;
  }
  if (raw.lenses?.disabled !== undefined) {
    config.lenses.disabled = [...raw.lenses.disabled];
    sources["lenses.disabled"] = source;
  }
  if (raw.lenses?.extraSkillPaths !== undefined) {
    config.lenses.extraSkillPaths = [...raw.lenses.extraSkillPaths];
    sources["lenses.extraSkillPaths"] = source;
  }

  if (raw.review?.verify !== undefined) {
    config.review.verify = raw.review.verify;
    sources["review.verify"] = source;
  }
  if (raw.review?.minSeverity !== undefined) {
    config.review.minSeverity = raw.review.minSeverity;
    sources["review.minSeverity"] = source;
  }
  if (raw.review?.maxFindings !== undefined) {
    config.review.maxFindings = raw.review.maxFindings;
    sources["review.maxFindings"] = source;
  }
  if (raw.review?.softCommentCap !== undefined) {
    config.review.softCommentCap = raw.review.softCommentCap;
    sources["review.softCommentCap"] = source;
  }
  if (raw.review?.minConfidence !== undefined) {
    config.review.minConfidence = raw.review.minConfidence;
    sources["review.minConfidence"] = source;
  }
  if (raw.review?.minInlineConfidence !== undefined) {
    config.review.minInlineConfidence = raw.review.minInlineConfidence;
    sources["review.minInlineConfidence"] = source;
  }
  if (raw.review?.concurrency !== undefined) {
    config.review.concurrency = raw.review.concurrency;
    sources["review.concurrency"] = source;
  }
  if (raw.review?.maxTime !== undefined) {
    config.review.maxTimeMs = raw.review.maxTime * 60_000;
    sources["review.maxTime"] = source;
  }
  if (raw.review?.perPassTimeoutMs !== undefined) {
    config.review.perPassTimeoutMs = raw.review.perPassTimeoutMs;
    sources["review.perPassTimeoutMs"] = source;
  }
  if (raw.review?.compositionReasoningStepDown !== undefined) {
    config.review.compositionReasoningStepDown = raw.review.compositionReasoningStepDown;
    sources["review.compositionReasoningStepDown"] = source;
  }
  if (raw.review?.skipSvgReview !== undefined) {
    config.review.skipSvgReview = raw.review.skipSvgReview;
    sources["review.skipSvgReview"] = source;
  }
  if (raw.review?.budgetBoost !== undefined) {
    config.review.budgetBoost = raw.review.budgetBoost;
    sources["review.budgetBoost"] = source;
  }
  if (raw.review?.maxBudgetTokens !== undefined) {
    config.review.maxBudgetTokens = raw.review.maxBudgetTokens;
    sources["review.maxBudgetTokens"] = source;
  }
  if (raw.review?.maxModelCalls !== undefined) {
    config.review.maxModelCalls = raw.review.maxModelCalls;
    sources["review.maxModelCalls"] = source;
  }
  if (raw.review?.traceDependents !== undefined) {
    config.review.traceDependents = raw.review.traceDependents;
    sources["review.traceDependents"] = source;
  }
  if (raw.github?.summaryWhenNoFindings !== undefined) {
    config.github.summaryWhenNoFindings = raw.github.summaryWhenNoFindings;
    sources["github.summaryWhenNoFindings"] = source;
  }
  if (source === "repo-config" && raw.github?.reviewMode !== undefined) {
    config.github.reviewMode = raw.github.reviewMode;
    sources["github.reviewMode"] = source;
  }

  if (raw.git?.baseBranch !== undefined) {
    config.git.baseBranch = raw.git.baseBranch;
    sources["git.baseBranch"] = source;
  }

  if (raw.classification?.pathRules !== undefined) {
    config.classification.pathRules = raw.classification.pathRules.map(normalizePathRule);
    sources["classification.pathRules"] = source;
  }

  if (raw.llm?.provider !== undefined) {
    config.llm.provider = raw.llm.provider;
    sources["llm.provider"] = source;
  }
  if (raw.llm?.model !== undefined) {
    config.llm.model = raw.llm.model;
    sources["llm.model"] = source;
  }
  if (raw.llm?.reasoning !== undefined) {
    config.llm.reasoning = raw.llm.reasoning;
    sources["llm.reasoning"] = source;
  }
  const stages = raw.llm?.stages && withoutPlanStage(raw.llm.stages);
  if (stages !== undefined) {
    config.llm.stages = structuredClone(stages);
    sources["llm.stages"] = source;
  }
  if (raw.llm?.maxConcurrentCalls !== undefined) {
    config.llm.maxConcurrentCalls = raw.llm.maxConcurrentCalls;
    sources["llm.maxConcurrentCalls"] = source;
  }

  if (raw.cache?.enabled !== undefined) {
    config.cache.enabled = raw.cache.enabled;
    sources["cache.enabled"] = source;
  }
  if (raw.cache?.dir !== undefined) {
    config.cache.dir = raw.cache.dir;
    sources["cache.dir"] = source;
  }

  if (raw.telemetry?.enabled !== undefined) {
    config.telemetry.enabled = raw.telemetry.enabled;
    sources["telemetry.enabled"] = source;
  }
  if (raw.telemetry?.logLevel !== undefined) {
    config.telemetry.logLevel = raw.telemetry.logLevel;
    sources["telemetry.logLevel"] = source;
  }
  if (raw.telemetry?.debugTrace !== undefined) {
    config.telemetry.debugTrace = raw.telemetry.debugTrace;
    sources["telemetry.debugTrace"] = source;
  }
  if (raw.telemetry?.runDir !== undefined) {
    config.telemetry.runDir = raw.telemetry.runDir;
    sources["telemetry.runDir"] = source;
  }
  if (raw.telemetry?.retainRuns !== undefined) {
    config.telemetry.retainRuns = raw.telemetry.retainRuns;
    sources["telemetry.retainRuns"] = source;
  }

  if (raw.eval?.defaultEvalDir !== undefined) {
    config.eval.defaultEvalDir = raw.eval.defaultEvalDir;
    sources["eval.defaultEvalDir"] = source;
  }
  if (raw.eval?.logsDir !== undefined) {
    config.eval.logsDir = raw.eval.logsDir;
    sources["eval.logsDir"] = source;
  }
}

function filterRepoConfig(raw: RawCodegenieConfig, warnings: ConfigWarning[]): RawCodegenieConfig {
  const safe: RawCodegenieConfig = {};

  if (raw.review) {
    for (const key of Object.keys(raw.review)) {
      if (key === "toolSurface") {
        warnings.push({ source: "repo-config", key: "review.toolSurface",
          message: "review.toolSurface is retired and ignored (Plan 154: single tool surface)" });
      } else if (!REPO_SAFE_REVIEW_KEYS.has(key)) {
        warnIgnoredRepoKey(warnings, `review.${key}`);
      }
    }
    safe.review = {};
    if (raw.review.maxFindings !== undefined) {
      safe.review.maxFindings = raw.review.maxFindings;
    }
    if (raw.review.softCommentCap !== undefined) {
      safe.review.softCommentCap = raw.review.softCommentCap;
    }
    if (raw.review.compositionReasoningStepDown !== undefined) {
      safe.review.compositionReasoningStepDown = raw.review.compositionReasoningStepDown;
    }
    if (raw.review.skipSvgReview !== undefined) {
      safe.review.skipSvgReview = raw.review.skipSvgReview;
    }
    if (raw.review.budgetBoost !== undefined) {
      safe.review.budgetBoost = raw.review.budgetBoost;
    }
    if (raw.review.maxTime !== undefined) {
      safe.review.maxTime = raw.review.maxTime;
    }
  }

  if (raw.git?.baseBranch !== undefined) {
    safe.git = { baseBranch: raw.git.baseBranch };
  }

  if (raw.lenses) {
    safe.lenses = {};
    if (raw.lenses.enabled !== undefined) {
      safe.lenses.enabled = [...raw.lenses.enabled];
    }
    if (raw.lenses.disabled !== undefined) {
      safe.lenses.disabled = [...raw.lenses.disabled];
    }
    if (raw.lenses.extraSkillPaths !== undefined) {
      warnIgnoredRepoKey(warnings, "lenses.extraSkillPaths");
    }
  }

  if (raw.classification?.pathRules !== undefined) {
    safe.classification = { pathRules: raw.classification.pathRules };
  }

  if (raw.github) {
    if (raw.github.reviewMode !== undefined) {
      safe.github = { reviewMode: raw.github.reviewMode };
    }
    for (const key of Object.keys(raw.github)) {
      if (key !== "reviewMode") {
        warnIgnoredRepoKey(warnings, `github.${key}`);
      }
    }
  }
  warnTopLevelRepoSection(warnings, raw.llm, "llm");
  warnTopLevelRepoSection(warnings, raw.cache, "cache");
  if (raw.telemetry) {
    safe.telemetry = {};
    if (raw.telemetry.enabled !== undefined) {
      safe.telemetry.enabled = raw.telemetry.enabled;
    }
    for (const key of Object.keys(raw.telemetry)) {
      if (key !== "enabled") {
        warnIgnoredRepoKey(warnings, `telemetry.${key}`);
      }
    }
  }
  warnTopLevelRepoSection(warnings, raw.eval, "eval");

  return safe;
}

function warnTopLevelRepoSection(
  warnings: ConfigWarning[],
  section: Record<string, unknown> | undefined,
  name: string
): void {
  if (!section) {
    return;
  }
  for (const key of Object.keys(section)) {
    warnIgnoredRepoKey(warnings, `${name}.${key}`);
  }
}

function warnIgnoredRepoKey(warnings: ConfigWarning[], key: string): void {
  warnings.push({
    source: "repo-config",
    key,
    message: `repo codegenie.toml cannot set user-scoped key ${key}; value ignored`
  });
}

export function clearStageOverridesForRun(config: CodegenieConfig, fields: { model: boolean; reasoning: boolean },
  warnings: ConfigWarning[], source: ConfigSource): void {
  if (!config.llm.stages) return;
  const ignored = new Set<string>();
  for (const [name, selection] of Object.entries(config.llm.stages)) {
    if (fields.model && selection.model !== undefined) { delete selection.model; ignored.add("model"); }
    if (fields.reasoning && selection.reasoning !== undefined) { delete selection.reasoning; ignored.add("reasoning"); }
    if (Object.keys(selection).length === 0) delete config.llm.stages[name as keyof typeof config.llm.stages];
  }
  if (Object.keys(config.llm.stages).length === 0) delete config.llm.stages;
  if (ignored.size) warnings.push({ source, key: "llm.stages", message: `Per-run ${[...ignored].join(" and ")} overrides ignore matching stage settings.` });
}

function applyEnvironment(
  config: CodegenieConfig,
  env: NodeJS.ProcessEnv,
  sources: Record<string, ConfigSource>
): void {
  if (env.CODEGENIE_PROVIDER) {
    config.llm.provider = env.CODEGENIE_PROVIDER;
    sources["llm.provider"] = "environment";
  }
  if (env.CODEGENIE_MODEL) {
    config.llm.model = env.CODEGENIE_MODEL;
    sources["llm.model"] = "environment";
  }
  if (env.CODEGENIE_REASONING) {
    const parsed = reasoningLevelSchema.safeParse(env.CODEGENIE_REASONING);
    if (!parsed.success) {
      throw new CodegenieError("config_error", "invalid CODEGENIE_REASONING value", {
        context: {
          key: "CODEGENIE_REASONING",
          value: env.CODEGENIE_REASONING,
          allowed: [...REASONING_LEVELS]
        }
      });
    }
    config.llm.reasoning = parsed.data;
    sources["llm.reasoning"] = "environment";
  }
}

function applyCliOverrides(
  config: CodegenieConfig,
  cli: CliConfigOverrides,
  sources: Record<string, ConfigSource>,
  paths: ReturnType<typeof getCodegeniePaths>
): void {
  if (cli.compositionReasoningStepDown !== undefined) {
    config.review.compositionReasoningStepDown = cli.compositionReasoningStepDown;
    sources["review.compositionReasoningStepDown"] = "cli";
  }
  if (cli.skipSvgReview !== undefined) {
    config.review.skipSvgReview = cli.skipSvgReview;
    sources["review.skipSvgReview"] = "cli";
  }
  if (cli.budgetBoost !== undefined) {
    config.review.budgetBoost = cli.budgetBoost;
    sources["review.budgetBoost"] = "cli";
  }
  if (cli.maxTimeMs !== undefined) {
    config.review.maxTimeMs = cli.maxTimeMs;
    sources["review.maxTime"] = "cli";
  }
  if (cli.lenses !== undefined) {
    config.lenses.restrictTo = [...cli.lenses];
    sources["lenses.restrictTo"] = "cli";
  }
  let provider = cli.provider;
  let model = cli.model;
  if (provider === undefined && model !== undefined) {
    const models = getCodegeniePiModels(undefined, paths);
    const qualified = splitProviderQualifiedModel(model, models);
    const currentProvider = config.llm.provider;
    // Preserve exact provider-native IDs such as OpenRouter's openai/gpt-6-luna.
    if (qualified !== undefined && (currentProvider === undefined
      || models.getModel(currentProvider, model) === undefined)) {
      ({ provider, model } = qualified);
    }
  }
  if (provider !== undefined) {
    config.llm.provider = provider;
    sources["llm.provider"] = "cli";
  }
  if (model !== undefined) {
    config.llm.model = model;
    sources["llm.model"] = "cli";
  }
  if (cli.reasoning !== undefined && cli.reasoning !== "auto") {
    config.llm.reasoning = cli.reasoning;
    sources["llm.reasoning"] = "cli";
  }
  if (cli.cacheEnabled !== undefined) {
    config.cache.enabled = cli.cacheEnabled;
    sources["cache.enabled"] = "cli";
  }
  if (cli.reviewMode !== undefined) {
    config.github.reviewMode = cli.reviewMode;
    sources["github.reviewMode"] = "cli";
  }
}

function normalizePathRule(rule: RawPathRule): ClassificationPathRule {
  const normalized: ClassificationPathRule = {
    pattern: rule.pattern,
    reason: rule.reason
  };
  if (rule.processingMode !== undefined) {
    normalized.processingMode = rule.processingMode;
  }
  if (rule.reviewPriority !== undefined) {
    normalized.reviewPriority = rule.reviewPriority;
  }
  if (rule.labels !== undefined) {
    normalized.labels = [...rule.labels];
  }
  return normalized;
}

function assertNoCredentialKeys(input: unknown, filePath: string, trail: string[] = []): void {
  if (!input || typeof input !== "object") {
    return;
  }

  if (Array.isArray(input)) {
    input.forEach((item, index) => assertNoCredentialKeys(item, filePath, [...trail, String(index)]));
    return;
  }

  for (const [key, value] of Object.entries(input)) {
    const nextTrail = [...trail, key];
    if (CREDENTIAL_KEY_PATTERN.test(key)) {
      throw new CodegenieError("config_error", "repo codegenie.toml cannot contain credential-bearing fields", {
        context: { path: filePath, key: nextTrail.join(".") }
      });
    }
    assertNoCredentialKeys(value, filePath, nextTrail);
  }
}

function defaultSources(): Record<string, ConfigSource> {
  const sources: Record<string, ConfigSource> = {};
  for (const key of DEFAULT_SOURCE_PATHS) {
    sources[key] = "defaults";
  }
  return sources;
}
