import type { ReviewContext } from "./cli/review-context.js";

export type { ReviewContext };

// Stage 8 (targeted system review) was deleted in #114; ids stay stable.
export type ReviewStage = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 9 | 10 | 11;
export type ReviewToolSurface = "current" | "six";
export type TraceDependentsMode = "off" | "leads";

export type ReasoningLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export type Confidence = "high" | "medium" | "low";
export type ProcessingMode = "per-hunk" | "whole-file" | "skip";
export type ReviewPriority = "critical" | "high" | "normal" | "low";
export type OutputFormat = "markdown" | "json";
export type LogLevel = "debug" | "info" | "warn" | "error";

export type ConfigSource =
  | "defaults"
  | "user-config"
  | "provider-settings"
  | "repo-config"
  | "environment"
  | "eval-case"
  | "github-action"
  | "cli";

export type ClassificationPathRule = {
  pattern: string;
  processingMode?: ProcessingMode;
  reviewPriority?: ReviewPriority;
  labels?: string[];
  reason: string;
};

export type CodegenieConfig = {
  lenses: {
    enabled: string[];
    disabled: string[];
    extraSkillPaths: string[];
    restrictTo?: string[];
  };
  review: {
    toolSurface?: ReviewToolSurface;
    traceDependents?: TraceDependentsMode;
    verify: boolean;
    compositionReasoningStepDown: boolean;
    skipSvgReview: boolean;
    minSeverity?: Severity;
    maxFindings: number;
    softCommentCap: number;
    minConfidence: Confidence;
    minInlineConfidence: Confidence;
    concurrency: number;
    maxTimeMs: number;
    perPassTimeoutMs: number;
    budgetBoost: number;
    maxBudgetTokens?: number;
    maxModelCalls?: number;
  };
  github: {
    summaryWhenNoFindings: boolean;
    reviewMode: GitHubReviewMode;
  };
  git: {
    baseBranch?: string;
  };
  classification: {
    pathRules: ClassificationPathRule[];
  };
  llm: {
    provider?: string;
    model?: string;
    reasoning?: ReasoningLevel;
    stages?: Partial<Record<"plan" | "review" | "verify" | "compose", { model?: string; reasoning?: ReasoningLevel }>>;
    maxConcurrentCalls: number;
    // Plan 86 step 3 escape hatch: when true (default), Anthropic
    // finalize/repair/no-tool calls run with thinking disabled and genuinely
    // forced submit tool choice instead of silently downgrading to auto.
    forceSubmitToolChoice?: boolean;
  };
  cache: {
    enabled: boolean;
    dir: string;
  };
  telemetry: {
    enabled: boolean;
    logLevel: LogLevel;
    debugTrace: boolean;
    runDir: string;
    retainRuns: number;
  };
  eval: {
    defaultEvalDir?: string;
    logsDir: string;
  };
};

export type CodegeniePaths = {
  home: string;
  authPath: string;
  modelsPath: string;
  settingsPath: string;
  configTomlPath: string;
  sessionsDir: string;
};

export type ProviderSettings = {
  defaultProvider?: string;
  defaultModel?: string;
  defaultReasoning?: ReasoningLevel;
};

export type ReviewCommandTarget =
  | { mode: "default_branch"; baseBranch?: string }
  | { mode: "github_pr"; prNumber: number }
  | { mode: "branch"; branchName: string; baseBranch?: string }
  | { mode: "head"; headRef: string; baseRef: string }
  | { mode: "single_ref"; ref: string; baseBranch?: string }
  | { mode: "commit_range"; startCommit: string; endCommit?: string }
  | LocalReviewTarget;

export type LocalReviewTarget = { mode: "staged"; baseRef?: string } | { mode: "uncommitted"; baseRef?: string; includeUntracked?: true };

export type ReviewCommandOptions = {
  format: OutputFormat;
  postGithubComments: boolean;
  skipGithubInlineComments?: boolean;
  cacheOverride?: boolean;
  progress: boolean;
};

export type ParsedReviewCommand = {
  target: ReviewCommandTarget;
  reviewContext?: ReviewContext;
  config: CodegenieConfig;
  options: ReviewCommandOptions;
  repoRoot: string;
  codegenieHome: string;
  warnings: ConfigWarning[];
  configSources: Record<string, ConfigSource>;
  repoRemovedEnabledLenses?: string[];
};

export type GitHubReviewMode = "comment" | "approve";
export type GitHubReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export type GitHubReviewReason = "findings" | "incomplete" | "failed" | "no-hunks" |
  "prior-unknown" | "policy-changed" | "head-moved" | "refused";
/** `own_pr`: the posting identity authored the PR. `actions_not_permitted`: the repo or org does not let GitHub Actions approve PRs. */
export type VerdictRefusal = "own_pr" | "actions_not_permitted";

export type ReviewMode = "github_pr" | "branch" | "head" | "commit_range" | LocalReviewTarget["mode"];

export type ReviewInput =
  | { mode: "github_pr"; prNumber: number }
  | { mode: "branch"; branchName: string; baseBranch?: string }
  | { mode: "head"; headRef: string; baseRef: string }
  | { mode: "commit_range"; startCommit: string; endCommit?: string };

export type PullRequestMetadata = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  baseRefName: string;
  baseSha: string;
  headRefName: string;
  headSha: string;
};

export type InlineCommentInput = {
  path: string;
  line: number;
  side: "RIGHT" | "LEFT";
  start_line?: number;
  start_side?: "RIGHT" | "LEFT";
  body: string;
};

export type ExistingReviewThread = {
  id: string;
  path?: string;
  line?: number;
  side?: "RIGHT" | "LEFT";
  author: string;
  isCodegenie: boolean;
  fingerprint?: string;
  /** Stable identity of the complete published prose, before the inline size cap. */
  contentFingerprint?: string;
  body?: string;

};

export type OwnPullRequestReview = {
  id: string;
  state: string;
  commitId?: string;
  body?: string;
  submittedAt?: string;
};

export interface GitHubClient {
  viewPr(number: number, opts?: { refresh?: boolean }): Promise<PullRequestMetadata>;
  getReviewIdentity(): Promise<"bot" | "user">;
  createReview(
    number: number,
    review: { body: string; event: GitHubReviewEvent; commitId: string; comments: InlineCommentInput[] }
  ): Promise<string>;
  listOwnComments(number: number): Promise<ExistingReviewThread[]>;
  listOwnReviews(number: number): Promise<OwnPullRequestReview[]>;
}

export type CommitInfo = {
  sha: string;
  title: string;
  body: string;
  authorName?: string;
  authoredAt?: string;
};

export type ResolvedReviewInput = {
  mode: ReviewMode;
  repoRoot: string;
  baseRef?: string;
  baseRefName?: string;
  headRef?: string;
  headRefName?: string;
  startCommit?: string;
  endCommit?: string;
  mergeBase?: string;
  headSha?: string;
  untrackedFiles?: number;
  untrackedIncluded?: true;
  pr?: PullRequestMetadata;
  commits: CommitInfo[];
  rawDiff: string;
};

export type UnifiedDiff = {
  files: DiffFile[];
};

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied";

export type DiffFile = {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  isBinary?: boolean;
  modeOnly?: boolean;
  isSymlink?: boolean;
  isSubmodule?: boolean;
  language: string;
  hunks: DiffHunk[];
};

export type DiffHunk = {
  id: string;
  hunkHash: string;
  path: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
};

export type DiffLine = {
  kind: "context" | "add" | "delete";
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
};

export type FactProvenance = {
  fact: string;
  source: "path" | "filename" | "extension" | "parser" | "git" | "diff" | "config" | "generated_detector";
  confidence: "high" | "medium" | "low";
  reason: string;
};

export type FileFacts = {
  path: string;
  language: string;
  packageRoot?: string;
  processingMode: ProcessingMode;
  testStatus: "test" | "source" | "unknown";
  isGenerated: boolean;
  isVendored: boolean;
  isLockfile: boolean;
  isBinary: boolean;
  changedLines: number;
  hunkCount: number;
  labels: string[];
  reviewPriority: ReviewPriority;
  reasons: string[];
  provenance: FactProvenance[];
  degraded?: { reason: string };
};

export type FileFilterDecision = {
  path: string;
  action: "skip" | "keep";
  reason: string;
  provenance: FactProvenance[];
};

export type SymbolKind =
  | "function"
  | "method"
  | "type"
  | "interface"
  | "value"
  | "container"
  | "other";

export type SymbolRef = {
  path: string;
  name: string;
  kind: SymbolKind;
  nativeKind?: string;
  lineRange: [number, number];
};

export type SymbolInfo = SymbolRef & {
  exported?: boolean;
  ownerType?: string;
  packageName?: string;
  signature?: string;
};

/** A definition body and its actual position in the selected file revision. */
export type DefinitionHit = {
  symbol: SymbolInfo;
  text?: string;
  totalLines?: number;
  deliveredLineRange?: [number, number];
  nextLine?: number;
};

export type ChangedSymbol = SymbolInfo & {
  changedLines: number[];
};

export type HunkSymbolFacts = {
  path: string;
  hunkId: string;
  enclosingSymbol?: string;
  symbolKind?: SymbolKind;
  symbolNativeKind?: string;
  symbolRange?: [number, number];
  changedLines: number[];
  changedLinesSide: "old" | "new";
  signature?: string;
  source: "tree-sitter" | "fallback";
  confidence: "syntactic" | "heuristic";
};

export type StaticSignal = {
  ruleId: string;
  path: string;
  line?: number;
  side?: "RIGHT" | "LEFT";
  category: string;
  lensHint?: string;
  confidence: "high" | "medium" | "low";
  explanation: string;
  snippet?: string;
};

export type SourceSelector = { kind: "head" } | { kind: "base" };
export type SymbolLookupSourceSelector = SourceSelector | { kind: "auto" };

export type ToolBackend = "tree-sitter" | "text" | "language-analyzer";
export type ToolPrecision = "exact" | "semantic" | "syntactic" | "heuristic" | "text";

export type PathListDelivery = {
  deliveredCount: number;
  backendOmittedCount: number;
  budgetOmittedCount: number;
};

export type SearchDelivery = {
  source: SourceSelector["kind"];
  emptyScope?: boolean;
  deliveredCount: number;
  scanIncomplete: boolean;
  discoveryOmittedCount: number;
  backendOmittedCount: number;
  budgetOmittedCount: number;
  shortenedExcerpts: number;
  backendContextStripped: boolean;
  budgetContextStripped: boolean;
  nextRead?: { path: string; line: number };
};

export type ToolResultMeta = {
  backend: ToolBackend;
  precision: ToolPrecision;
  degraded: boolean;
  degradationReason?: string;
  truncated?: boolean;
  omittedCount?: number;
  omittedCountIsLowerBound?: boolean;
  discoveryLimited?: boolean;
  searchDelivery?: SearchDelivery;
  pathListDelivery?: PathListDelivery;
  lookupStatus?: "found" | "not_found" | "ambiguous" | "incomplete" | "file_missing" | "unavailable";
  lookupNote?: string;
  definitionScope?: { directory: string; glob: string };
  unparsedCandidatePaths?: string[];
  incompleteCandidatePaths?: string[];
  candidateScans?: Partial<Record<"head" | "base", { unparsedCandidatePaths: string[]; incompleteCandidatePaths: string[] }>>;
  usageDelivery?: { candidateFiles: number; filesScanned: number; filesParsed: number; discoveredRows: number; deliveredRows: number;
    scanComplete: boolean; coverageComplete: boolean; stopReason?: "row_limit" | "file_scan_limit" };
  deliveryStatus?: "full" | "truncated" | "budget_rejected" | "empty";
  totalLines?: number;
  /** Inclusive source lines when each packable record is one consecutive line. */
  deliveredLineRange?: [number, number];
  requestedRange?: { path: string; startLine: number; endLine: number };
  recovery?: {
    tool: "read_range";
    path: string;
    startLine: number;
    endLine: number;
    source: "head" | "base";
    reason: string;
  };
  requestedSource?: "head" | "base" | "auto";
  sourceUsed?: "head" | "base";
  sourceFallback?: boolean;
  baseOnly?: boolean;
};

export type ToolBudgetState = {
  softLimits?: Pick<ToolBudget, "maxToolCalls" | "maxInvestigationRounds" | "maxResultChars">;
  toolCallsUsed: number;
  maxToolCalls: number;
  investigationRoundsUsed: number;
  maxInvestigationRounds: number;
  resultCharsUsed: number;
  /** Delivered successful source content within the shared character allowance. */
  sourceResultCharsUsed?: number;
  /** Unfulfilled portion of the soft source target; decreases with successful source reads. */
  remainingSourceReserveChars?: number;
  maxResultChars: number;
  remainingResultChars: number;
  maxSingleToolResultChars?: number;
  maxDiscoveryResultChars?: number;
  reservedSourceResultChars?: number;
  toolResultCharLimit?: number;
  sourceExtensionCallsUsed?: number;
  sourceExtensionMaxCalls?: number;
  sourceExtensionResultCharsUsed?: number;
  sourceExtensionMaxResultChars?: number;
  sourceExtensionRemainingResultChars?: number;
  sourceExtensionActive?: boolean;
};

export type FileOutline = {
  path: string;
  language: string;
  packageName?: string;
  imports: string[];
  topLevelSymbols: SymbolInfo[];
  testSymbols: SymbolInfo[];
  notes: string[];
  symbolExtraction?: "unavailable";
  sourceText?: { startLine: number; endLine: number; text: string };
  sourceReadHint?: { tool: "read_range"; path: string; startLine: number; endLine: number };
};

export type SearchContextMode = "none" | "lines" | "symbols";

export type SearchOptions = {
  pathGlob?: string;
  contextMode?: SearchContextMode;
  maxResults?: number;
  caseSensitive?: boolean;
  source?: SourceSelector;
};

export type SymbolMentionOptions = Pick<SearchOptions, "pathGlob" | "contextMode" | "maxResults" | "source">;

export type ParseInput = {
  path: string;
  language: string;
  content: string;
  source: SourceSelector;
  contentSha?: string;
};

export type ParsedFile = {
  path: string;
  language: string;
  adapterId: string;
  source: SourceSelector;
  contentSha?: string;
  content: string;
  tree?: unknown;
  hasErrors: boolean;
};

export interface LanguageAdapter {
  id: string;
  extensions: string[];
  init(): Promise<void>;
  parse(input: ParseInput): Promise<ParsedFile>;
  listSymbols(file: ParsedFile): SymbolInfo[];
  getEnclosingSymbol(file: ParsedFile, line: number): SymbolInfo | undefined;
  getImports(file: ParsedFile): string[];
  getChangedSymbols(file: ParsedFile, hunk: DiffHunk): ChangedSymbol[];
  getStaticSignals?(file: ParsedFile, hunk: DiffHunk): StaticSignal[];
}

export type PacketLine = {
  kind: "context" | "add" | "delete";
  oldLine?: number;
  newLine?: number;
  content: string;
};

export type PacketHunk = {
  hunkId: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header?: string;
  contentWithLineNumbers: string;
  lines: PacketLine[];
  changedNewLineNumbers: number[];
  changedOldLineNumbers: number[];
  staticSignals?: StaticSignal[];
  omittedSignalCount?: number;
  truncated?: boolean;
  omittedLineCount?: number;
  /** Changed rows absent or only partially present in the rendered patch. */
  omittedChangedLineCount?: number;
  omittedChangedRanges?: { old: Array<[number, number]>; new: Array<[number, number]> };
  partialChangedLine?: { side: "old" | "new"; line: number; omittedChars: number; totalChars: number };
  plannerFallbackReason?: string;
};

// Plan 92 layer 2: a deterministic structural escalator raised this packet's
// coverage floor (recorded for provenance and attention telemetry).
export type CoverageEscalation = {
  rule: "test_coverage_delta";
  reason: string;
};

export type CoverageLevel = "deep" | "normal" | "light" | "skip";
export type PacketKind = "hunk" | "coalesced-hunks" | "file-diff" | "whole-file";
export type ReviewProfile = "simple" | "standard" | "investigate";

/** Aggregate values are soft targets; the runner enforces a fixed 2x ceiling. */
export type ToolBudget = {
  maxToolCalls: number;
  maxInvestigationRounds: number;
  maxResultChars: number;
  maxSingleToolResultChars?: number;
  maxDiscoveryResultChars?: number;
  reservedSourceResultChars?: number;
  /** Legacy allowance, subsumed by the 2x hard ceiling; never additive. */
  sourceExtension?: {
    maxToolCalls: number;
    maxResultChars: number;
  };
};

export type SurroundingContextHintKind =
  | "enclosing_symbol"
  | "call_site"
  | "test"
  | "line_range"
  | "other";

export type SurroundingContextHint = {
  /**
   * `enclosing_symbol` asks Stage 6 to read the named symbol body.
   * `call_site` asks Stage 6 to find caller/usage bodies for the named callee/helper.
   * `line_range` names an explicit line range.
   * Use `other` only when a mechanical retrieval mode does not fit; put semantic intent in `reason`.
   */
  kind: SurroundingContextHintKind;
  path?: string;
  symbol?: string;
  lineRange?: [number, number];
  reason: string;
  expectedUse: "packet_context" | "tool_lookup";
};

export type PacketContext = {
  path: string;
  packageName?: string;
  enclosingFunction?: SymbolInfo;
  enclosingType?: SymbolInfo;
  enclosingMethod?: SymbolInfo;
};

export type PacketContextQuality = "full" | "sliced" | "outline_only" | "path_only";

export type RelatedChangedContext = {
  path: string;
  hunkId?: string | undefined;
  relatedHunkIds?: string[] | undefined;
  symbol?: string | undefined;
  lineRange?: [number, number] | undefined;
  reason: string;
  relationshipSource?: "same_symbol" | "symbol_mention" | "planner_hint" | undefined;
  relationshipStrength?: "strong" | "medium" | "weak" | undefined;
  sourceKind?: "source" | "test" | "docs" | "unknown" | undefined;
  sourceSnippet?: string | undefined;
  patchExcerpt?: string | undefined;
};

export type TestCoverageDeltaSymbol = {
  name: string;
  side: "LEFT" | "RIGHT";
  kind: "test" | "helper" | "mock" | "fixture" | "boundary" | "other";
  source: "diff" | "symbol";
  line?: number;
  lineRange?: [number, number];
};

export type TestCoverageDelta = {
  deletedTestSymbols: TestCoverageDeltaSymbol[];
  addedTestSymbols: TestCoverageDeltaSymbol[];
  deletedHelperSymbols: TestCoverageDeltaSymbol[];
  addedHelperSymbols: TestCoverageDeltaSymbol[];
  deletedImports: string[];
  addedImports: string[];
  deletedProductionRefs: string[];
  addedProductionRefs: string[];
  boundaryIndicators: string[];
  replacementRisk?: "specialized_boundary_to_helper";
  summary: string;
};

export type CandidateDependent = {
  path: string;
  lineRange: [number, number];
  text: string;
  enclosing?: string;
  contract: string;
  contractPath: string;
  hunkId: string;
};

export type ReviewPacket = {
  id: string;
  dispatchRank: [number, number];
  kind: PacketKind;
  coverageEscalation?: CoverageEscalation;
  prSummary: string;
  intentText?: string;
  reviewerHints?: string;
  intentSignals?: IntentSignals;
  path: string;
  oldPath?: string;
  fileStatus: DiffFile["status"];
  isDeletedContent: boolean;
  language: string;
  reviewPriority: ReviewPriority;
  coverage: Exclude<CoverageLevel, "skip">;
  reviewProfile: ReviewProfile;
  lenses: string[];
  hunks: PacketHunk[];
  symbolFacts: HunkSymbolFacts[];
  context: PacketContext;
  contextText: string;
  /** Private complete source lines in the final contextText. */
  contextDeliveredRanges?: DeliveredSourceRange[];
  contextQuality?: PacketContextQuality;
  contextDegradationReasons?: string[];
  testCoverageDelta?: TestCoverageDelta;
  packetSymbols?: SymbolInfo[];
  relevantTests: SymbolInfo[];
  surroundingContextHints: SurroundingContextHint[];
  labels: string[];
  attentionNotes: string[];
  relatedChangedContext: RelatedChangedContext[];
  candidateDependents?: CandidateDependent[];
  toolBudget: ToolBudget;
  degraded?: { reason: string };
  /** Real context loss (#175); internal, never rendered to models. */
  contextLoss?: string[];
  fileContext?: {
    mode: "file-diff" | "whole-file";
    reason: string;
  };
};

export type PlannerRecoveryTelemetry = {
  usedSchemaRepair: boolean;
  usedDeterministicRecovery: boolean;
  firstSubmitValid: boolean;
  unwrappedPlanStringCount: number;
  unwrappedPlanObjectCount: number;
  emptySubmitCount: number;
  invalidSubmitCallCount: number;
  strippedRootKeys: string[];
  misplacedRootKeys: string[];
  recoveredRootKeys: number;
  sparseRecoveredPlan: boolean;
  degraded: boolean;
  reason?: string;
  reviewableSourceHunks: number;
  explicitSourceCoverageEntries: number;
  safetyCoverageApplied?: {
    upgradedHunks: number;
    reason: string;
  };
};

export interface RepositoryTools {
  /** Six-tool surface only; absent from legacy adapters until that surface is selected. */
  findUsages?(name: string, options?: import("./repo/usage-search.js").UsageSearchOptions): Promise<{
    page: import("./repo/usage-search.js").UsagePage; meta: ToolResultMeta
  }>;
  readRange(
    path: string,
    startLine: number,
    endLine: number,
    source?: SourceSelector
  ): Promise<{ text: string; meta: ToolResultMeta }>;
  readSourceFileMap?(path: string, source?: SourceSelector, cursor?: string): Promise<SourceFileMap>;
  readFileOutline(path: string, source?: SourceSelector): Promise<{ outline: FileOutline; meta: ToolResultMeta }>;
  readSymbol(
    path: string,
    selector: { symbolName?: string; line?: number },
    source?: SymbolLookupSourceSelector
  ): Promise<{ text?: string; symbol?: SymbolInfo; meta: ToolResultMeta }>;
  readDiffBlocks(input: { packetId?: string; path?: string }): Promise<{
    blocks: string[];
    meta: ToolResultMeta;
    packable?: import("./llm/llm-runner.js").ToolResultRecords;
  }>;
  readChange?(input: import("./repo/read-change.js").ReadChangeInput, currentHunks?: readonly string[]):
    Promise<import("./repo/read-change.js").ReadChangeResult>;
  readChangePromptDirectory?(currentHunks: readonly string[], canContinue: boolean): string;
  findDefinition(
    symbolName: string,
    options?: { pathGlob?: string; exactPath?: string; source?: SymbolLookupSourceSelector }
  ): Promise<{ definitions: DefinitionHit[]; meta: ToolResultMeta }>;
  readDefinitionPage?(name: string, options?: import("./repo/definition-page.js").DefinitionPageOptions): Promise<import("./repo/definition-page.js").DefinitionPage>;
  searchFiles(query: string, options?: SearchOptions): Promise<{ results: SearchResult[]; meta: ToolResultMeta }>;
  searchFilesPage?(query: string, options?: SearchPageOptions): Promise<SearchPage>;
  findSymbolMentions(
    symbolName: string,
    options?: SymbolMentionOptions
  ): Promise<{ results: SearchResult[]; meta: ToolResultMeta; positioning?: { fileLengths: Record<string, number>; next?: { path: string; line: number } } }>;
  findLikelyTests(
    input: { path?: string; symbol?: SymbolRef; source?: SourceSelector }
  ): Promise<{ tests: SymbolRef[]; meta: ToolResultMeta }>;
  listFiles(glob: string): Promise<{ paths: string[]; meta: ToolResultMeta }>;
  listFilesPage?(glob: string, cursor?: string): Promise<PathListPage>;
}

export type SourceFileMap = {
  path: string;
  meta: ToolResultMeta;
  offset: number;
  totalDeclarations: number;
  declarations: Array<{ symbol: SymbolRef; cursor: string }>;
  next?: string;
  smallSource?: string;
};

export type SearchPageOptions = SearchOptions & {
  mode?: "regex" | "literal";
  cursor?: string;
};

export type SearchPage = {
  revision: string;
  pathGlob?: string;
  rows: Array<{ hit: SearchResult; totalLines: number; cursor: string }>;
  meta: ToolResultMeta;
  next?: { path: string; line: number; cursor: string };
};

export type PathListPage = {
  glob: string;
  tree: string;
  totalPaths: number;
  rows: Array<{ path: string; cursor: string }>;
  meta: ToolResultMeta;
  next?: { path: string; cursor: string };
};

export interface RepositoryToolsHost extends RepositoryTools {
  bindPackets(packets: ReviewPacket[]): void;
  buildPacketContext(
    file: DiffFile,
    hunks: DiffHunk[],
    symbolFacts: HunkSymbolFacts[]
  ): Promise<{
    context: PacketContext;
    outline?: FileOutline;
    relevantTests: SymbolInfo[];
    degradation?: string;
    primarySymbol?: SymbolInfo;
    packetSymbols?: SymbolInfo[];
    noSymbolHunkIds?: string[];
  }>;
  withToolCallContext<T>(context: RepositoryToolCallContext, run: () => Promise<T>): Promise<T>;
}

export type RepositoryIndex = {
  facts: FileFacts[];
  symbolFacts: HunkSymbolFacts[];
  staticSignals: StaticSignal[];
  tools: RepositoryTools;
  traceDependents?: (files: DiffFile[], signal?: AbortSignal) => Promise<import("./repo/dependents.js").DependentTrace>;
};

export type DiffAnchor = {
  path: string;
  line: number;
  side: "RIGHT" | "LEFT";
  hunkId: string;
  startLine?: number;
  startSide?: "RIGHT" | "LEFT";
  commitSha?: string;
};

export type DiffAnchorValidation = {
  valid: boolean;
  reason?:
    | "unknown_path"
    | "wrong_side_path"
    | "unknown_hunk"
    | "line_not_in_hunk"
    | "line_not_changed"
    | "side_mismatch"
    | "multiline_invalid";
};

export type DiffAnchorIndex = {
  isChangedLine(path: string, line: number, side: "RIGHT" | "LEFT"): boolean;
  hunkIdAt(path: string, line: number, side: "RIGHT" | "LEFT"): string | undefined;
};

export const FINDING_CATEGORIES = [
  "logic_bug",
  "correctness",
  "security",
  "performance",
  "architecture",
  "testing",
  "maintainability"
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

export type BehaviorChangeAssessment =
  | "accidental_regression"
  | "intentional_needs_confirmation"
  | "specified_change"
  | "unknown";

export type IntentSignal = {
  kind: "refactorLike" | "behaviorChangeLike" | "explicitlyBehaviorPreserving";
  source: "pr_title" | "pr_body" | "commit_title" | "commit_body" | "description";
  snippet: string;
  reason: string;
  commitSha?: string;
};

export type IntentSignals = {
  refactorLike: boolean;
  behaviorChangeLike: boolean;
  explicitlyBehaviorPreserving: boolean;
  signals: IntentSignal[];
  summary: string;
};

export type DiffUnderstanding = {
  declaredIntent: string;
  inferredBehavior: string;
};

export type HunkCoverageDecision = {
  hunkId: string;
  path: string;
  coverage: CoverageLevel; // Saved plans from older versions can contain "skip".
  lenses: string[];
  surroundingContextHints: SurroundingContextHint[];
  reason: string;
  focusNotes?: string[];
  relatedSymbols?: string[];
  relatedFiles?: string[];
};

export type ReviewPlan = {
  diffUnderstanding: DiffUnderstanding;
  intentSignals?: IntentSignals;
  coverage: HunkCoverageDecision[];
  plannerRecovery?: PlannerRecoveryTelemetry;
  // Legacy artifact field. Review completeness now comes from actual run coverage.
  partialReview?: {
    isPartial: boolean;
    reason: string;
    reviewedHunks: number;
    totalHunks: number;
  };
};

export type FindingProducer = {
  kind: "packet";
  stage: ReviewStage;
  packetId: string;
  lensId: string;
  skillIds: string[];
  workerId?: string;
};

export type CandidateFindingProvenance = {
  source: "uncertainty_promotion";
  sourceKind: "uncertainty" | "follow_up_hint";
  sourcePacketId: string;
  question: string;
  files: string[];
  symbols: string[];
  reason: string;
  relatedSignals?: Array<{
    packetId: string;
    sourceKind: "uncertainty" | "follow_up_hint";
    question: string;
    files: string[];
    symbols: string[];
  }>;
  crossPacketRelatedCount?: number;
};

// Anchor provenance (plan 76). Publication trusts only "model",
// "backfill_changed_code", and "verifier_revised"; a
// "backfill_packet_representative" anchor proves on-diff-ness at the
// verification gate but may point at the wrong line and must never be
// published as a confident inline location.
export type AnchorSource =
  | "model"
  | "backfill_changed_code"
  | "backfill_packet_representative"
  | "verifier_revised";

export type SuggestionAssessment = {
  contractCheck?: { status: "established" | "unresolved"; requirement: string };
  status: "supported" | "incompatible" | "unverified";
  suggestionText: string;
  rationale: string;
  evidence: Array<{ path: string; lines: string; whyRelevant: string }>;
};
export type SuggestionAssessments = {
  suggestedFix?: SuggestionAssessment;
  suggestedTest?: SuggestionAssessment;
};

export type CandidateFinding = {
  id: string;
  title: string;
  severity: Severity;
  // Original model-assigned severity preserved when the behaviorChange cap
  // demoted it (plan 82); the never-hide-critical/high guarantees consult
  // max(severity, severityBeforeCap) so a capped critical cannot be silently
  // suppressed at composition.
  severityBeforeCap?: Severity;
  confidence: Confidence;
  path: string;
  anchor?: DiffAnchor;
  anchorSource?: AnchorSource;
  // Whether Stage 7 submitted any structured anchor (valid or not) —
  // distinguishes "model never anchored" from "model anchor was invalid"
  // after reconstruction has run.
  modelAnchorSubmitted?: boolean;
  locationResolution?: {
    status: "unresolved" | "clarified" | "unavailable";
    rejectedAnchor?: DiffAnchor;
    reason?: string;
  };
  changedLine: boolean;
  category: FindingCategory;
  evidence: {
    changedCode: string;
    relatedCode?: Array<{ path: string; lines: string; whyRelevant: string }>;
  };
  failureMode: string;
  whyThisMatters: string;
  suggestedFix?: string;
  suggestedTest?: string;
  suggestionAssessments?: SuggestionAssessments;
  // Host-owned, provenance-only original proposals replaced during verification.
  originalSuggestions?: SuggestionAssessments;
  proofAssessment?: VerificationVerdict["proofAssessment"];
  verification: string;
  behaviorChange?: BehaviorChangeAssessment;
  intentEvidence?: string[];
  producedBy: FindingProducer;
  provenance?: CandidateFindingProvenance;
  clusterId?: string;
  duplicateOf?: string;
};

export type StructuredUncertainty = {
  question: string;
  files: string[];
  symbols: string[];
  projectedSkillIds: string[];
};

export type RepositoryEvidence = {
  lineRange?: [number, number];
  lookupStatus?: "found" | "ambiguous";
  /** The source was delivered successfully, independently of submission outcome. */
  origin?: { workerId: string; attempt: number; pass?: number; toolCallId?: string };
  symbols?: string[];
  id: string;
  tool: string;
  path?: string;
  source: "head" | "base";
  text: string;
};

export type DeliveredSourceRange = {
  path: string;
  side: "base" | "head";
  lineRange: [number, number];
};

export type PacketReviewResult = {
  repositoryEvidence?: RepositoryEvidence[];
  diagnostics?: ReviewDiagnostic[];
  packetId: string;
  lenses: string[];
  findings: CandidateFinding[];
  reviewStatus?: "findings" | "no_findings" | "incomplete";
  noFindingReason?: string;
  followUpHints: Array<{
    question: string;
    files: string[];
    symbols: string[];
    suggestedLenses: string[];
    reason: string;
    confidence: Confidence;
    projectedSkillIds: string[];
  }>;
  uncertainties: StructuredUncertainty[];
  status: "completed" | "incomplete" | "failed" | "skipped";
};

export type VerificationVerdict = {
  diagnostic?: ReviewDiagnostic;
  candidateId: string;
  suggestionAssessments?: SuggestionAssessments;
  // Host-owned, provenance-only original proposals replaced during verification.
  originalSuggestions?: SuggestionAssessments;
  proofAssessment?: { status: "established" | "refuted" | "unresolved"; evidence: string; assumptions: Array<{ question: string; essential: boolean }> };
  unresolvedConcern?: NeedsHumanAttentionNote;
  // "incomplete" is runner-assigned only (timeout/budget/schema loss before a
  // real verdict); the model-submitted verdict never carries it.
  verdict: "keep" | "reject" | "revise" | "incomplete";
  reason: string;
  requiredEvidencePresent: boolean;
  falsePositiveRisk: "low" | "medium" | "high";
  finalFinding?: CandidateFinding;
  revisedAnchor?: DiffAnchor;
  verificationIncomplete?: boolean;
  behaviorChange?: BehaviorChangeAssessment;
  intentEvidence?: string[];
  severityRevision?: {
    original: Severity;
    submitted: Severity;
    applied: Severity;
    deltaLevels: number;
  };
};

export type FinalFinding = CandidateFinding & {
  fingerprint: string;
  finalBody: string;
  publication: "inline" | "summary-only" | "suppressed";
  mergedCandidateIds: string[];
  mergedCategories?: FindingCategory[];
  mergedSeverities?: Severity[];
  mergedPaths?: string[];
  mergedTitles?: string[];
  mergedAnchors?: DiffAnchor[];
};

export type RunCoverageStatus = {
  /** No trustworthy coverage snapshot was assembled; numeric counters are placeholders. */
  unavailable?: boolean;
  diagnostics?: ReviewDiagnostic[];
  totalHunks: number;
  reviewedHunks: number;
  skippedHunks: number;
  /** Deliberate exclusions. Other skips may be due to budget or incomplete planning. */
  excludedHunks?: number;
  failedHunks: number;
  coverageByLevel: Record<CoverageLevel, number>;
  degradedPlanning: boolean;
  budgetStopped: boolean;
  budgetStop?: BudgetStop;
  budgetExtension?: BudgetExtension;
  unreviewedHunksByPath?: Array<{ path: string; hunks: number; reason: string }>;
  verificationIncompleteCount: number;
  verificationSkipped?: boolean;
  partial: boolean;
  reasons: string[];
};

export type NeedsHumanAttentionNote = {
  question: string;
  files: string[];
  symbols: string[];
  reason: string;
  confidence: Exclude<Confidence, "low">;
  sourcePacketIds?: string[];
};

export type PostingPlan = {
  inline: Array<{ findingId: string; anchor: DiffAnchor }>;
  reviewBody: string;
};

export type ReviewRunStats = {
  usedModels?: Array<{ provider: string; id: string }>;
  reviewContext?: { descriptionChars?: number; hintsChars?: number };
  stageModels?: Partial<Record<"plan" | "review" | "verify" | "compose", { provider: string; id: string; reasoning: ReasoningLevel }>>;
  model?: {
    provider?: string;
    id?: string;
    reasoning?: ReasoningLevel;
  };
  elapsedMs?: number;
  git?: {
    repo: string;
    base: string;
    head: string;
    headSha?: string;
  };
  codegenie?: {
    version: string;
    commit?: string;
  };
  stageTimings?: Array<{
    stage: number;
    label: string;
    runtimeMs: number;
  }>;
  plannerCoverage?: PlannerCoverageStats;
};

export type PlannerCoverageStats = {
  submittedEntries: number;
  acceptedEntries: number;
  acceptedUniqueHunks: number;
  rejectedUnknownHunk: number;
};

export type ReviewDiagnostic = {
  origin?: "tool";
  stage: number;
  workItem?: string;
  kind: "failure" | "incomplete";
  code: string;
  providerErrorCode?: string;
  workerId?: string;
  callId?: string;
  reason: string;
  recoveryExhausted: boolean;
};
export type ReviewHealth = {
  status: "failed" | "incomplete" | "unresolved" | "completed";
  diagnostics: ReviewDiagnostic[];
  unresolvedCount: number;
  /** Total candidates selected for verification when some remained incomplete. Includes duplicates sharing their representative's verdict. */
  verificationCandidateCount?: number;
};

export type ReviewResult = {
  /** Synthesis outcome is separate from packet/verification coverage. */
  composition?: { mode: "llm" | "llm_degraded" | "deterministic_fallback" | "schema_repair_fallback"; fallbackReason?: string };
  health?: ReviewHealth;
  summary: string;
  coverage: RunCoverageStatus;
  runStats?: ReviewRunStats;
  budgetSummary?: BudgetSummary;
  findings: FinalFinding[];
  summaryOnlyFindings: FinalFinding[];
  needsHumanAttention: NeedsHumanAttentionNote[];
  needsHumanAttentionOmittedCount?: number;
  noFindings: boolean;
  postingPlan?: PostingPlan;
  posting?: RunPostingRecord;
};

export type EvalFindingExpectation = {
  id: string;
  tier?: "required" | "optional";
  path?: string;
  lineRange?: [number, number];
  category?: FindingCategory;
  severityAtLeast?: Severity;
  titlePattern?: string;
  failureModePattern?: string;
  // Recall-rate gates for repeated cases (plan 79). When present, the
  // expectation passes iff the aggregated rate meets the threshold; when
  // absent, rates are measured and reported but never gate.
  minRecallRate?: number;
  minCandidateRate?: number;
};

export type EvalCase = {
  recommendationJudge?: import("./evals/recommendation-judge.js").RecommendationJudgeConfig;
  name: string;
  // Number of independent executions of this case (plan 79). Default 1.
  // repeat > 1 requires caching off and is incompatible with artifact-backed
  // cases.
  repeat?: number;
  repo?: {
    external?: string;
    fixture?: string;
  };
  command?: {
    pr?: number;
    branch?: string;
    head?: string;
    base?: string;
    target?: string;
  };
  review?: {
    toolSurface?: ReviewToolSurface;
    traceDependents?: TraceDependentsMode;
    lenses?: string[];
    maxFindings?: number;
    concurrency?: number;
    budgetBoost?: number;
    maxTimeMinutes?: number;
    maxBudgetTokens?: number;
    verify?: boolean;
    compositionReasoningStepDown?: boolean;
    skipSvgReview?: boolean;
    cache?: boolean;
    cacheDir?: string;
    debug?: boolean;
    provider?: string;
    model?: string;
    reasoning?: ReasoningLevel;
  };
  llm?: {
    provider?: string;
    model?: string;
    reasoning?: ReasoningLevel;
    stages?: CodegenieConfig["llm"]["stages"];
    maxConcurrentCalls?: number;
  };
  logs?: {
    dir?: string;
  };
  artifacts?: {
    path: string;
  };
  expect?: {
    minFindings?: number;
    maxFindings?: number;
    maxDuplicateGroups?: number;
    maxCostUSD?: number;
    maxElapsedSeconds?: number;
    maxModelCalls?: number;
    maxToolCalls?: number;
    maxPromptCharsByStage?: Partial<Record<ReviewStage | string, number>>;
    reviewCompleteness?: "complete" | "partial";
    planningQuality?: "non-degraded";
    compositionQuality?: "non-degraded";
    recoveryFidelity?: "preserved";
    maxBudgetOverruns?: number;
    maxToolBudgetRejections?: number;
    maxDegradedHunks?: number;
    maxUnresolvedNotesSuppressed?: number;
  };
  should_find?: EvalFindingExpectation[];
  should_find_candidate?: EvalFindingExpectation[];
  should_not_find?: EvalFindingExpectation[];
};

export type EvalLossLabel =
  | "missed-before-candidate-generation"
  | "lost-at-verification"
  | "lost-at-composition"
  | "partial-match";

export type EvalExpectationList = "should_find" | "should_find_candidate" | "should_not_find";

export type EvalMatchOutcome = {
  matched: boolean;
  fields: Array<{
    field: "path" | "lineRange" | "category" | "severityAtLeast" | "titlePattern" | "failureModePattern";
    present: boolean;
    matched: boolean;
    expected?: string;
    actual?: string;
    via?: string;
  }>;
};

export type EvalAssignment = {
  pairs: Array<{ expectationId: string; findingId: string }>;
  unmatchedExpectationIds: string[];
  unmatchedFindingIds: string[];
};

export type EvalLossDetail = {
  label: EvalLossLabel;
  subReason?: string;
  nearestInstances: Array<{
    findingId?: string;
    artifact: "final-findings" | "final-selection" | "verification" | "candidate-findings" | "events";
    outcome: string;
    fieldMismatches?: EvalMatchOutcome["fields"];
  }>;
  matchingHints?: Array<{
    packetId?: string;
    question: string;
    files: string[];
    symbols: string[];
    confidence: Confidence;
  }>;
  coveringPacketIds?: string[];
  coveringPacketLenses?: string[];
  plannerCoverage?: string;
  // The lost expectation resurfaced as a published Needs Human Attention note
  // (plan 79) — the NOTE outcome, a less-bad loss than a silent miss.
  surfacedAsNote?: boolean;
  // The predicate existed in an internal attention group even if output
  // selection did not render it (plan 110 diagnostic only).
  noteGroupExisted?: boolean;
};

export type EvalExpectationResult = {
  expectationId: string;
  list: EvalExpectationList;
  tier?: "required" | "optional";
  status: "pass" | "fail" | "skipped";
  skipReason?: string;
  fromReplayedArtifacts?: boolean;
  matched: Array<{ findingId: string; artifact: "final-findings" | "candidate-findings" }>;
  loss?: EvalLossDetail;
  note?: string;
  // #127: matches that rest on a lexical pattern alone, or anchored findings
  // that miss only a lexical pattern, are leads for source adjudication.
  needsAdjudication?: { reason: "lexical-only-match" | "lexical-mismatch"; findingIds: string[] };
};

export type EvalViolation = {
  expectationId: string;
  findingId: string;
  publication: "inline" | "summary-only";
};

export type EvalBudgetResult = {
  check:
    | "minFindings"
    | "maxFindings"
    | "maxDuplicateGroups"
    | "maxCostUSD"
    | "maxElapsedSeconds"
    | "maxModelCalls"
    | "maxToolCalls"
    | "maxPromptCharsByStage"
    | "reviewCompleteness"
    | "compositionQuality"
    | "planningQuality"
    | "recoveryFidelity"
    | "maxBudgetOverruns"
    | "maxToolBudgetRejections"
    | "maxDegradedHunks"
    | "maxUnresolvedNotesSuppressed";
  stage?: ReviewStage;
  status: "pass" | "fail" | "skipped";
  skipReason?: string;
  reason?: "cost unknown";
  limit?: number;
  actual?: number;
  expected?: string;
  actualText?: string;
  direction: "minimum" | "maximum" | "equals";
  fromReplayedArtifacts?: boolean;
};

// Plan 92 Layer 1: per-packet attention-allocation scoring — what a packet
// was allotted (coverage) joined with what it produced.
export type AttentionRecord = {
  packetId: string;
  path: string;
  coverage: Exclude<CoverageLevel, "skip">;
  coverageSource: "planner" | "deterministic_default" | `escalated:${string}`;
  directCandidates: number;
  promotedCandidates: number;
  hintsEmitted: number;
  uncertaintiesEmitted: number;
  keptVerified: number;
  published: number;
};

export type AttentionEfficiency = {
  byCoverage: Partial<Record<Exclude<CoverageLevel, "skip">, {
    packets: number;
    directCandidates: number;
    hintsEmitted: number;
    keptVerified: number;
    published: number;
  }>>;
  defaultCoveragePackets: number;
};

export type EvalRunMetrics = {
  reportedFindings: number;
  inlineFindings: number;
  summaryOnlyFindings: number;
  suppressedFindings: number;
  candidateFindings: number;
  duplicateGroups: number;
  costUSD?: number;
  knownCostUSD?: number;
  unknownCostCalls?: number;
  elapsedSeconds?: number;
  modelCalls?: number;
  verificationCalls?: number;
  toolCalls?: number;
  toolChoiceDowngradedCalls?: number;
  attentionEfficiency?: AttentionEfficiency;
  missingArtifacts?: string[];
  maxPromptCharsByStage?: Partial<Record<ReviewStage, number>>;
  reviewCompleteness?: "complete" | "partial";
  planningQuality?: "non-degraded" | "degraded" | "unknown";
  compositionQuality?: "non-degraded" | "degraded" | "unknown";
  recoveryFidelity?: "preserved" | "unresolved" | "unknown";
  budgetOverruns?: number;
  toolBudgetRejections?: number;
  toolBudgetExtensions?: number;
  toolBudgetExtensionDenials?: number;
  degradedHunks?: number;
  unresolvedNotesSuppressed?: number;
  localModelCallCacheHits?: number;
  localModelCallCacheMisses?: number;
  localModelCallCacheWrites?: number;
  providerPromptCacheReadTokens?: number;
  providerPromptCacheWriteTokens?: number;
  providerPromptCacheReadCostUSD?: number;
  providerPromptCacheWriteCostUSD?: number;
  reasoningTokens?: number;
  schemaInvalidCalls?: number;
  schemaInvalidRecovered?: number;
  schemaInvalidUnrecovered?: number;
  schemaRepairAttempts?: number;
  schemaRepairRecovered?: number;
  deterministicSchemaRecovered?: number;
  schemaRecoveryFailed?: number;
  /** @deprecated Use localModelCallCacheHits. */
  cacheHits?: number;
  /** @deprecated Use localModelCallCacheMisses. */
  cacheMisses?: number;
  stageLossCounts: Record<EvalLossLabel, number>;
};

export type EvalScore = {
  recommendationQuality?: import("./evals/recommendation-judge.js").RecommendationJudgment;
  status: "pass" | "fail" | "error";
  expectationResults: EvalExpectationResult[];
  budgetResults: EvalBudgetResult[];
  violations: EvalViolation[];
  nearViolations: Array<{ expectationId: string; findingId: string; artifact: string }>;
  metrics: EvalRunMetrics;
  error?: { code: import("./util/errors.js").CodegenieErrorCode; message: string };
};

export type CodegenieRuntimeProvenance = {
  packageVersion: string;
  commit?: string;
  shortCommit?: string;
  branch?: string;
  dirty?: boolean;
  source: "build_env" | "git" | "package" | "unknown";
};

export type EvalRunInfo = {
  runNumber: number;
  caseName: string;
  caseFile?: string;
  caseHash: string;
  caseSnapshot: EvalCase;
  mode: "live" | "replay";
  // Present when the case ran with repeat > 1 (plan 79): the score above is
  // the aggregate; per-execution artifacts live under repeats/<k>/ in the run
  // dir and full detail in eval-aggregate.json.
  repeats?: EvalRepeatAggregate;
  replay?: {
    sourceArtifacts: string;
    caseSource: "yaml" | "snapshot";
  };
  repo?: { root: string; baseSha?: string; headSha?: string; mergeBase?: string };
  reviewRunId?: string;
  codegenieRuntime?: CodegenieRuntimeProvenance;
  cache: { enabled: boolean; source: "cli" | "case" | "config"; dir?: string };
  effectiveConfig?: {
    review: {
      concurrency: number;
      compositionReasoningStepDown?: boolean;
      skipSvgReview?: boolean;
      timeoutMs: number;
      maxBudgetTokens?: number;
    };
    llm: {
      provider?: string;
      model?: string;
      reasoning?: ReasoningLevel;
      stages?: CodegenieConfig["llm"]["stages"];
      maxConcurrentCalls: number;
    };
  };
  startedAt: string;
  finishedAt: string;
  score: EvalScore;
};

export type EvalCaseResult = {
  caseName: string;
  runDir: string;
  status: "pass" | "fail" | "error";
  info: EvalRunInfo;
};

export type EvalVerificationRecord =
  | {
      candidateId: string;
      gate: "suppressed" | "gate_anchor_stripped";
      gateDecision?: "suppressed" | "scheduled" | "scheduled_for_evidence_resolution";
      gateReason: string;
      verificationLane?: "standard" | "evidence_resolution";
      gateFacts?: Record<string, unknown>;
      candidateProvenance?: CandidateFindingProvenance;
      duplicateOf?: string;
      clusterId?: string;
    }
  | {
      candidateId: string;
      gate: "passed" | "gate_anchor_stripped";
      verdict: VerificationVerdict;
      gateDecision?: "suppressed" | "scheduled" | "scheduled_for_evidence_resolution";
      gateReason?: string;
      verificationLane?: "standard" | "evidence_resolution";
      gateFacts?: Record<string, unknown>;
      candidateProvenance?: CandidateFindingProvenance;
      duplicateOf?: string;
      clusterId?: string;
    };

export type EvalSelectionRecord = {
  findingId: string;
  decision: "published" | "merged" | "suppressed";
  reason: string;
  mergedIntoFingerprint?: string;
};

export type EvalHintEvent = {
  packetId?: string;
  question: string;
  files: string[];
  symbols: string[];
  projectedSkillIds: string[];
  reason?: string;
  confidence: Confidence;
};

export type EvalHumanAttentionNote = {
  question: string;
  files: string[];
  reasons: string[];
};

export type EvalArtifacts = {
  candidates: CandidateFinding[];
  verification: EvalVerificationRecord[];
  finalSelection: EvalSelectionRecord[];
  finalFindings: FinalFinding[];
  // Logical artifact names that could not be read (missing or unreadable).
  // Scoring proceeds with empty defaults and discloses these instead of
  // crashing and destroying the run's data point (plan 89 A1).
  missingArtifacts?: string[];
  // Published Needs Human Attention notes (plan 79): lets scoring distinguish
  // historical internal groups from a silent miss. New artifacts additionally
  // carry the actually rendered output notes below (plan 110).
  humanAttentionNotes?: EvalHumanAttentionNote[];
  humanAttentionOutputNotes?: EvalHumanAttentionNote[];
  reviewPlan?: ReviewPlan;
  // Plan 92 Layer 1 attention records (attention.json); absent on runs
  // predating the instrument.
  attention?: AttentionRecord[];
  packets: ReviewPacket[];
  hintEvents: EvalHintEvent[];
  coverage?: RunCoverageStatus & { hunks?: unknown[] };
  metricsSources: {
    costProfile?: unknown;
    modelCallsSummary?: unknown;
    toolCallsSummary?: unknown;
    budgetSummary?: BudgetSummary;
    runJson?: unknown;
    telemetry?: unknown;
    recoveryEvents?: unknown[];
    modelCalls?: unknown[];
    toolCalls?: unknown[];
  };
};

export type EvalRepeatExpectationAggregate = {
  expectationId: string;
  list: EvalExpectationList;
  tier: "required" | "optional";
  finalMatched: number;
  candidateMatched: number;
  noteSurfaced: number;
  finalRecallRate: number;
  candidateRecallRate: number;
  noteRate: number;
  // Executions whose result needs source adjudication (#127).
  needsAdjudication: number;
  lossHistogram: Record<string, number>;
  // Plan 83 handoff: whether every execution that matched this expectation
  // produced the same finding fingerprint (cross-run identity assertion).
  fingerprintsStable?: boolean;
  distinctFingerprints?: number;
  gate?: { minRecallRate?: number; minCandidateRate?: number; passed: boolean };
};

export type EvalRepeatAggregate = {
  repeat: number;
  executions: Array<{ runDir: string; status: EvalScore["status"]; error?: EvalScore["error"] }>;
  expectations: EvalRepeatExpectationAggregate[];
  totals: { costUSD?: number; knownCostUSD?: number; unknownCostExecutions?: number; elapsedSeconds: number; errors: number };
};

export type EvalCompareReport = {
  caseName: string;
  currentRun: number;
  previousRun: number;
  caseHashChanged: boolean;
  // Set when the previous run's final findings could not be read: the finding
  // diff is then added-only and must not be read as a balanced comparison
  // (plan 83).
  previousFindingsUnreadable?: boolean;
  statusChange?: { from: EvalScore["status"]; to: EvalScore["status"] };
  regressions: Array<{ expectationId: string; lossLabel?: EvalLossLabel }>;
  fixes: Array<{ expectationId: string }>;
  lossLabelChanges: Array<{ expectationId: string; from: EvalLossLabel; to: EvalLossLabel }>;
  newViolations: EvalViolation[];
  resolvedViolations: EvalViolation[];
  budgetChanges: Array<{ check: string; from: "pass" | "fail" | "skipped"; to: "pass" | "fail" | "skipped" }>;
  findingDiff: {
    added: Array<{ fingerprint: string; title: string; severity: Severity; publication: string }>;
    removed: Array<{ fingerprint: string; title: string; severity: Severity; publication: string }>;
    changed: Array<{ fingerprint: string; changes: Record<string, { from: string; to: string }> }>;
  };
  metricDeltas: Record<string, { previous?: number; current?: number; delta?: number }>;
};

export type FindingDuplicateDecision = {
  findingId: string;
  action: "post" | "skip_exact_fingerprint" | "skip_fuzzy_proximity" | "skip_unchanged_content";
  matchedCommentId?: string;
  reason: string;
};

export type RunPostingRecord = {
  attempted: boolean;
  status: "posted" | "skipped_no_findings" | "skipped_all_duplicates" | "summary_only_fallback" | "unchanged" | "failed";
  inlinePosted: number;
  demotedToBody: number;
  skippedDuplicates: number;
  attempts: Array<{ httpStatus?: number; commentCount: number; outcome: "ok" | "rejected" | "error" | "fallback_summary_only" }>;
  reviewEvent?: GitHubReviewEvent;
  reviewReason?: GitHubReviewReason;
  requestedReviewEvent?: GitHubReviewEvent;
  reviewedSha?: string;
  reviewId?: string;
  /** Why GitHub refused the verdict and the review was posted as COMMENT instead. */
  verdictFallback?: VerdictRefusal;
  error?: string;
  duplicateDecisions?: FindingDuplicateDecision[];
};

export type DossierHunkEntry = {
  hunkId: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  changedNewLineNumbers: number[];
  changedOldLineNumbers: number[];
  symbolFacts?: HunkSymbolFacts;
  staticSignals: StaticSignal[];
  omittedSignalCount: number;
  excerpt?: string;
};

export type DossierFileEntry = {
  path: string;
  oldPath?: string;
  status: DiffFile["status"];
  language: string;
  processingMode: ProcessingMode;
  testStatus: FileFacts["testStatus"];
  packageRoot?: string;
  labels: string[];
  reviewPriority: ReviewPriority;
  changedLines: number;
  hunkCount: number;
  degraded?: { reason: string };
  hunks: DossierHunkEntry[];
};

export type DossierDirectoryRollup = {
  root: string;
  fileCount: number;
  hunkCount: number;
  changedLines: number;
  languages: string[];
  labels: string[];
  maxReviewPriority: ReviewPriority;
  testFileCount: number;
  representativePaths: string[];
};

export type DossierHunkIndexEntry = {
  path: string;
  oldPath?: string;
  language: string;
  hunkIds: string[];
};

export type DossierCompaction = {
  level: "full" | "compacted" | "chunked";
  omitted: Array<{ what: string; count: number; reason: string }>;
  chunkCount?: number;
  chunkIndex?: number;
  chunkRoot?: string;
};

export type PlannerDossier = {
  runId: string;
  requesterDescription?: string;
  mode: ReviewMode;
  // The single review mode keeps the planner input measured as "normal" in
  // the plan 128 campaign; changing this label is a prompt change.
  depth: "normal";
  target: {
    baseRef?: string;
    headRef?: string;
    headSha?: string;
    mergeBase?: string;
  };
  pr?: {
    title: string;
    body: string;
    url: string;
    baseRefName: string;
    headRefName: string;
  };
  commits: Array<{ sha: string; title: string; body: string }>;
  intentSignals?: IntentSignals;
  policyFilesChanged: string[];
  hunkIndex: DossierHunkIndexEntry[];
  files: DossierFileEntry[];
  directories: DossierDirectoryRollup[];
  filterSummary: {
    keptFiles: number;
    skippedFiles: number;
    skipped: Array<{ path: string; reason: string }>;
  };
  lenses: Array<{ id: string; summary: string }>;
  totals: {
    files: number;
    keptFiles: number;
    hunks: number;
    addedLines: number;
    deletedLines: number;
  };
  compaction: DossierCompaction;
};

export type SearchResult = {
  excerpt?: boolean;
  excerptStartColumn?: number;
  path: string;
  line: number;
  column?: number;
  matchText: string;
  contextBefore?: string[];
  contextAfter?: string[];
  enclosingSymbol?: SymbolRef;
};

export type ConfigWarning = {
  source: ConfigSource;
  key: string;
  message: string;
};

export type LogEvent = {
  timestamp: string;
  level: LogLevel;
  runId: string;
  stage: ReviewStage | 0;
  event: string;
  message: string;
  workerId?: string;
  packetId?: string;
  hunkId?: string;
  path?: string;
  candidateId?: string;
  findingId?: string;
  toolName?: string;
  lensId?: string;
  data?: Record<string, unknown>;
};

export interface Logger {
  debug(event: Omit<LogEvent, "timestamp" | "level">): void;
  info(event: Omit<LogEvent, "timestamp" | "level">): void;
  warn(event: Omit<LogEvent, "timestamp" | "level">): void;
  error(event: Omit<LogEvent, "timestamp" | "level">): void;
}

export type TelemetryEvent = {
  runId: string;
  eventId: string;
  timestamp: string;
  stage: ReviewStage | 0;
  level: LogLevel;
  message: string;
  file?: string;
  lineRange?: [number, number];
  packetId?: string;
  lensId?: string;
  workerId?: string;
  durationMs?: number;
  cacheStatus?: "hit" | "miss" | "disabled" | "write";
  data?: Record<string, unknown>;
};

export type ToolCallRecord = {
  runId: string;
  toolCallId: string;
  timestamp: string;
  stage: ReviewStage;
  initiator: "model" | "harness";
  workerId?: string;
  packetId?: string;
  candidateId?: string;
  modelCallId?: string;
  tool: string;
  deliveredRanges?: DeliveredSourceRange[];
  /** Redacted, bounded argument text from a rejected model invocation; may be a truncated excerpt. */
  rawArguments?: string;
  rawArgumentsTruncated?: boolean;
  rawArgumentsSource?: "tool_call" | "parse_error";
  args: {
    name?: string;
    scope?: string;
    path?: string;
    packetId?: string;
    hunkId?: string;
    context?: "function";
    symbolName?: string;
    line?: number;
    startLine?: number;
    endLine?: number;
    query?: string;
    mode?: string;
    pathGlob?: string;
    maxResults?: number;
    glob?: string;
    source?: string;
    contextMode?: string;
    cursor?: string;
  };
  backend?: ToolBackend;
  precision?: ToolPrecision;
  engine?: "git-grep";
  degraded: boolean;
  degradationReason?: string;
  truncated?: boolean;
  omittedCount?: number;
  omittedCountIsLowerBound?: boolean;
  discoveryLimited?: boolean;
  searchDelivery?: SearchDelivery;
  pathListDelivery?: PathListDelivery;
  lookupStatus?: ToolResultMeta["lookupStatus"];
  lookupNote?: ToolResultMeta["lookupNote"];
  unparsedCandidatePaths?: ToolResultMeta["unparsedCandidatePaths"];
  incompleteCandidatePaths?: ToolResultMeta["incompleteCandidatePaths"];
  candidateScans?: ToolResultMeta["candidateScans"];
  usageDelivery?: ToolResultMeta["usageDelivery"];
  deliveryStatus?: ToolResultMeta["deliveryStatus"];
  totalLines?: number;
  deliveredLineRange?: ToolResultMeta["deliveredLineRange"];
  recovery?: ToolResultMeta["recovery"];
  budgetState?: ToolBudgetState;
  cacheStatus?: "hit" | "miss" | "disabled" | "write";
  backendExecuted?: boolean;
  cacheHitKind?: "stored" | "inflight";
  cacheEvictedEntries?: number;
  resultCount?: number;
  resultChars: number;
  durationMs: number;
  status: "ok" | "error" | "rejected" | "skipped";
  errorCode?: import("./util/errors.js").CodegenieErrorCode;
};

export type RepositoryToolCallContext = {
  stage: ReviewStage;
  initiator: "model" | "harness";
  record?: boolean;
  workerId?: string;
  packetId?: string;
  candidateId?: string;
  modelCallId?: string;
};

export type RunOutcomeStatus = "completed_full" | "completed_partial" | "failed";

export type BudgetStopReason =
  | "runtime_reserved_tail"
  | "max_model_calls"
  | "max_budget_tokens"
  | "hard_timeout";

export type BudgetExtension = {
  reason: "max_budget_tokens" | "runtime_reserved_tail";
  factor: number;
  plannedPackets: number;
  completedPackets: number;
  maxBudgetTokens?: number;
  maxModelCalls?: number;
  maxTimeMs: number;
};

export type BudgetStop = {
  reason: BudgetStopReason;
  stage: ReviewStage | 0;
  elapsedMs: number;
  timeoutMs: number;
  hardTimeoutMs: number;
  remainingRuntimeMs: number;
  reservedTailRuntimeMs: number;
  modelCalls: number;
  inFlightModelCalls: number;
  projectedModelCalls: number;
  maxModelCalls?: number;
  remainingModelCalls?: number;
  reservedModelCalls?: number;
  totalTokens: number;
  inFlightTokens: number;
  projectedTokens: number;
  maxBudgetTokens?: number;
  remainingTokens?: number;
  reservedTokens?: number;
};

export type BudgetUsageByStage = {
  stage: ReviewStage;
  modelCalls: number;
  totalTokens: number;
};

export type BudgetLimitEvent = {
  stage: ReviewStage | 0;
  reason: BudgetStopReason;
  elapsedMs: number;
  kind: "runtime" | "model_calls" | "tokens";
  actual: number;
  limit: number;
  totalTokens: number;
  modelCalls: number;
  afterDispatchedCall: boolean;
};

export type ContextPressureSummary = {
  toolBudgetRejections: number;
  toolBudgetRejectionsByStage: Partial<Record<ReviewStage, number>>;
  toolBudgetExtensions?: {
    granted: number;
    denied: number;
    resultChars: number;
    grantedByStage: Partial<Record<ReviewStage, number>>;
    deniedByStage: Partial<Record<ReviewStage, number>>;
  };
  degradedToolResults: number;
  degradedToolResultsByStage: Partial<Record<ReviewStage, number>>;
  degradedHunks: number;
  rejectionReasons: Array<{ reason: string; count: number }>;
  unresolvedNotes: {
    emitted: number;
    omitted: number;
  };
};

export type BudgetSummary = {
  completeness: "complete" | "partial";
  partialReasons: string[];
  multiplier: number;
  extension?: BudgetExtension;
  configured: {
    timeoutMs: number;
    maxModelCalls?: number;
    maxBudgetTokens?: number;
  };
  effective: {
    timeoutMs: number;
    maxModelCalls?: number;
    maxBudgetTokens?: number;
  };
  usage: {
    modelCalls: number;
    totalTokens: number;
    costUSD?: number;
    costSource?: "billed" | "estimate";
    /** Complete display-only estimate; never used for cap accounting. */
    displayCostUSD?: number;
    unknownCostCalls?: number;
    byStage: BudgetUsageByStage[];
  };
  overruns: BudgetLimitEvent[];
  dispatchBlocks: BudgetLimitEvent[];
  contextPressure?: ContextPressureSummary;
};

export type RunOutcome = {
  status: RunOutcomeStatus;
  errorCode?: import("./util/errors.js").CodegenieErrorCode;
  exitCode: number;
  budgetStop?: BudgetStop;
  failure?: ReviewDiagnostic;
};
