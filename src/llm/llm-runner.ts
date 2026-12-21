import type { FieldRepair } from "./field-repair.js";
import type { TSchema } from "typebox";
import type { CodegenieConfig, DeliveredSourceRange, RepositoryTools, ReviewRunStats, ReviewStage, ReviewToolSurface, Stage7Phase, ToolBudget, ToolResultMeta } from "../types.js";
import type { CodegenieErrorCode } from "../util/errors.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import type { Logger } from "../types.js";
import type { ModelCatalogUse } from "../telemetry/telemetry-recorder.js";
import type { LocalModelEntry } from "../provider/local-models.js";

export type LlmRole = "planner" | "packetReview" | "verifier" | "composer";

export type LlmCallUsage = {
  stage: ReviewStage;
  inputTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  billableInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUSD?: number;
  costSource?: "billed" | "estimate";
  /** Display-only catalog estimate; never used for cap accounting. */
  estimatedCostUSD?: number;
  inputCostUSD?: number;
  outputCostUSD?: number;
  cacheReadCostUSD?: number;
  cacheWriteCostUSD?: number;
  providerCalls: 1;
};

export type DiffRecordGroups = {
  rendered: Array<{ firstRecord: number; label: string; baseStart: number; headStart: number }>;
  /** Last line on each revision seen so far within this record's hunk. */
  lineEnds: Array<[number | undefined, number | undefined]>;
  omittedLabels: string[];
  next?: string;
  nextCursor?: string;
  oversizedRow?: string;
  /** An omission unit is a declaration block, which may cover multiple hunks. */
  groupedHunks?: boolean;
};

export type ToolResultRecords = {
  open: string;
  records: string[];
  separator: string;
  close: string;
  /** Optional short locators, indexed by record, for non-consecutive source. */
  labels?: string[];
  /** True for an index or block header that cannot be the last delivered record. */
  keepWithNext?: boolean[];
  diffGroups?: DiffRecordGroups;
  nextPage?: string;
  /** A cursor for each record, used only for the first unread row. */
  cursors?: string[];
  searchExcerptFlags?: boolean[];
  /** Complete source lines encoded by each record, excluding location-only rows. */
  recordRanges?: DeliveredSourceRange[][];
  /** Indices of changed source rows in a bounded, consecutive read. */
  changedSourceRows?: number[];
};

export type ToolExecutionResult = {
  deliveredRanges?: DeliveredSourceRange[];
  definitionPage?: import("../repo/definition-page.js").DefinitionPage;
  /** Six-tool usage results remain canonical until packed for the current caller. */
  usagePage?: { name: string; page: import("../repo/usage-search.js").UsagePage };
  /** Canonical whole records for packing against each caller's result budget. */
  packable?: ToolResultRecords;
  /** Use this result when the preferred complete representation cannot fit. */
  budgetFallback?: ToolExecutionResult;
  /** Canonical bounded matches; packed after cache lookup for each consumer. */
  searchResults?: import("../types.js").SearchResult[];
  definitions?: import("../types.js").DefinitionHit[];
  /** Raw source for complete source evidence; never use after a delivery cut. */
  rawSource?: string;
  /** Actual inclusive lines delivered by read_range, after EOF clipping. */
  sourceLineRange?: [number, number];
  filePaths?: string[];
  outline?: import("../types.js").FileOutline;
  text: string;
  isError?: boolean;
  errorCode?: CodegenieErrorCode;
  meta?: ToolResultMeta;
};

export type ToolResultCacheStatus = "hit" | "miss" | "write" | "disabled";

export type ToolResultCacheHitKind = "stored" | "inflight";

export type ToolResultCacheLookup = {
  result: ToolExecutionResult;
  status: ToolResultCacheStatus;
  backendExecuted: boolean;
  hitKind?: ToolResultCacheHitKind;
  evictedEntries?: number;
};

export interface ToolResultCache {
  execute(input: {
    toolName: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
    run: () => Promise<ToolExecutionResult>;
  }): Promise<ToolResultCacheLookup>;
}

export type LlmToolResultSummary = {
  deliveredRanges?: DeliveredSourceRange[];
  oversizedRanges?: DeliveredSourceRange[];
  repositoryEvidence?: import("../types.js").RepositoryEvidence[];
  requestKey?: string;
  id: string;
  tool: string;
  target: string;
  status: "ok" | "error" | "rejected" | "skipped";
  resultChars: number;
  preview?: string;
  errorCode?: CodegenieErrorCode;
  rejectionReason?: string;
  degraded?: boolean;
  degradationReason?: string;
  truncated?: boolean;
  lookupStatus?: ToolResultMeta["lookupStatus"];
  deliveryStatus?: ToolResultMeta["deliveryStatus"];
  recovery?: ToolResultMeta["recovery"];
};

export type ToolDefinition = {
  name: string;
  description: string;
  parameters: TSchema;
  /** Canonicalize compatible raw arguments before schema validation and cache lookup. */
  normalizeArguments?(args: Record<string, unknown>): Record<string, unknown>;
  /** Include request-local context in the result cache without sending it as a model argument. */
  resultCacheScope?(args: Record<string, unknown>): string | undefined;
  execute(args: unknown, signal: AbortSignal): Promise<ToolExecutionResult>;
};

export type ForcedFinalizeReason = "budget_exhausted" | "tool_budget_exhausted" | "soft_deadline" | "plain_text_or_empty_response";

export type LlmStructuredRequest<T> = {
  /** Delivered tool observations survive failed submissions and cancellation. */
  onToolResults?(results: LlmToolResultSummary[]): void;
  /** Forced finalization reason when the runner stops tool investigation before submit. */
  onFinalize?(reason: ForcedFinalizeReason): void;
  /** Worker cancellation, combined with the overall run signal, including repairs. */
  signal?: AbortSignal;
  /** Type-only link between the request and the expected submit payload. */
  readonly responseType?: T;
  stage: ReviewStage;
  /** Optional placement repair: lowest reasoning, one provider attempt, no follow-up loop. */
  purpose?: "location_clarification";
  /** Stage 10 only: step down one supported reasoning level; repairs keep their own policy. */
  compositionReasoningStepDown?: boolean;
  prompt: string;
  systemPrompt?: string;
  schema: TSchema;
  templateVersion: string;
  tools?: ToolDefinition[];
  toolBudget?: ToolBudget;
  /** Assigned changed lines missing from the opening packet. */
  unreadAssignedRanges?: readonly DeliveredSourceRange[];
  timeoutMs: number;
  telemetryContext?: {
    /** Runner-owned identity shared by a structured submission and its repairs. */
    structuredRequestId?: string;
    workerId?: string;
    packetId?: string;
    candidateId?: string;
    toolSurface?: ReviewToolSurface;
    stage7Phase?: Stage7Phase;
  };
  /** Pure stage-specific normalization of trusted, assembled arguments. Raw input remains auditable. */
  normalizeSubmit?(value: unknown): { value: unknown; removedFields: string[]; addedFields?: string[]; attentionRefsRemoved?: number; reason: string } | undefined;
  validateSubmit?(value: T): LlmSubmitSemanticValidation;
  schemaRepair?: {
    /** Explicit alternatives replace siblings. A singleton explicitly replaces its whole field. */
    replacementGroups?: readonly (readonly string[])[];
    /** Optional constrained patch contract; the runner still validates the full merged submission. */
    createFieldRepair?(schema: TSchema, retained: unknown): FieldRepair | undefined;
    replaceConversation?: boolean;
    failAfterRepair?: boolean;
    recoverInvalidSubmit?(input: LlmSchemaInvalidSubmitRecoveryInput): Record<string, unknown> | LlmInvalidSubmitRecovery | undefined;
    buildPrompt?(input: LlmSchemaRepairInput): string;
  };
  finalization?: {
    noResultInstruction?: string;
  };
};

export type LlmTextRequest = Omit<
  LlmStructuredRequest<never>,
  | "schema"
  | "responseType"
  | "normalizeSubmit"
  | "validateSubmit"
  | "schemaRepair"
  | "finalization"
  | "purpose"
  | "compositionReasoningStepDown"
> & {
  stage: 7;
  finishInstruction: string;
};

export type LlmTextResult = {
  text: string;
  finalizeReason?: ForcedFinalizeReason;
  investigationRounds: number;
};

export interface LlmRunner {
  stageModels?: ReviewRunStats["stageModels"];
  runStructured<T>(request: LlmStructuredRequest<T>): Promise<T>;
  runText(request: LlmTextRequest): Promise<LlmTextResult>;
}

export type LlmSubmitFailureClassification =
  | "schema_invalid"
  | "recovery_content_changed"
  | "review_status_findings_mismatch"
  | "missing_submit"
  | "multiple_submits"
  | "revise_without_revision_payload"
  | "length_stopped"
  | "final_arguments_partial"
  | "final_arguments_invalid"
  | "event_capture_missing"
  | "event_final_mismatch"
  | "xml_parameter_bleed"
  | "extra_finding_properties"
  | "extra_top_level_properties"
  | "missing_required_finding_fields"
  | "invalid_enum_value"
  | "string_too_long"
  | "empty_no_findings_missing_fields"
  | "unsafe_candidate_like_payload"
  | "invalid_tool_arguments"
  | "unknown";

export type LlmSubmitSemanticValidation =
  | { ok: true }
  | { ok: false; classification: LlmSubmitFailureClassification; details?: string };

export type LlmSchemaRepairInput = {
  stage: ReviewStage;
  submitTool: string;
  error: string;
  submitCalls: Array<{ id: string; arguments: Record<string, unknown> }>;
  untrustedSubmitCalls?: Array<{
    id: string;
    name: string;
    state: PiUntrustedArgumentParse["state"];
    errorKind?: "unexpected_end" | "unterminated" | "invalid_syntax" | "non_object_root";
    syntaxDiagnostic?: PiArgumentSyntaxDiagnostic;
  }>;
  extraToolNames: string[];
  classification?: LlmSubmitFailureClassification;
};

export type LlmSchemaInvalidSubmitRecoveryInput = LlmSchemaRepairInput & {
  schemaRepairUsed: boolean;
  // Runner conversation state: whether any earlier submit attempt carried
  // findings (the stage-7 downgrade guard keys on it). Optional because only
  // the packet-review flow consumes it.
  candidateDrafted?: boolean;
  // input.error is truncated for prompts; classification markers can sit past
  // the cap, so recovery hooks that classify get the untruncated message.
  fullError?: string;
};

// Rich recovery result: `kind: "recovery"` discriminates it from a plain
// recovered-arguments record (the legacy return shape planner/composer use).
// The outcome callbacks let a stage own its recovery telemetry while the
// runner keeps revalidation; the repair hints feed the model-repair queue
// when deterministic recovery declines or fails revalidation.
export type LlmInvalidSubmitRecovery = {
  kind: "recovery";
  arguments?: Record<string, unknown>;
  recoveredCallId?: string;
  onRecovered?(recoveredCallId: string): void;
  onRejected?(error: string): void;
  repairClassification?: LlmSubmitFailureClassification;
  replaceConversationOverride?: boolean;
};

export type CreateRunnerHooks = {
  checkpoint(stage: ReviewStage, projectedDelayMs?: number): "ok" | "exhausted";
  reserve?(stage: ReviewStage, estimatedTokens: number, estimatedModelCalls?: number): "ok" | "exhausted";
  releaseReservation?(stage: ReviewStage, estimatedTokens: number, estimatedModelCalls?: number): void;
  onUsage(usage: LlmCallUsage): void;
  onProviderUnavailable?(error: import("../util/errors.js").CodegenieError): void;
};

export type CreateRunnerOptions = {
  llmConfig: CodegenieConfig["llm"];
  codegenieHome?: string;
  telemetry: TelemetryRecorder;
  logger: Logger;
  cache?: ModelCallCache;
  toolResultCache?: ToolResultCache;
  runSignal: AbortSignal;
  adapter?: PiAiAdapter;
  /** Internal transport seam; called only for a non-cached logical provider call. */
  fetchForCall?: (call: {
    callId: string;
    provider: string;
    modelId: string;
    reasoningSelected: string;
    templateVersion: string;
    stage: ReviewStage;
    kind: "initial" | "tool-continuation" | "repair" | "finalize";
    purpose?: string;
    packetId?: string;
    candidateId?: string;
    stage7Phase?: Stage7Phase;
  }) => {
    fetch: typeof globalThis.fetch;
    onUsage?: (observation: import("./transport-admission.js").ProviderUsageObservation) => void | Promise<void>;
  };
  hooks: CreateRunnerHooks;
};

export type PiToolCall = {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Pi's parser includes the raw argument text here when JSON parsing fails. */
  argumentsError?: string;
  /** Present only on stage submit calls finalized by Codegenie's stream boundary. */
  argumentParse?: PiTrustedArgumentParse;
};

export type PiTrustedArgumentParse =
  | { state: "strict" }
  | { state: "repaired"; repairs: ["pi_narrow_string_repair"] };

export type PiUntrustedArgumentParse =
  | { state: "length_stopped" }
  | { state: "partial"; errorKind: "unexpected_end" | "unterminated" }
  | { state: "invalid"; errorKind: "invalid_syntax" | "non_object_root" }
  | { state: "event_capture_missing" }
  | { state: "event_final_mismatch" };

/** Syntax-only evidence from redacted raw text; never a usable submission. */
export type PiArgumentSyntaxDiagnostic = {
  error: string;
  offset?: number;
  excerptStart: number;
  excerpt: string;
  xmlParameter?: { field?: string };
};

export type PiInvalidToolCall = {
  type: "invalidToolCall";
  id: string;
  name: string;
  argumentParse: PiUntrustedArgumentParse;
  syntaxDiagnostic?: PiArgumentSyntaxDiagnostic;
};

export type PiSubmitCall = PiToolCall | PiInvalidToolCall;

export type PiTextContent = {
  type: "text";
  text: string;
};

export type PiAssistantMessage = {
  role: "assistant";
  content: Array<PiToolCall | PiInvalidToolCall | PiTextContent | Record<string, unknown>>;
  provider: string;
  model: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
      totalFromProvider?: boolean;
    };
  };
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number;
};

export type PiModelRef = {
  provider: string;
  id: string;
  raw: unknown;
  localCatalogEntry?: LocalModelEntry;
  catalogUse?: ModelCatalogUse;
};

// Why resolveModel returned undefined. "unresolved" covers every case the
// resolver cannot attribute (no authenticated provider matched, a provider
// with no usable models, or an unexpected lookup error).
export type ModelResolutionFailure = {
  kind: "unknown_model" | "deprecated_model" | "missing_credentials" | "unresolved";
  provider?: string;
  model?: string;
  localCatalogReason?: string;
};

export interface PiAiAdapter<Resolution = PiModelRef | undefined> {
  resolveModel(input: { provider?: string; model?: string }, signal?: AbortSignal): Resolution;
  // Optional: explains a resolveModel miss. Test adapters may omit it; the
  // runner then reports the generic unresolved message.
  explainUnresolvedModel?(input: { provider?: string; model?: string }): ModelResolutionFailure;
  complete(
    model: PiModelRef,
    context: { systemPrompt?: string; messages: unknown[]; tools: Array<{ name: string; description: string; parameters: TSchema }> },
    options: Record<string, unknown> & { submitToolName?: string }
  ): Promise<PiAssistantMessage>;
  validateToolCall(tools: Array<{ name: string; description: string; parameters: TSchema }>, toolCall: PiToolCall): unknown;
}

export type StoredProviderResponse = {
  cacheSchemaVersion: number;
  createdAt: string;
  stage: ReviewStage;
  message: PiAssistantMessage;
  finishReason: string;
  usage: {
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
  };
};

export type ModelCallCacheMissReason = "not_found" | "schema_mismatch" | "invalid_entry" | "unreadable";

export type CacheLookup =
  | { status: "hit"; response: StoredProviderResponse }
  | { status: "miss"; reason: ModelCallCacheMissReason };

export type ModelCallCacheWriteResult =
  | { status: "write" }
  | { status: "miss"; reason: "write_failed" };

export interface ModelCallCache {
  readonly runFingerprint?: string;
  get(key: string, stage?: ReviewStage): Promise<CacheLookup>;
  put(key: string, entry: StoredProviderResponse): Promise<ModelCallCacheWriteResult>;
}

export function roleForStage(stage: ReviewStage): LlmRole {
  switch (stage) {
    case 5:
      return "planner";
    case 7:
      return "packetReview";
    case 9:
      return "verifier";
    case 10:
      return "composer";
    default:
      return "packetReview";
  }
}

export function repositoryToolsToDefinitions(_tools: RepositoryTools): ToolDefinition[] {
  throw new Error("use buildRepositoryToolDefinitions from src/llm/tool-definitions.ts");
}
