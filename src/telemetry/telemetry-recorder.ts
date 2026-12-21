import type { LocalModelEntry } from "../provider/local-models.js";
import type { StreamProgress } from "../llm/stream-progress.js";
import type { ToolArgumentStreamLimit } from "../llm/tool-argument-stream-limit.js";
import type { ContextPressureSummary, ReviewStage, ReviewToolSurface, Stage7Phase, TelemetryEvent, ToolCallRecord } from "../types.js";
import type { CodegenieErrorCode } from "../util/errors.js";

export type LlmRole = "planner" | "packetReview" | "verifier" | "composer";

export type LlmFinalArgumentState =
  | "strict"
  | "repaired"
  | "partial"
  | "invalid"
  | "length_stopped"
  | "event_capture_missing"
  | "event_final_mismatch";

export type LlmCallRecord = {
  callId: string;
  runId: string;
  stage: ReviewStage | 0;
  role: LlmRole;
  model: string;
  provider: string;
  upstreamProvider?: string;
  workerId?: string;
  packetId?: string;
  candidateId?: string;
  toolSurface?: ReviewToolSurface;
  stage7Phase?: Stage7Phase;
  structuredRequestId?: string;
  kind: "initial" | "tool-continuation" | "repair" | "finalize";
  finalizeMode?: "compact" | "full" | undefined;
  finalizeTarget?: "no_findings" | "candidate_or_unknown" | undefined;
  // Effective provider protocol for this call (plan 86): requested vs
  // effective tool choice and the requested/selected reasoning level.
  toolChoiceRequested?: string;
  toolChoiceEffective?: string;
  toolChoiceDowngraded?: boolean;
  reasoningApplicable?: boolean;
  reasoningConfigured?: string;
  reasoningSelected?: string;
  reasoningPolicy?: "configured" | "one_level_lower" | "lowest_supported";
  reasoningRequested?: string;
  wireEffort?: string;
  toolPlacement?: "top_level" | "none";
  configurationUpdate?: false;
  prefixMismatchBehavior?: "drop_block";
  // Headers can arrive before any model output; streamProgress measures Pi events.
  streamProgress?: StreamProgress;
  toolArgumentStreamLimit?: ToolArgumentStreamLimit;
  ttfbMs?: number;
  providerHttpStatus?: number;
  providerRequestId?: string;
  rateLimit?: Record<string, string>;
  attempt: number;
  promptChars: number;
  promptHash: string;
  outputChars: number;
  outputHash: string;
  inputTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  billableInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUSD?: number;
  inputCostUSD?: number;
  outputCostUSD?: number;
  cacheReadCostUSD?: number;
  cacheWriteCostUSD?: number;
  durationMs: number;
  cacheStatus: "hit" | "miss" | "disabled" | "write";
  schemaValid?: boolean;
  submitTool?: string;
  finalArgumentState?: LlmFinalArgumentState;
  finalArgumentErrorKind?: "unexpected_end" | "unterminated" | "invalid_syntax" | "non_object_root";
  finalArgumentRepairKind?: "pi_narrow_string_repair";
  finalArgumentCorrelationId?: string;
  stopReason: "submit" | "tool_calls" | "text" | "error";
  status: "ok" | "schema_invalid" | "transient_error" | "auth_error" | "timeout" | "aborted";
  errorCode?: CodegenieErrorCode;
  errorMessage?: string;
  retryable?: boolean;
  retryReason?: string;
  maxAttempts?: number;
  retryExhausted?: boolean;
};

export type ModelCatalogUse = {
  overrides: Record<string, unknown>;
} & (
  { source: "builtin" } |
  { source: "local"; local: LocalModelEntry; endpoint: string } |
  { source: "bundled"; bundled: LocalModelEntry; endpoint: string }
);

export interface TelemetryRecorder {
  readonly runId: string;
  readonly runDir: string | undefined;
  event(e: Omit<TelemetryEvent, "runId" | "eventId" | "timestamp">): void;
  recordModelCall(record: Omit<LlmCallRecord, "runId">): void;
  recordModelCatalogUse?(provider: string, model: string, entry: ModelCatalogUse): void;
  recordToolCall(record: Omit<ToolCallRecord, "runId" | "toolCallId" | "timestamp">): string;
  snapshotModelsUsed?(): Array<{ provider: string; id: string; stage: number; reasoningApplicable?: boolean; reasoningConfigured?: string }>;
  snapshotStageTimings?(): Array<{ stage: number; runtimeMs: number }>;
  snapshotContextPressure?(): Pick<
    ContextPressureSummary,
    | "toolBudgetRejections"
    | "toolBudgetRejectionsByStage"
    | "toolBudgetExtensions"
    | "degradedToolResults"
    | "degradedToolResultsByStage"
    | "rejectionReasons"
  >;
  writeArtifact(relPath: string, data: unknown): Promise<void>;
  writeDebug(kind: "llm-calls" | "tool-calls", id: string, record: unknown): Promise<void>;
  flush(): Promise<void>;
}
