import { z } from "zod";
import type { CodegenieConfig, ReasoningLevel } from "../types.js";

export const REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ReasoningLevel[];
export const reasoningLevelSchema = z.enum(REASONING_LEVELS);
export const githubReviewModeSchema = z.enum(["comment", "approve"]);
const stageModelSchema = z.string().regex(/^[^/\s]+\/[^\s]+$/u).refine(value => !/:(?:minimal|low|medium|high|xhigh|max|auto)$/u.test(value),
  "stage model must be provider/model without a reasoning suffix");
const stageSelectionSchema = z.object({ model: stageModelSchema.optional(), reasoning: reasoningLevelSchema.optional() }).strict();
export const stageSelectionsSchema = z.object({ plan: stageSelectionSchema.optional(), review: stageSelectionSchema.optional(),
  verify: stageSelectionSchema.optional(), compose: stageSelectionSchema.optional() }).strict();
export const PLAN_STAGE_IGNORED = "the plan stage no longer calls a model; its settings are ignored";
/** Existing configs may still select a plan model. The selection is accepted and dropped. */
export function withoutPlanStage({ plan, ...stages }: z.infer<typeof stageSelectionsSchema>): CodegenieConfig["llm"]["stages"] {
  return plan !== undefined && Object.keys(stages).length === 0 ? undefined : stages as CodegenieConfig["llm"]["stages"];
}
export const severitySchema = z.enum(["critical", "high", "medium", "low"]);
export const confidenceSchema = z.enum(["high", "medium", "low"]);
export const logLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export const reviewToolSurfaceSchema = z.enum(["current", "six"]);

const positiveIntSchema = z.number().int().positive();
const nonNegativeIntSchema = z.number().int().nonnegative();
const positiveFiniteNumberSchema = z.number().positive().finite();
export const MAX_REVIEW_TIME_MINUTES = Number.MAX_SAFE_INTEGER / 120_000;
export const MAX_REVIEW_TIME_MS = MAX_REVIEW_TIME_MINUTES * 60_000;
export const reviewMaxTimeMinutesSchema = positiveFiniteNumberSchema.max(MAX_REVIEW_TIME_MINUTES);

export const pathRuleSchema = z
  .object({
    pattern: z.string().min(1),
    processingMode: z.enum(["per-hunk", "whole-file", "skip"]).optional(),
    reviewPriority: z.enum(["critical", "high", "normal", "low"]).optional(),
    labels: z.array(z.string().min(1)).optional(),
    reason: z.string().min(1)
  })
  .strict();

export const traceDependentsSchema = z.enum(["off", "leads"]);
export const DEFAULT_TRACE_DEPENDENTS = "leads";

export const rawConfigSchema = z
  .object({
    lenses: z
      .object({
        enabled: z.array(z.string().min(1)).optional(),
        disabled: z.array(z.string().min(1)).optional(),
        extraSkillPaths: z.array(z.string().min(1)).optional()
      })
      .strict()
      .optional(),
    review: z
      .object({
        toolSurface: reviewToolSurfaceSchema.optional(),
        traceDependents: traceDependentsSchema.optional(),
        verify: z.boolean().optional(),
        compositionReasoningStepDown: z.boolean().optional(),
        skipSvgReview: z.boolean().optional(),
        minSeverity: severitySchema.optional(),
        maxFindings: positiveIntSchema.optional(),
        softCommentCap: positiveIntSchema.optional(),
        minConfidence: confidenceSchema.optional(),
        minInlineConfidence: confidenceSchema.optional(),
        concurrency: positiveIntSchema.optional(),
        maxTime: reviewMaxTimeMinutesSchema.optional(),
        perPassTimeoutMs: positiveIntSchema.optional(),
        budgetBoost: positiveFiniteNumberSchema.optional(),
        maxBudgetTokens: positiveIntSchema.optional(),
        maxModelCalls: positiveIntSchema.optional()
      })
      .strict()
      .optional(),
    github: z
      .object({
        summaryWhenNoFindings: z.boolean().optional(),
        reviewMode: githubReviewModeSchema.optional()
      })
      .strict()
      .optional(),
    git: z
      .object({
        baseBranch: z.string().min(1).optional()
      })
      .strict()
      .optional(),
    classification: z
      .object({
        pathRules: z.array(pathRuleSchema).optional()
      })
      .strict()
      .optional(),
    llm: z
      .object({
        provider: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        reasoning: reasoningLevelSchema.optional(),
        stages: stageSelectionsSchema.optional(),
        maxConcurrentCalls: positiveIntSchema.optional()
      })
      .strict()
      .optional(),
    cache: z
      .object({
        enabled: z.boolean().optional(),
        dir: z.string().min(1).optional()
      })
      .strict()
      .optional(),
    telemetry: z
      .object({
        enabled: z.boolean().optional(),
        logLevel: logLevelSchema.optional(),
        debugTrace: z.boolean().optional(),
        runDir: z.string().min(1).optional(),
        retainRuns: nonNegativeIntSchema.optional()
      })
      .strict()
      .optional(),
    eval: z
      .object({
        defaultEvalDir: z.string().min(1).optional(),
        logsDir: z.string().min(1).optional()
      })
      .strict()
      .optional()
  })
  .strict();

export type RawCodegenieConfig = z.infer<typeof rawConfigSchema>;

export const codegenieConfigSchema = z
  .object({
    lenses: z
      .object({
        enabled: z.array(z.string().min(1)),
        disabled: z.array(z.string().min(1)),
        extraSkillPaths: z.array(z.string().min(1)),
        restrictTo: z.array(z.string().min(1)).optional()
      })
      .strict(),
    review: z
      .object({
        toolSurface: reviewToolSurfaceSchema.optional(),
        traceDependents: traceDependentsSchema.optional(),
        verify: z.boolean(),
        compositionReasoningStepDown: z.boolean(),
        skipSvgReview: z.boolean(),
        minSeverity: severitySchema.optional(),
        maxFindings: positiveIntSchema,
        softCommentCap: positiveIntSchema,
        minConfidence: confidenceSchema,
        minInlineConfidence: confidenceSchema,
        concurrency: positiveIntSchema,
        maxTimeMs: positiveFiniteNumberSchema.max(MAX_REVIEW_TIME_MS),
        perPassTimeoutMs: positiveIntSchema,
        budgetBoost: positiveFiniteNumberSchema,
        maxBudgetTokens: positiveIntSchema.optional(),
        maxModelCalls: positiveIntSchema.optional()
      })
      .strict(),
    github: z
      .object({
        summaryWhenNoFindings: z.boolean(),
        reviewMode: githubReviewModeSchema
      })
      .strict(),
    git: z
      .object({
        baseBranch: z.string().min(1).optional()
      })
      .strict(),
    classification: z
      .object({
        pathRules: z.array(pathRuleSchema)
      })
      .strict(),
    llm: z
      .object({
        provider: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        reasoning: reasoningLevelSchema.optional(),
        stages: stageSelectionsSchema.optional(),
        maxConcurrentCalls: positiveIntSchema
      })
      .strict(),
    cache: z
      .object({
        enabled: z.boolean(),
        dir: z.string().min(1)
      })
      .strict(),
    telemetry: z
      .object({
        enabled: z.boolean(),
        logLevel: logLevelSchema,
        debugTrace: z.boolean(),
        runDir: z.string().min(1),
        retainRuns: nonNegativeIntSchema
      })
      .strict(),
    eval: z
      .object({
        defaultEvalDir: z.string().min(1).optional(),
        logsDir: z.string().min(1)
      })
      .strict()
  })
  .strict();

export const defaultConfig: CodegenieConfig = {
  lenses: {
    enabled: [],
    disabled: [],
    extraSkillPaths: []
  },
  review: {
    traceDependents: DEFAULT_TRACE_DEPENDENTS,
    verify: true,
    compositionReasoningStepDown: true,
    skipSvgReview: true,
    maxFindings: 25,
    softCommentCap: 7,
    minConfidence: "medium",
    minInlineConfidence: "medium",
    concurrency: 6,
    maxTimeMs: 45 * 60 * 1000,
    perPassTimeoutMs: 8 * 60 * 1000,
    budgetBoost: 1,
    // Primary coverage budget (plan 90), measured in tokens. Per-packet
    // investigation limits govern normal reviews; the 32M ceiling prevents
    // large PRs from stopping early as partial (27.2M early-stage admission,
    // 4.8M reserved for verification and composition).
    maxBudgetTokens: 32_000_000
  },
  github: {
    summaryWhenNoFindings: false,
    reviewMode: "comment"
  },
  git: {},
  classification: {
    pathRules: []
  },
  llm: {
    maxConcurrentCalls: 6
  },
  cache: {
    enabled: false,
    dir: ".codegenie/cache"
  },
  telemetry: {
    enabled: false,
    logLevel: "warn",
    debugTrace: false,
    runDir: ".codegenie/runs",
    retainRuns: 20
  },
  eval: {
    logsDir: "logs"
  }
};
