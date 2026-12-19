import {
  clampThinkingLevel,
  type AnthropicMessagesCompat, type Api, type Model, type ModelThinkingLevel,
  type OpenAICompletionsCompat, type OpenAIResponsesCompat, type OpenRouterRouting
} from "@earendil-works/pi-ai";

const DEEPSEEK_UPSTREAMS = ["deepseek", "fireworks", "together"];
// OpenRouter treats fp8 as including mxfp8. Unknown keeps hosts that do not
// declare their precision eligible.
const DEEPSEEK_QUANTIZATIONS = ["int8", "fp8", "fp16", "bf16", "fp32", "unknown"];

export const ANTHROPIC_THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
export const ANTHROPIC_PREFIX_MISMATCH_BEHAVIOR = "drop_block" as const;

type RequestLevelEffortCompat = {
  supportsMidConvoEffort: false;
  supportsAdditionalTools?: false;
  supportsToolSearch?: false;
};

const RESPONSES_COMPAT = {
  supportsAdditionalTools: false,
  supportsToolSearch: false,
  supportsMidConvoEffort: false
} as const;

// Use request-level effort because Codex ignores mid-conversation effort updates
// (earendil-works/pi#12464); direct OpenAI did not show this behavior. Tool
// placement is pinned for wire stability, not because additional_tools was shown
// to reduce reasoning. Anthropic Messages use the configured request-level
// effort on both the direct (#443) and OpenRouter (#659) routes.
// Requalify the routes independently on Pi upgrades (#432).
const REQUEST_LEVEL_EFFORT_OVERRIDES = new Map<string, RequestLevelEffortCompat>([
  ["openai/openai-responses", RESPONSES_COMPAT],
  ["openai-codex/openai-codex-responses", RESPONSES_COMPAT],
  ["anthropic/anthropic-messages", { supportsMidConvoEffort: false }],
  ["openrouter/anthropic-messages", { supportsMidConvoEffort: false }]
]);

function requestLevelEffortOverrides(model: Model<Api>): RequestLevelEffortCompat | undefined {
  return REQUEST_LEVEL_EFFORT_OVERRIDES.get(`${model.provider}/${model.api}`);
}

// Apply request compatibility overrides without mutating Pi's catalog.
export function applyModelOverrides(model: Model<Api>): Model<Api> {
  const effortOverrides = requestLevelEffortOverrides(model);
  if (effortOverrides) {
    return { ...model, compat: { ...model.compat, ...effortOverrides } };
  }
  if (model.provider !== "openrouter" || model.api !== "openai-completions") {
    return model;
  }
  const compat = model.compat as OpenAICompletionsCompat | undefined;
  const routing = compat?.openRouterRouting;
  if (isOpenRouterDeepSeek(model)) {
    return {
      ...model,
      compat: {
        ...compat,
        thinkingFormat: "openrouter",
        openRouterRouting: {
          ...routing,
          order: routing?.order ?? [...DEEPSEEK_UPSTREAMS],
          quantizations: routing?.quantizations ?? [...DEEPSEEK_QUANTIZATIONS]
        }
      }
    };
  }
  if (!model.id.startsWith("z-ai/")) return model;
  const upstreams = ["together", "fireworks", "cloudflare"];
  return {
    ...model,
    compat: {
      ...compat,
      openRouterRouting: { ...routing, only: [...upstreams], order: [...upstreams], allow_fallbacks: false }
    }
  };
}

type EffortWireProtocol = {
  wireEffort?: string;
  toolPlacement?: "top_level" | "none";
  configurationUpdate: false;
  prefixMismatchBehavior?: typeof ANTHROPIC_PREFIX_MISMATCH_BEHAVIOR;
};

export function hasDisabledAnthropicBetaHeader(
  modelHeaders: Record<string, unknown> | undefined,
  optionsHeaders?: Record<string, unknown>
): boolean {
  let configured: unknown;
  for (const source of [modelHeaders, optionsHeaders]) {
    if (!source || typeof source !== "object") continue;
    for (const [name, value] of Object.entries(source)) {
      if (name.toLowerCase() === "anthropic-beta") configured = value;
    }
  }
  return configured === null;
}

// Direct Anthropic and OpenRouter Anthropic Messages routes disable Pi's
// mid-conversation effort beta (#660). On these adaptive-thinking routes,
// editing `tools` mid-session invalidates preserved thinking blocks (#661).
export function requiresStableWireTools(model: Model<Api>): boolean {
  return model.api === "anthropic-messages"
    && REQUEST_LEVEL_EFFORT_OVERRIDES.has(`${model.provider}/${model.api}`)
    && model.reasoning === true
    && (model.compat as AnthropicMessagesCompat | undefined)?.forceAdaptiveThinking === true;
}

// Re-apply explicit drop_block binding on adaptive Anthropic routes whenever
// anthropic-beta is not explicitly disabled with null so any remaining prefix
// edit has defined behavior (#661).
export function anthropicThinkingBindingRequired(
  model: Model<Api>,
  optionsHeaders?: Record<string, unknown>
): boolean {
  return requiresStableWireTools(model)
    && !hasDisabledAnthropicBetaHeader(model.headers as Record<string, unknown> | undefined, optionsHeaders);
}

export function effortWireProtocol(raw: unknown, effort: string | undefined, toolCount: number): EffortWireProtocol | undefined {
  const model = raw as Model<Api>;
  const overrides = requestLevelEffortOverrides(model);
  const compat = model.compat as (AnthropicMessagesCompat & OpenAIResponsesCompat) | undefined;
  if (!overrides || !compat || Object.keys(overrides).some(key => compat[key as keyof RequestLevelEffortCompat] !== false)) {
    return undefined;
  }

  if (model.api === "anthropic-messages") {
    // Pi sends output_config.effort only for adaptive thinking here. The
    // forced-submit path omits reasoning for models that can disable thinking.
    if (!effort || !model.reasoning || !compat.forceAdaptiveThinking) return { configurationUpdate: false };
    const mapped = model.thinkingLevelMap?.[effort as ModelThinkingLevel];
    return {
      wireEffort: mapped ?? (effort === "minimal" || effort === "low" ? "low" : effort === "medium" ? "medium" : "high"),
      configurationUpdate: false,
      ...(anthropicThinkingBindingRequired(model) ? { prefixMismatchBehavior: ANTHROPIC_PREFIX_MISMATCH_BEHAVIOR } : {})
    };
  }

  const selected = clampThinkingLevel(model, (effort ?? "off") as ModelThinkingLevel);
  const levels = model.thinkingLevelMap;
  const wireEffort = selected === "off"
    ? model.reasoning && levels?.off !== null ? levels?.off ?? "none" : undefined
    : levels?.[selected] ?? selected;
  return {
    ...(wireEffort === undefined ? {} : { wireEffort }),
    toolPlacement: toolCount > 0 ? "top_level" : "none",
    configurationUpdate: false
  };
}

export function modelProviderRouting(raw: unknown): OpenRouterRouting | undefined {
  const model = raw as Model<Api>;
  if (model.provider !== "openrouter" || model.api !== "openai-completions") return undefined;
  return (model.compat as OpenAICompletionsCompat | undefined)?.openRouterRouting;
}

function isOpenRouterDeepSeek(model: Model<Api>): boolean {
  return model.provider === "openrouter" && model.api === "openai-completions" && model.id.startsWith("deepseek/");
}

// V4.1 Flash rejected a named forced tool_choice in run 78. Use automatic
// choice for this family regardless of the upstream and for Anthropic Messages
// models that cannot disable thinking. Adaptive Anthropic routes keep the wire
// tool list fixed to preserve thinking and refuse non-submit calls during
// finalization; DeepSeek and other routes keep submit-only finalization.
export function requiresAutomaticSubmitToolChoice(model: Model<Api>): boolean {
  return isOpenRouterDeepSeek(model) || anthropicThinkingAlwaysOn(model);
}

// Anthropic forced submit (plan 86 step 3) means a named tool_choice with
// thinking disabled. A model whose Pi catalog entry cannot turn thinking off
// (thinkingLevelMap.off === null) cannot run that protocol, and Opus 5.5,
// Sonnet 5.5 and Fable 5.1/5.2 reject a named or "any" tool_choice outright
// with HTTP 400 (issue #46). Those models submit with automatic selection,
// the same path llm.forceSubmitToolChoice = false runs.
// Known deviation: Fable 5 also has off: null and accepts forced choice; it
// takes the automatic path too. Models without off: null (e.g. Opus 5,
// Haiku 5.5) keep forced submit.
function anthropicThinkingAlwaysOn(model: Model<Api>): boolean {
  if (model.api !== "anthropic-messages" || model.reasoning !== true) return false;
  // Pi's Vercel catalog omits the off restriction for these GPT models.
  // They require reasoning on OpenAI, so keep Pi's normal thinking payload
  // when the gateway translates Anthropic Messages requests (issue #94).
  return model.thinkingLevelMap?.off === null || (model.provider === "vercel-ai-gateway" &&
    /^openai\/(?:gpt-6-astra|gpt-6\.1-sol|gpt-6\.2-(?:astra|sol))(?:-(?:fast|batch))?$/u.test(model.id));
}
