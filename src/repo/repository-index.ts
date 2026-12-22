import { traceDependents } from "./dependents.js";
import { DEFAULT_TRACE_DEPENDENTS } from "../config/schema.js";
import { effectiveConfiguredSkip } from "../git/file-classifier.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { isOrderedLineRange } from "../util/line-range.js";
import pLimit from "p-limit";
import type {
  CodegenieConfig,
  DiffFile,
  DiffHunk,
  DefinitionHit,
  FileFacts,
  FileOutline,
  HunkSymbolFacts,
  PacketContext,
  ParsedFile,
  RepositoryIndex,
  RepositoryTools,
  RepositoryToolsHost,
  RepositoryToolCallContext,
  ResolvedReviewInput,
  ReviewPacket,
  ReviewStage,
  SearchOptions,
  SearchPage,
  SearchPageOptions,
  PathListPage,
  SearchResult,
  SourceSelector,
  SymbolMentionOptions,
  SymbolLookupSourceSelector,
  SymbolInfo,
  SymbolRef,
  ToolBackend,
  ToolPrecision,
  ToolResultMeta,
  UnifiedDiff
} from "../types.js";
import { parseDiff } from "../git/diff-parser.js";
import type { InternalGitClient } from "../git/git-client.js";
import { createGitClient } from "../git/git-client.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import { CodegenieError } from "../util/errors.js";
import { escapeRegExp } from "../util/regex.js";
import { isProsePath } from "../util/path-roles.js";
import { containGlob, containPath } from "./path-guard.js";
import { DiffBlockRenderer } from "./diff-blocks.js";
import { ReadChangeService, type ReadChangeInput } from "./read-change.js";
import { LanguageAdapterRegistry, treeFromParsed, walkNamed, lineRange } from "./language-adapter.js";
import { findLikelyTestsForInput } from "./likely-tests.js";
import { assemblePacketContext, readOutline } from "./packet-context.js";
import { SearchBudgetError, searchDeliveryMeta, SearchService, type SearchEngine } from "./search.js";
import { DefinitionDirectoryBudgetError, makeDefinitionPage, type DefinitionPage, type DefinitionPageOptions } from "./definition-page.js";
import { SourceResolver } from "./source-resolver.js";
import { loadProjectRules } from "./project-rules.js";
import { findUsages as searchUsages, type UsagePage, type UsageSearchOptions } from "./usage-search.js";
import { readSourceFileMap } from "./source-file-map.js";
import { decodeToolCursor, encodeToolCursor, toolCursorBinding } from "./tool-cursor.js";
import { extractChangedSymbolFacts } from "./symbol-extraction.js";
import { extractStaticSignals } from "./static-signals.js";
import { TreeSitterService } from "./tree-sitter/tree-sitter-service.js";
import { declaredNames } from "./tree-sitter/go-adapter.js";

type BuildRepositoryIndexOptions = {
  git?: InternalGitClient;
  signal?: AbortSignal;
};

type DefinitionLookupOptions = {
  exactPath?: string | undefined;
  includeObjectMethods?: boolean | undefined;
  allowDirectoryScope?: boolean | undefined;
};

type ToolMeasurement<T> = {
  value: T;
  meta: ToolResultMeta;
  args?: ToolArgs;
  resultCount?: number;
  resultChars: number;
  engine?: SearchEngine;
};

type ToolArgs = {
  name?: string | undefined;
  scope?: string | undefined;
  cursor?: string | undefined;
  pathGlob?: string | undefined;
  path?: string | undefined;
  packetId?: string | undefined;
  symbolName?: string | undefined;
  line?: number | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
  query?: string | undefined;
  glob?: string | undefined;
  source?: string | undefined;
  contextMode?: string | undefined;
  maxResults?: number | undefined;
};

type RecordedToolArgs = {
  name?: string;
  scope?: string;
  cursor?: string;
  pathGlob?: string;
  path?: string;
  packetId?: string;
  symbolName?: string;
  line?: number;
  startLine?: number;
  endLine?: number;
  query?: string;
  glob?: string;
  source?: string;
  contextMode?: string;
  maxResults?: number;
};

const READ_RANGE_MAX_LINES = 400;
const READ_RANGE_MAX_CHARS = 16_000;
const SYMBOL_MAX_LINES = 250;
const SYMBOL_MAX_CHARS = 10_000;
const FIND_DEFINITION_MAX = 20;
const FIND_DEFINITION_CANDIDATES = 30;
const FIND_DEFINITION_MAX_CHARS = 16_000;
const FIND_DEFINITION_DISCOVERY_MATCHES = 300;
const LIST_FILES_MAX = 500;

export async function buildRepositoryIndex(
  resolved: ResolvedReviewInput,
  kept: DiffFile[],
  facts: FileFacts[],
  config: CodegenieConfig,
  telemetry: TelemetryRecorder,
  opts: BuildRepositoryIndexOptions = {}
): Promise<RepositoryIndex> {
  const startedAt = Date.now();
  telemetry.event({ stage: 4, level: "info", message: "stage_started", data: { name: "repository_index" } });
  const git = opts.git ?? createGitClient(resolved.repoRoot);
  const resolver = await SourceResolver.create(resolved, git);
  const parser = new TreeSitterService({ telemetry });
  const registry = new LanguageAdapterRegistry(parser);
  const diff = parseDiff(resolved.rawDiff);
  const progress = (phase: "symbols" | "static_signals") => (file: DiffFile, filesCompleted: number) => {
    telemetry.event({
      stage: 4, level: "debug", message: "repository_index_progress", file: file.path,
      data: { phase, filesCompleted, filesTotal: kept.length, elapsedMs: Date.now() - startedAt }
    });
  };
  const symbolFacts = await extractChangedSymbolFacts(resolver, registry, kept, facts, progress("symbols"));
  const staticSignals = await extractStaticSignals(resolver, registry, kept, facts, symbolFacts, telemetry, progress("static_signals"));
  const projectRules = config.review.verify ? await loadProjectRules(resolver, kept.map(file => file.path), telemetry, opts.signal) : undefined;
  const tools = new RepositoryToolsFacade({
    diff,
    resolver,
    registry,
    telemetry
  });
  telemetry.event({
    stage: 4,
    level: "info",
    message: "stage_completed",
    data: { symbolFacts: symbolFacts.length, staticSignals: staticSignals.length }
  });
  return {
    facts, symbolFacts, staticSignals, tools,
    ...(projectRules !== undefined ? { projectRules } : {}),
    ...((config.review.traceDependents ?? DEFAULT_TRACE_DEPENDENTS) === "leads" ? {
      traceDependents: (files: DiffFile[], signal?: AbortSignal) => {
        const changed = new Map(diff.files.map(file => [file.path, file]));
        const skipped = new Set(facts.filter(fact => fact.processingMode === "skip").map(fact => fact.path));
        return traceDependents({
          resolver, registry, files, symbolFacts, changedFiles: diff.files,
          skipsPath: path => skipped.has(path) || effectiveConfiguredSkip(changed.get(path) ?? { path }, config.classification.pathRules) !== undefined,
          ...(signal ? { signal } : {})
        });
      }
    } : {})
  };
}

export class RepositoryToolsFacade implements RepositoryToolsHost {
  private readonly diffBlocks: DiffBlockRenderer;
  private readonly changes: ReadChangeService;
  private readonly search: SearchService;
  private readonly limit = pLimit(8);
  private readonly definitionFileLists = new Map<"head" | "base", Promise<string[]>>();
  private readonly toolCallContext = new AsyncLocalStorage<RepositoryToolCallContext>();

  constructor(
    private readonly opts: {
      diff: UnifiedDiff;
      resolver: SourceResolver;
      registry: LanguageAdapterRegistry;
      telemetry: TelemetryRecorder;
    }
  ) {
    this.diffBlocks = new DiffBlockRenderer(opts.diff, opts.resolver);
    this.changes = new ReadChangeService(opts.diff, opts.resolver, opts.registry);
    this.search = new SearchService(opts.resolver, opts.registry, this.limit);
  }

  bindPackets(packets: ReviewPacket[]): void {
    this.diffBlocks.bindPackets(packets);
  }

  async withToolCallContext<T>(context: RepositoryToolCallContext, run: () => Promise<T>): Promise<T> {
    return this.toolCallContext.run(context, run);
  }

  async buildPacketContext(
    file: DiffFile,
    hunks: DiffHunk[],
    symbolFacts: HunkSymbolFacts[]
  ): Promise<{ context: PacketContext; outline?: FileOutline; relevantTests: SymbolInfo[]; degradation?: string }> {
    return this.measure(
      "build_packet_context",
      { path: file.path },
      6,
      async () => {
        const value = await assemblePacketContext(this.opts.resolver, this.opts.registry, file, hunks, symbolFacts);
        const textMode = value.degradation !== undefined || this.opts.registry.forPath(file.path).id === "generic";
        return {
          value,
          meta: {
            backend: textMode ? "text" : "tree-sitter",
            precision: textMode ? "heuristic" : "syntactic",
            degraded: value.degradation !== undefined,
            ...(value.degradation !== undefined ? { degradationReason: value.degradation } : {})
          },
          resultCount: value.relevantTests.length,
          resultChars: JSON.stringify(value).length
        };
      }
    );
  }

  async readRange(
    filePath: string,
    startLine: number,
    endLine: number,
    source: SourceSelector = { kind: "head" }
  ): Promise<{ text: string; meta: ToolResultMeta }> {
    return this.measure(
      "read_range",
      { path: filePath, startLine, endLine, source: source.kind },
      7,
      async () => {
        if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || startLine > endLine) {
          throw new CodegenieError("invalid_args", "read_range requires both startLine and endLine as integers with 1 <= startLine <= endLine; use search_files to locate the desired range");
        }
        const path = containPath(this.opts.resolver.repoRoot, filePath, this.guardTelemetry("read_range"));
        const content = await this.limit(() => this.opts.resolver.readFile(path, source));
        if (!content) {
          const meta: ToolResultMeta = {
            ...degradedMeta("text", "exact", "file missing at selected revision"),
            requestedSource: source.kind, sourceUsed: source.kind,
            lookupStatus: "file_missing",
            deliveryStatus: "empty"
          };
          return { value: { text: "", meta }, meta, args: { path, startLine, endLine, source: source.kind }, resultChars: 0 };
        }
        const lines = content.content.length === 0 ? [] : content.content.split(/\n/u);
        const terminalNewline = content.content.endsWith("\n");
        const totalLines = lines.length - Number(terminalNewline);
        const requestedEnd = Math.min(endLine, totalLines);
        const cappedEnd = Math.min(requestedEnd, startLine + READ_RANGE_MAX_LINES - 1);
        const records: string[] = [];
        let chars = 0;
        for (let index = startLine - 1; index < cappedEnd; index++) {
          const line = lines[index]!;
          const added = line.length + Number(records.length > 0);
          if (chars + added > READ_RANGE_MAX_CHARS) break;
          records.push(line);
          chars += added;
        }
        const deliveredEnd = startLine + records.length - 1;
        const omittedLines = Math.max(0, requestedEnd - deliveredEnd);
        const refused = omittedLines > 0 && records.length === 0;
        const oversizedLine = omittedLines > 0 && (lines[deliveredEnd]?.length ?? 0) > READ_RANGE_MAX_CHARS
          ? deliveredEnd + 1 : undefined;
        // Preserve the legacy trailing separator without counting it as another source line.
        const keepTerminalNewline = terminalNewline && endLine > totalLines && deliveredEnd === totalLines &&
          records.length > 0 && records.length < READ_RANGE_MAX_LINES && chars < READ_RANGE_MAX_CHARS;
        const text = records.join("\n") + (keepTerminalNewline ? "\n" : "");
        const meta: ToolResultMeta = {
          backend: "text",
          precision: "exact",
          requestedSource: source.kind, sourceUsed: source.kind,
          degraded: false,
          lookupStatus: "found",
          deliveryStatus: refused ? "budget_rejected" : omittedLines > 0 ? "truncated" : records.length === 0 ? "empty" : "full",
          requestedRange: { path, startLine, endLine },
          totalLines,
          ...(records.length > 0 ? { deliveredLineRange: [startLine, deliveredEnd] } : {}),
          ...(oversizedLine !== undefined ? {
            oversizedRanges: [{ path, side: source.kind, lineRange: [oversizedLine, oversizedLine] }],
            ...(oversizedLine < totalLines ? { recovery: {
              tool: "read_range", path, source: source.kind, startLine: oversizedLine + 1, endLine: Math.max(oversizedLine + 1, requestedEnd),
              reason: "continue after the explicitly omitted oversized line"
            } } : {})
          } : {}),
          ...(omittedLines > 0 ? {
            truncated: true,
            omittedCount: omittedLines,
            degradationReason: deliveredEnd < cappedEnd ? "source_character_limit" : "source_line_limit"
          } : {})
        };
        return { value: { text, meta }, meta, args: { path, startLine, endLine, source: source.kind }, resultChars: text.length };
      }
    );
  }

  readSourceFileMap(path: string, source?: SourceSelector, cursor?: string): ReturnType<typeof readSourceFileMap> {
    return this.limit(() => readSourceFileMap(this.opts.resolver, this.opts.registry, path, source, cursor));
  }

  async readFileOutline(filePath: string, source: SourceSelector = { kind: "head" }): Promise<{ outline: FileOutline; meta: ToolResultMeta }> {
    return this.measure(
      "read_file_outline",
      { path: filePath, source: source.kind },
      7,
      async () => {
        const path = containPath(this.opts.resolver.repoRoot, filePath, this.guardTelemetry("read_file_outline"));
        const result = await this.limit(() => readOutline(this.opts.resolver, this.opts.registry, path, source));
        const end = result.totalLines;
        const next = result.nextLine ?? 1;
        const meta: ToolResultMeta = {
          backend: result.parsed?.tree === undefined ? "text" : "tree-sitter",
          precision: result.parsed?.tree === undefined ? "heuristic" : "syntactic",
          degraded: result.degraded,
          requestedSource: source.kind, sourceUsed: source.kind,
          ...(end !== undefined ? { totalLines: end } : {}),
          ...(result.fileMissing ? { lookupStatus: "file_missing" as const, deliveryStatus: "empty" as const } : {}),
          ...(result.outline.sourceText && !result.truncated && (source.kind === "head" || source.kind === "base")
            ? { lookupStatus: "found" as const, deliveryStatus: "full" as const, sourceUsed: source.kind } : {}),
          ...(result.degradationReason !== undefined ? { degradationReason: result.degradationReason } : {}),
          ...(result.truncated ? { truncated: true, omittedCount: result.omittedCount ?? 0, deliveryStatus: "truncated" as const,
            degradationReason: result.degradationReason ?? "outline_result_limit",
            ...(end !== undefined && end >= next ? { recovery: {
              tool: "read_range" as const, path, source: source.kind, startLine: next, endLine: Math.min(next + 79, end),
              reason: "first source position affected by the outline limit"
            } } : {})
          } : {})
        };
        return {
          value: { outline: result.outline, meta },
          meta,
          args: { path, source: source.kind },
          resultCount: result.outline.topLevelSymbols.length + result.outline.testSymbols.length,
          resultChars: JSON.stringify(result.outline).length
        };
      }
    );
  }

  async readSymbol(
    filePath: string,
    selector: { symbolName?: string; line?: number },
    source: SymbolLookupSourceSelector = { kind: "head" }
  ): Promise<{ text?: string; symbol?: SymbolInfo; meta: ToolResultMeta }> {
    return this.measure(
      "read_symbol",
      { path: filePath, symbolName: selector.symbolName, line: selector.line, source: source.kind },
      7,
      async () => {
        if ((selector.symbolName === undefined) === (selector.line === undefined)) {
          throw new CodegenieError("invalid_args", "readSymbol requires exactly one selector");
        }
        const path = containPath(this.opts.resolver.repoRoot, filePath, this.guardTelemetry("read_symbol"));
        if (source.kind !== "auto") {
          return this.readSymbolAtSource(path, selector, source, source.kind);
        }
        const head = await this.readSymbolAtSource(path, selector, { kind: "head" }, "auto");
        if (head.resultCount && head.resultCount > 0) {
          return withSourceMeta(head, "auto", "head", false, false);
        }
        const base = await this.readSymbolAtSource(path, selector, { kind: "base" }, "auto");
        if (base.resultCount && base.resultCount > 0) {
          return withSourceMeta(base, "auto", "base", true, true);
        }
        return withSourceMeta(base, "auto", "base", true, false);
      }
    );
  }

  private async readSymbolAtSource(
    path: string,
    selector: { symbolName?: string; line?: number },
    source: SourceSelector,
    requestedSource: "head" | "base" | "auto"
  ): Promise<ToolMeasurement<{ text?: string; symbol?: SymbolInfo; meta: ToolResultMeta }>> {
    const content = await this.limit(() => this.opts.resolver.readFile(path, source));
    if (!content) {
      const meta = {
        ...degradedMeta("text", "text", "file missing at selected revision"),
        lookupStatus: "file_missing" as const,
        deliveryStatus: "empty" as const,
        requestedSource,
        sourceUsed: source.kind
      };
      return { value: { meta }, meta, args: { path, symbolName: selector.symbolName, line: selector.line, source: requestedSource }, resultChars: 0 };
    }
    const adapter = this.opts.registry.forPath(path);
    const parsed = await adapter.parse({
      path,
      language: this.opts.registry.languageForPath(path),
      content: content.content,
      source,
      contentSha: content.contentSha
    });
    if (parsed.tree !== undefined) {
      const symbols = adapter.listSymbols(parsed);
      const matches =
        selector.line !== undefined
          ? [adapter.getEnclosingSymbol(parsed, selector.line)].filter((symbol): symbol is SymbolInfo => symbol !== undefined)
          : symbols.filter((symbol) => symbolMatches(symbol, selector.symbolName ?? ""));
      const symbol = matches[0];
      const symbolSnippet = symbol ? definitionSourceSnippet(content.content, symbol.lineRange, SYMBOL_MAX_LINES, SYMBOL_MAX_CHARS) : undefined;
      const meta: ToolResultMeta = {
        backend: "tree-sitter",
        precision: "syntactic",
        degraded: symbol === undefined,
        lookupStatus: symbol === undefined ? "not_found" : matches.length > 1 ? "ambiguous" : "found",
        deliveryStatus: symbol === undefined ? "empty" : symbolSnippet?.truncated ? "truncated" : "full",
        requestedSource,
        sourceUsed: source.kind,
        ...(symbol === undefined ? { degradationReason: "symbol not found" } : {}),
        ...(matches.length > 1 ? { truncated: true, omittedCount: matches.length - 1, lookupNote: "More candidates: use find_definition." } : {}),
        ...(symbol && symbolSnippet ? { totalLines: symbolSnippet.totalLines,
          requestedRange: { path, startLine: symbol.lineRange[0], endLine: symbol.lineRange[1] },
          ...(symbolSnippet.deliveredLineRange ? { deliveredLineRange: symbolSnippet.deliveredLineRange } : {}) } : {})
      };
      if (symbol !== undefined && symbolSnippet?.truncated) {
        meta.truncated = true;
        meta.omittedCount = (meta.omittedCount ?? 0) + symbolSnippet.omittedCount;
        meta.recovery = recoveryReadRange(path, [symbolSnippet.nextLine!, symbol.lineRange[1]], source, "read the remaining symbol lines");
        meta.degradationReason = "source_line_or_character_limit";
        if (!symbolSnippet.deliveredLineRange) meta.deliveryStatus = "budget_rejected";
      }
      const text = symbolSnippet?.text;
      return {
        value: { ...(text !== undefined ? { text } : {}), ...(symbol !== undefined ? { symbol } : {}), meta },
        meta,
        args: { path, symbolName: selector.symbolName, line: selector.line, source: requestedSource },
        resultCount: symbol ? 1 : 0,
        resultChars: text?.length ?? 0
      };
    }
    const fallback = fallbackSymbolText(content.content, selector);
    const meta: ToolResultMeta = {
      backend: "text",
      precision: "text",
      degraded: adapter.id !== "generic",
      ...(adapter.id !== "generic" ? { degradationReason: "tree-sitter unavailable; returned text window" } : {}),
      lookupStatus: fallback === undefined ? "not_found" : "found",
      deliveryStatus: fallback === undefined ? "empty" : fallback.truncated ? "truncated" : "full",
      requestedSource,
      sourceUsed: source.kind,
      ...(fallback ? { totalLines: fallback.totalLines, requestedRange: { path, startLine: fallback.range[0], endLine: fallback.range[1] },
        lookupNote: "Unverified text window; use find_definition for a verified declaration.",
        ...(fallback.deliveredLineRange ? { deliveredLineRange: fallback.deliveredLineRange } : {}) } : {})
    };
    if (fallback?.truncated) {
      meta.truncated = true;
      meta.omittedCount = fallback.omittedCount;
      meta.recovery = recoveryReadRange(path, [fallback.nextLine!, fallback.range[1]], source, "read the remaining text window");
      if (!fallback.deliveredLineRange) meta.deliveryStatus = "budget_rejected";
    }
    return {
      value: { ...(fallback !== undefined ? { text: fallback.text } : {}), meta },
      meta,
      args: { path, symbolName: selector.symbolName, line: selector.line, source: requestedSource },
      resultCount: fallback === undefined ? 0 : 1,
      resultChars: fallback?.text.length ?? 0
    };
  }

  async readDiffBlocks(input: { packetId?: string; path?: string }): ReturnType<RepositoryTools["readDiffBlocks"]> {
    return this.measure(
      "read_diff_blocks",
      input,
      7,
      async () => {
        if ((input.path === undefined) === (input.packetId === undefined)) {
          throw new CodegenieError("invalid_args", "readDiffBlocks requires exactly one selector");
        }
        const normalizedInput =
          input.path !== undefined
            ? { path: containPath(this.opts.resolver.repoRoot, input.path, this.guardTelemetry("read_diff_blocks")) }
            : input;
        const value = await this.diffBlocks.read(normalizedInput);
        return {
          value,
          meta: value.meta,
          args: normalizedInput,
          resultCount: value.blocks.length,
          resultChars: value.blocks.join("\n").length
        };
      }
    );
  }

  readChange(input: ReadChangeInput, currentHunks?: readonly string[]) {
    const path = input.path === undefined ? undefined : containPath(this.opts.resolver.repoRoot, input.path, this.guardTelemetry("read_change"));
    return this.changes.read(path === undefined ? input : { ...input, path }, currentHunks);
  }

  readChangePromptDirectory(currentHunks: readonly string[], canContinue: boolean): string {
    return this.changes.promptDirectory(currentHunks, canContinue);
  }

  async findDefinition(
    symbolName: string,
    options: DefinitionLookupOptions & { pathGlob?: string; source?: SymbolLookupSourceSelector } = {}
  ): Promise<{ definitions: DefinitionHit[]; meta: ToolResultMeta }> {
    return this.measure(
      "find_definition",
      { symbolName, glob: options.pathGlob, path: options.exactPath, source: options.source?.kind },
      7,
      async () => {
        if (symbolName.length === 0) {
          throw new CodegenieError("invalid_args", "symbolName must be non-empty");
        }
        if (options.pathGlob !== undefined && options.exactPath !== undefined) throw new CodegenieError("invalid_args", "Choose a pathGlob or exactPath, not both.");
        const exactPath = options.exactPath === undefined ? undefined : containPath(this.opts.resolver.repoRoot, options.exactPath, this.guardTelemetry("find_definition"));
        const pathGlob =
          options.pathGlob === undefined
            ? undefined
            : containGlob(this.opts.resolver.repoRoot, options.pathGlob, this.guardTelemetry("find_definition"));
        const requestedSource = options.source?.kind ?? "head";
        const lookupOptions = { ...options, exactPath };
        if (requestedSource !== "auto") {
          const exactSource: SourceSelector = requestedSource === "base" ? { kind: "base" } : { kind: "head" };
          return this.findDefinitionAtSource(symbolName, pathGlob, exactSource, requestedSource, lookupOptions);
        }
        const head = await this.findDefinitionAtSource(symbolName, pathGlob, { kind: "head" }, "auto", lookupOptions);
        if (head.resultCount && head.resultCount > 0 && !["unavailable", "incomplete"].includes(head.meta.lookupStatus ?? "")) {
          return withSourceMeta(head, "auto", "head", false, false);
        }
        const base = await this.findDefinitionAtSource(symbolName, pathGlob, { kind: "base" }, "auto", lookupOptions);
        const candidateScans = {
          head: { unparsedCandidatePaths: head.meta.unparsedCandidatePaths ?? [], incompleteCandidatePaths: head.meta.incompleteCandidatePaths ?? [] },
          base: { unparsedCandidatePaths: base.meta.unparsedCandidatePaths ?? [], incompleteCandidatePaths: base.meta.incompleteCandidatePaths ?? [] }
        };
        const withScans = <T extends { meta: ToolResultMeta }>(measurement: ToolMeasurement<T>): ToolMeasurement<T> => {
          const meta = { ...measurement.meta, candidateScans };
          return { ...measurement, meta, value: { ...measurement.value, meta } };
        };
        if (base.resultCount && base.resultCount > 0 && !["unavailable", "incomplete"].includes(base.meta.lookupStatus ?? "")) {
          return withScans(withSourceMeta(base, "auto", "base", true, head.meta.lookupStatus === "not_found"));
        }
        if (head.meta.lookupStatus === "incomplete") return withScans(withSourceMeta(head, "auto", "head", false, false));
        if (base.meta.lookupStatus === "incomplete") return withScans(withSourceMeta(base, "auto", "base", true, false));
        // An empty scoped head search is more informative than a missing base
        // path or an exact base file with no matching declaration.
        if (head.meta.definitionScope && !base.meta.definitionScope &&
          (base.meta.lookupStatus === "file_missing" || base.meta.lookupStatus === "not_found")) {
          return withScans(withSourceMeta(head, "auto", "head", false, false));
        }
        if (head.meta.lookupStatus === "unavailable") return withScans(withSourceMeta(head, "auto", "head", false, false));
        return withScans(withSourceMeta(base, "auto", "base", true, false));
      }
    );
  }

  async readDefinitionPage(name: string, options: DefinitionPageOptions = {}): Promise<DefinitionPage> {
    const path = options.path === undefined ? undefined : containPath(this.opts.resolver.repoRoot, options.path, this.guardTelemetry("read_definition"));
    const normalized = { ...options, ...(path !== undefined ? { path } : {}) };
    const result = await this.findDefinition(name, { exactPath: path, includeObjectMethods: true, allowDirectoryScope: true,
      ...(options.source !== undefined ? { source: options.source } : {}) });
    return makeDefinitionPage(name, normalized, result, this.opts.resolver.binding);
  }

  private async definitionDirectoryPaths(directory: string, source: SourceSelector): Promise<string[]> {
    let pending = this.definitionFileLists.get(source.kind);
    if (!pending) {
      pending = this.limit(() => this.opts.resolver.listFiles(undefined, source));
      this.definitionFileLists.set(source.kind, pending);
      void pending.catch(() => {
        if (this.definitionFileLists.get(source.kind) === pending) this.definitionFileLists.delete(source.kind);
      });
    }
    const prefix = `${directory}/`;
    return (await pending).filter(file => file.startsWith(prefix));
  }

  private async findDefinitionAtSource(
    symbolName: string,
    pathGlob: string | undefined,
    source: SourceSelector,
    requestedSource: "head" | "base" | "auto",
    options: DefinitionLookupOptions
  ): Promise<ToolMeasurement<{ definitions: DefinitionHit[]; meta: ToolResultMeta }>> {
    let { exactPath } = options;
    const { includeObjectMethods = false, allowDirectoryScope } = options;
    let definitionScope: ToolResultMeta["definitionScope"];
    let scopedPaths: string[] | undefined;
    const requestedPath = exactPath;
    if (requestedPath !== undefined && !(await this.limit(() => this.opts.resolver.readFile(requestedPath, source)))) {
      if (allowDirectoryScope) scopedPaths = await this.definitionDirectoryPaths(requestedPath, source);
      if (!scopedPaths?.length) {
        const meta: ToolResultMeta = { backend: "text", precision: "text", degraded: false,
          lookupStatus: "file_missing", deliveryStatus: "empty", requestedSource, sourceUsed: source.kind,
          unparsedCandidatePaths: [], incompleteCandidatePaths: [] };
        return { value: { definitions: [], meta }, meta, args: { symbolName, path: requestedPath, source: requestedSource }, resultCount: 0, resultChars: 0 };
      }
      // This glob describes the scope. Git searches the pinned literal paths
      // above, so even a directory name with pattern syntax cannot widen it.
      const glob = containGlob(this.opts.resolver.repoRoot,
        `${requestedPath.replace(/[*?\[\]{}()!+@|"$]/gu, char => `[${char}]`)}/**`,
        this.guardTelemetry("read_definition"));
      definitionScope = { directory: requestedPath, glob };
      exactPath = undefined;
    }
    const discoveryName = bareIdentifierForDiscovery(symbolName);
    const grepOptions = {
      source,
      maxResults: FIND_DEFINITION_DISCOVERY_MATCHES + 1,
      fixedString: true,
      word: true,
      ...(scopedPaths !== undefined ? { paths: scopedPaths } : pathGlob !== undefined ? { glob: pathGlob } : {})
    };
    // A named file is already the complete discovery scope; parse it directly,
    // including when the requested name does not appear in its source.
    const discoveryMatches = exactPath !== undefined ? [{ path: exactPath, line: 1, matchText: "" }]
      : await this.limit(() => this.opts.resolver.grep(discoveryName, grepOptions)).catch((error: unknown) => {
        if (definitionScope && error instanceof CodegenieError && error.code === "budget_exhausted") {
          throw new DefinitionDirectoryBudgetError(definitionScope, error);
        }
        throw error;
      });
    const matches = discoveryMatches.slice(0, FIND_DEFINITION_DISCOVERY_MATCHES);
    const omittedDiscoveryMatches = Math.max(0, discoveryMatches.length - matches.length);
    const allCandidatePaths = [...new Set(matches.map((match) => match.path))];
    const candidatePaths = allCandidatePaths.slice(0, FIND_DEFINITION_CANDIDATES);
    const omittedCandidatePaths = Math.max(0, allCandidatePaths.length - candidatePaths.length);
    // A named file can page beyond the global discovery cap. Keep an explicit
    // larger safety bound for pathological files, with the usual omission note.
    const maxDefinitions = exactPath === undefined ? FIND_DEFINITION_MAX : 200;
    const definitions: DefinitionHit[] = [];
    const objectMembers: Array<{ symbol: SymbolInfo; content: string }> = [];
    let objectMemberCount = 0;
    let fallbackCount = 0;
    let syntaxFallbacks = 0;
    const unparsedMentionPaths: string[] = [];
    const unparsedCandidatePaths: string[] = [];
    const incompleteParsePaths: string[] = [];
    const parseErrorPaths: string[] = [];
    let omittedByTruncation = 0;
    let omittedByDefinitionCap = 0;
    let firstOmittedSymbol: SymbolInfo | undefined;
    let processedCandidates = 0;
    for (const candidate of candidatePaths) {
      if (definitions.length >= maxDefinitions) {
        break;
      }
      processedCandidates += 1;
      const candidateData = await this.limit(async () => {
        const content = await this.opts.resolver.readFile(candidate, source);
        if (!content) {
          return undefined;
        }
        const adapter = this.opts.registry.forPath(candidate);
        const parsed = await adapter.parse({
          path: candidate,
          language: this.opts.registry.languageForPath(candidate),
          content: content.content,
          source,
          contentSha: content.contentSha
        });
        return { content, adapter, parsed };
      });
      if (!candidateData) {
        continue;
      }
      const { content, adapter, parsed } = candidateData;
      if (parsed.tree !== undefined) {
        if (parsed.hasErrors) parseErrorPaths.push(candidate);
        const matchingSymbols = adapter.listSymbols(parsed).filter((symbol) => symbolMatches(symbol, symbolName));
        for (const symbol of nestedDefinitionSymbols(parsed, symbolName, includeObjectMethods)) {
          if (symbol.nativeKind === "object method") {
            objectMemberCount += 1;
            if (objectMembers.length <= maxDefinitions) objectMembers.push({ symbol, content: content.content });
            continue;
          }
          if (!matchingSymbols.some(existing => existing.name === symbol.name && existing.lineRange[0] === symbol.lineRange[0])) {
            matchingSymbols.push(symbol);
          }
        }
        if (matchingSymbols.length === 0 && !["typescript", "tsx", "javascript", "go"].includes(adapter.id)) {
          const declaration = fallbackDefinitionFromText(content.content, candidate, symbolName);
          if (declaration !== undefined) {
            fallbackCount += 1;
            syntaxFallbacks += 1;
            definitions.push(declaration);
            if (declaration.nextLine !== undefined) omittedByTruncation += Math.max(1, declaration.symbol.lineRange[1] - declaration.nextLine + 1);
          }
        }
        if (parsed.hasErrors && matchingSymbols.length === 0) incompleteParsePaths.push(candidate);
        for (let index = 0; index < matchingSymbols.length; index += 1) {
          if (definitions.length >= maxDefinitions) {
            omittedByDefinitionCap += matchingSymbols.length - index;
            firstOmittedSymbol ??= matchingSymbols[index];
            break;
          }
          const symbol = matchingSymbols[index];
          if (!symbol) {
            continue;
          }
          const definitionSnippet = definitionSourceSnippet(content.content, symbol.lineRange, SYMBOL_MAX_LINES, SYMBOL_MAX_CHARS);
          definitions.push({
            symbol,
            text: definitionSnippet.text,
            totalLines: definitionSnippet.totalLines,
            ...(definitionSnippet.deliveredLineRange ? { deliveredLineRange: definitionSnippet.deliveredLineRange } : {}),
            ...(definitionSnippet.nextLine !== undefined ? { nextLine: definitionSnippet.nextLine } : {})
          });
          if (definitionSnippet.truncated) {
            omittedByTruncation += definitionSnippet.omittedCount;
          }
        }
      } else {
        unparsedCandidatePaths.push(candidate);
        // Documentation may contain examples that look exactly like declarations;
        // they are mentions, not definitions in the reviewed program.
        const declaration = isProsePath(candidate) || /\.adoc$/iu.test(candidate)
          ? undefined : fallbackDefinitionFromText(content.content, candidate, symbolName);
        if (declaration) {
          fallbackCount += 1;
          if (adapter.id !== "generic") {
            syntaxFallbacks += 1;
          }
          definitions.push(declaration);
          if (declaration.nextLine !== undefined) omittedByTruncation += Math.max(1, declaration.symbol.lineRange[1] - declaration.nextLine + 1);
        } else {
          unparsedMentionPaths.push(candidate);
        }
      }
    }
    const existingVerified = definitions.some(hit => !isTextFallbackHit(hit));
    let objectFallbackUsed = false;
    if (!existingVerified && objectMembers.length > 0) {
      const available = Math.max(0, maxDefinitions - definitions.length);
      const objectHits = objectMembers.slice(0, available).map(({ symbol, content }) => {
        const snippet = definitionSourceSnippet(content, symbol.lineRange, SYMBOL_MAX_LINES, SYMBOL_MAX_CHARS);
        if (snippet.truncated) omittedByTruncation += snippet.omittedCount;
        return { symbol, text: snippet.text, totalLines: snippet.totalLines,
          ...(snippet.deliveredLineRange ? { deliveredLineRange: snippet.deliveredLineRange } : {}),
          ...(snippet.nextLine !== undefined ? { nextLine: snippet.nextLine } : {}) };
      });
      definitions.unshift(...objectHits);
      objectFallbackUsed = objectHits.length > 0;
      omittedByDefinitionCap += objectMemberCount - objectHits.length;
      firstOmittedSymbol ??= objectMembers[objectHits.length]?.symbol;
    }
    // When the definition cap is hit, omissions are remaining same-file
    // definition symbols plus unprocessed candidate files, not raw grep
    // line-match counts.
    const cappedAtMax = definitions.length >= maxDefinitions;
    const omittedByCap = cappedAtMax ? Math.max(0, candidatePaths.length - processedCandidates) : 0;
    const omittedBeforePacking = omittedByCap + omittedByDefinitionCap + omittedByTruncation + omittedCandidatePaths + omittedDiscoveryMatches;
    // The exact-path surface pages its locations and bodies independently; a
    // JSON serialization cap must not erase a declaration in the named file.
    const cappedDefinitions = exactPath !== undefined
      ? { definitions, omittedCount: omittedBeforePacking, omittedDefinitions: [] as DefinitionHit[] }
      : capDefinitionResultsTotal(definitions, omittedBeforePacking);
    // Preserve a verified location when JSON escaping alone would evict the
    // first object body. The omitted body remains resumable via read_range.
    if (objectFallbackUsed && !cappedDefinitions.definitions.some(hit => hit.symbol.nativeKind === "object method")) {
      const firstObject = cappedDefinitions.omittedDefinitions.find(hit => hit.symbol.nativeKind === "object method");
      if (firstObject) cappedDefinitions.definitions.unshift({ symbol: firstObject.symbol,
        ...(firstObject.totalLines !== undefined ? { totalLines: firstObject.totalLines } : {}),
        nextLine: firstObject.symbol.lineRange[0] });
    }
    const verifiedCount = cappedDefinitions.definitions.filter(hit => !isTextFallbackHit(hit)).length;
    const discoveryIncomplete = omittedByCap + omittedByDefinitionCap + omittedCandidatePaths + omittedDiscoveryMatches > 0
      && objectMemberCount === 0 && definitions.every(isTextFallbackHit);
    const definitionLookupStatus =
      discoveryIncomplete ? "incomplete" : cappedDefinitions.definitions.length === 0
        ? cappedDefinitions.omittedCount > 0 ? "ambiguous" : unparsedMentionPaths.length > 0 || incompleteParsePaths.length > 0 ? "unavailable" : "not_found"
        : verifiedCount === 0 ? "unavailable"
          : (objectFallbackUsed ? objectMemberCount : cappedDefinitions.definitions.length) > 1 ? "ambiguous" : "found";
    const definitionDeliveryStatus =
      cappedDefinitions.definitions.length === 0
        ? "empty"
        : cappedDefinitions.omittedCount > 0 ? "truncated" : "full";
    const singleDefinition = cappedDefinitions.definitions.length === 1 ? cappedDefinitions.definitions[0] : undefined;
    const omittedSymbol = cappedDefinitions.omittedDefinitions[0]?.symbol ?? firstOmittedSymbol;
    const omittedPath = candidatePaths[processedCandidates] ?? allCandidatePaths[FIND_DEFINITION_CANDIDATES];
    const omittedMatch = discoveryMatches.find(match => match.path === omittedPath) ?? discoveryMatches[FIND_DEFINITION_DISCOVERY_MATCHES];
    const definitionRecovery = singleDefinition?.nextLine !== undefined
      ? recoveryReadRange(singleDefinition.symbol.path, [singleDefinition.nextLine, singleDefinition.symbol.lineRange[1]], source, "read the first undelivered definition line")
      : omittedSymbol !== undefined
        ? recoveryReadRange(omittedSymbol.path, omittedSymbol.lineRange, source, "read the first omitted definition")
        : undefined;
    const lookupNotes: string[] = [];
    if (existingVerified && objectMemberCount > 0) {
      const locations = objectMembers.slice(0, FIND_DEFINITION_MAX).map(({ symbol }) => {
        const [startLine, endLine] = symbol.lineRange;
        return `${symbol.path}@${source.kind}:${startLine}-${endLine}: read_range(${JSON.stringify({
          path: symbol.path, startLine, endLine, source: { kind: source.kind }
        })})`;
      });
      const remaining = objectMemberCount - locations.length;
      lookupNotes.push(`Verified declarations are identified above; ${objectMemberCount} additional same-name object member(s) were observed. Use read_range to inspect: ${locations.join("; ")}${remaining ? `; ${remaining} more not listed` : ""}.`);
    }
    if (verifiedCount === 0 && (unparsedMentionPaths.length > 0 || incompleteParsePaths.length > 0)) {
      lookupNotes.push(exactPath !== undefined
        ? `Could not verify declarations in ${exactPath}: the file is unparsed or incompletely parsed; use read_range or find_symbol_mentions.`
        : `Not checked: ${matches.filter(match => unparsedMentionPaths.includes(match.path) || incompleteParsePaths.includes(match.path)).length} text mention(s) in ${[...unparsedMentionPaths, ...incompleteParsePaths].length} unparsed or incomplete file(s) (${[...unparsedMentionPaths, ...incompleteParsePaths].slice(0, 3).join(", ")}); use find_symbol_mentions.`);
    } else if (verifiedCount === 0 && cappedDefinitions.definitions.length > 0) {
      lookupNotes.push("Text declarations are unverified leads; inspect their source.");
    }
    if (verifiedCount > 0 && cappedDefinitions.omittedCount > 0 && omittedSymbol === undefined && omittedMatch !== undefined) {
      lookupNotes.push(`Candidate scan was bounded; first unexamined text occurrence: ${omittedMatch.path}:${omittedMatch.line}. Narrow pathGlob; this occurrence is not a verified definition.`);
    }
    if (verifiedCount === 0 && cappedDefinitions.omittedCount > 0 && omittedSymbol === undefined && omittedMatch !== undefined) {
      lookupNotes.push(`Candidate scan was bounded; first unexamined text occurrence: ${omittedMatch.path}@${source.kind}:${omittedMatch.line}. This occurrence is not a verified definition. Inspect it with read_range({"path":${JSON.stringify(omittedMatch.path)},"startLine":${omittedMatch.line},"endLine":${omittedMatch.line},"source":{"kind":"${source.kind}"}}).`);
    }
    const meta: ToolResultMeta = {
      backend: fallbackCount > 0 || cappedDefinitions.definitions.length === 0 ? "text" : "tree-sitter",
      precision: fallbackCount > 0 || cappedDefinitions.definitions.length === 0 ? "text" : "syntactic",
      degraded: syntaxFallbacks > 0,
      lookupStatus: definitionLookupStatus,
      deliveryStatus: definitionDeliveryStatus,
      requestedSource,
      sourceUsed: source.kind,
      unparsedCandidatePaths,
      incompleteCandidatePaths: parseErrorPaths,
      ...(lookupNotes.length ? { lookupNote: lookupNotes.join(" ") } : {}),
      ...(definitionScope ? { definitionScope } : {}),
      ...(syntaxFallbacks > 0 ? { degradationReason: `${syntaxFallbacks} definition candidate(s) used text fallback` } : {}),
      ...(definitionRecovery !== undefined ? { recovery: definitionRecovery } : {}),
      ...(cappedDefinitions.omittedCount > 0 ? { truncated: true, omittedCount: cappedDefinitions.omittedCount } : {})
    };
    return {
      value: { definitions: cappedDefinitions.definitions, meta },
      meta,
      args: { symbolName, glob: definitionScope?.glob ?? pathGlob, path: requestedPath, source: requestedSource },
      resultCount: cappedDefinitions.definitions.length,
      resultChars: JSON.stringify(cappedDefinitions.definitions).length
    };
  }

  async searchFilesPage(query: string, options?: SearchPageOptions): Promise<SearchPage> {
    return this.search.searchPage(query, options);
  }

  async searchFiles(query: string, options: SearchOptions = {}): Promise<{ results: SearchResult[]; meta: ToolResultMeta }> {
    return this.measure(
      "search_files",
      { query, glob: options.pathGlob, source: options.source?.kind, contextMode: options.contextMode, maxResults: options.maxResults },
      7,
      async () => {
        const normalizedOptions = this.normalizeSearchOptions(options, "search_files");
        const execution = await this.search.search(query, normalizedOptions);
        const meta = metaFromSearch(execution);
        return {
          value: { results: execution.results, meta },
          meta: execution.searchDelivery ? searchDeliveryMeta(meta, execution.searchDelivery) : meta,
          args: {
            query,
            glob: normalizedOptions.pathGlob,
            source: normalizedOptions.source?.kind,
            contextMode: normalizedOptions.contextMode,
            maxResults: normalizedOptions.maxResults
          },
          engine: execution.engine,
          resultCount: execution.results.length,
          resultChars: JSON.stringify(execution.results).length
        };
      }
    );
  }

  async findSymbolMentions(
    symbolName: string,
    options: SymbolMentionOptions = {}
  ): Promise<{ results: SearchResult[]; meta: ToolResultMeta; positioning?: { fileLengths: Record<string, number>; next?: { path: string; line: number } } }> {
    return this.measure(
      "find_symbol_mentions",
      {
        symbolName,
        glob: options.pathGlob,
        source: options.source?.kind,
        contextMode: options.contextMode,
        maxResults: options.maxResults
      },
      7,
      async () => {
        const normalizedOptions = this.normalizeSearchOptions(options, "find_symbol_mentions");
        const execution = await this.search.findSymbolMentions(symbolName, normalizedOptions);
        const meta = metaFromSearch(execution);
        const source = normalizedOptions.source ?? { kind: "head" as const };
        const fileLengths: Record<string, number> = {};
        for (const path of new Set(execution.results.map(result => result.path))) {
          const content = await this.limit(() => this.opts.resolver.readFile(path, source));
          if (!content) throw new CodegenieError("git_ref_missing", "A mention result could not be positioned in the pinned source.");
          fileLengths[path] = content.content ? content.content.split("\n").length - Number(content.content.endsWith("\n")) : 0;
        }
        return {
          value: { results: execution.results, meta, positioning: { fileLengths, ...(execution.mentionNext ? { next: execution.mentionNext } : {}) } },
          meta,
          args: {
            symbolName,
            glob: normalizedOptions.pathGlob,
            source: normalizedOptions.source?.kind,
            contextMode: normalizedOptions.contextMode,
            maxResults: normalizedOptions.maxResults
          },
          engine: execution.engine,
          resultCount: execution.results.length,
          resultChars: JSON.stringify(execution.results).length
        };
      }
    );
  }

  async findUsages(name: string, options: UsageSearchOptions = {}): Promise<{ page: UsagePage; meta: ToolResultMeta }> {
    return this.measure("find_usages", { name, source: options.source?.kind, scope: options.scope, pathGlob: options.pathGlob, cursor: options.cursor }, 7, async () => {
      const page = await searchUsages(this.opts.resolver, this.opts.registry, name, options);
      const meta: ToolResultMeta = { backend: page.filesParsed > 0 ? "tree-sitter" : "text",
        precision: page.textMatches.length ? "text" : "syntactic", degraded: page.omissions.length > 0,
        ...(page.omissions.length ? { degradationReason: "some candidate files could not be fully inspected" } : {}),
        sourceUsed: page.revision, requestedSource: page.revision,
        usageDelivery: { candidateFiles: page.candidateFiles, filesScanned: page.filesScanned, filesParsed: page.filesParsed,
          discoveredRows: page.entries.length, deliveredRows: page.entries.length, scanComplete: page.scanComplete, coverageComplete: page.coverageComplete,
          ...(page.stopReason ? { stopReason: page.stopReason } : {}) },
        lookupStatus: page.rows.length ? "found" : page.coverageComplete ? "not_found" : "unavailable",
        deliveryStatus: page.nextCursor ? "truncated" : page.entries.length ? "full" : "empty",
        ...(page.nextCursor ? { truncated: true, ...(page.omissions.length ? {} : { degradationReason: "usage_page_limit" }) } : {}) };
      return { value: { page, meta }, meta, engine: "git-grep", resultCount: page.entries.length, resultChars: JSON.stringify(page.entries).length };
    });
  }

  async findLikelyTests(
    input: { path?: string; symbol?: SymbolRef; source?: SourceSelector }
  ): Promise<{ tests: SymbolRef[]; meta: ToolResultMeta }> {
    return this.measure(
      "find_likely_tests",
      { path: input.path ?? input.symbol?.path, symbolName: input.symbol?.name, source: input.source?.kind },
      7,
      async () => {
        if (input.path === undefined && input.symbol === undefined) {
          throw new CodegenieError("invalid_args", "find_likely_tests requires at least one of path or symbol");
        }
        if (input.symbol !== undefined && !isOrderedLineRange(input.symbol.lineRange)) {
          throw new CodegenieError("invalid_args", "symbol.lineRange must be [startLine, endLine] with startLine <= endLine");
        }
        const normalizedInput = this.normalizeLikelyTestsInput(input);
        const result = await findLikelyTestsForInput(this.opts.resolver, this.opts.registry, normalizedInput);
        const firstOmitted = result.firstOmitted;
        const meta: ToolResultMeta = {
          backend: result.backend,
          precision: "heuristic",
          degraded: false,
          ...(result.truncated ? { truncated: true, omittedCount: result.omittedCount ?? 0,
            deliveryStatus: "truncated" as const, degradationReason: "test_result_limit" } : {}),
          ...(firstOmitted ? { recovery: {
            tool: "read_range" as const, path: firstOmitted.path, source: normalizedInput.source?.kind ?? "head",
            startLine: firstOmitted.lineRange[0], endLine: firstOmitted.lineRange[1], reason: "first omitted test reference"
          } } : {})
        };
        return {
          value: { tests: result.tests, meta },
          meta,
          args: {
            path: normalizedInput.path ?? normalizedInput.symbol?.path,
            symbolName: normalizedInput.symbol?.name,
            source: normalizedInput.source?.kind
          },
          resultCount: result.tests.length,
          resultChars: JSON.stringify(result.tests).length
        };
      }
    );
  }

  async listFilesPage(glob: string, cursor?: string): Promise<PathListPage> {
    const contained = containGlob(this.opts.resolver.repoRoot, glob, this.guardTelemetry("list_files"));
    const tree = this.opts.resolver.resolveSource();
    const binding = toolCursorBinding(["list_files", tree, contained]);
    const offset = cursor === undefined ? 0 : decodeToolCursor(cursor, binding);
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      throw new CodegenieError("invalid_args", "File listing cursor has an invalid path position.");
    }
    const paths = await this.opts.resolver.listFiles(contained);
    if (cursor !== undefined && offset >= paths.length) {
      throw new CodegenieError("invalid_args", "File listing cursor is outside the pinned listing.");
    }
    const end = Math.min(offset + LIST_FILES_MAX, paths.length);
    const rows = paths.slice(offset, end).map((path, index) => ({ path, cursor: encodeToolCursor(binding, offset + index) }));
    const omittedCount = paths.length - end;
    const meta: ToolResultMeta = {
      backend: "text", precision: "exact", degraded: false, sourceUsed: "head",
      deliveryStatus: omittedCount ? "truncated" : rows.length ? "full" : "empty",
      pathListDelivery: { deliveredCount: rows.length, backendOmittedCount: omittedCount, budgetOmittedCount: 0 },
      ...(omittedCount ? { truncated: true, omittedCount, degradationReason: "list_path_limit" } : {})
    };
    return { glob: contained, tree, totalPaths: paths.length, rows, meta,
      ...(omittedCount ? { next: { path: paths[end]!, cursor: encodeToolCursor(binding, end) } } : {}) };
  }

  async listFiles(glob: string): Promise<{ paths: string[]; meta: ToolResultMeta }> {
    return this.measure(
      "list_files",
      { glob },
      7,
      async () => {
        const contained = containGlob(this.opts.resolver.repoRoot, glob, this.guardTelemetry("list_files"));
        const paths = await this.opts.resolver.listFiles(contained);
        const truncated = paths.length > LIST_FILES_MAX;
        const visible = paths.slice(0, LIST_FILES_MAX);
        const meta: ToolResultMeta = {
          backend: "text",
          precision: "exact",
          degraded: false,
          ...(truncated ? { truncated: true, omittedCount: paths.length - LIST_FILES_MAX } : {})
        };
        return {
          value: { paths: visible, meta },
          meta: { ...meta, deliveryStatus: truncated ? "truncated" : visible.length ? "full" : "empty",
            pathListDelivery: { deliveredCount: visible.length, backendOmittedCount: paths.length - visible.length, budgetOmittedCount: 0 },
            ...(truncated ? { degradationReason: "list_path_limit" } : {}) },
          args: { glob: contained },
          resultCount: visible.length,
          resultChars: visible.join("\n").length
        };
      }
    );
  }

  private async measure<T>(
    tool: string,
    args: ToolArgs,
    stage: ReviewStage,
    run: () => Promise<ToolMeasurement<T>>
  ): Promise<T> {
    const started = Date.now();
    const context = this.toolCallContext.getStore();
    try {
      const measurement = await run();
      if (context?.record !== false) {
        this.opts.telemetry.recordToolCall({
          ...toolCallContextRecordFields(context, stage),
          tool,
          args: cleanArgs(measurement.args ?? args),
          backend: measurement.meta.backend,
          precision: measurement.meta.precision,
          ...(measurement.engine !== undefined ? { engine: measurement.engine } : {}),
          degraded: measurement.meta.degraded,
          ...(measurement.meta.degradationReason !== undefined ? { degradationReason: measurement.meta.degradationReason } : {}),
          ...(measurement.meta.truncated !== undefined ? { truncated: measurement.meta.truncated } : {}),
          ...(measurement.meta.omittedCount !== undefined ? { omittedCount: measurement.meta.omittedCount } : {}),
          ...(measurement.meta.discoveryLimited ? { discoveryLimited: true } : {}),
          ...(measurement.meta.searchDelivery ? { searchDelivery: measurement.meta.searchDelivery } : {}),
          ...(measurement.meta.pathListDelivery ? { pathListDelivery: measurement.meta.pathListDelivery } : {}),
          ...(measurement.meta.omittedCountIsLowerBound ? { omittedCountIsLowerBound: true } : {}),
          ...(measurement.meta.lookupStatus !== undefined ? { lookupStatus: measurement.meta.lookupStatus } : {}),
          ...(measurement.meta.lookupNote !== undefined ? { lookupNote: measurement.meta.lookupNote } : {}),
          ...(measurement.meta.unparsedCandidatePaths !== undefined ? { unparsedCandidatePaths: measurement.meta.unparsedCandidatePaths } : {}),
          ...(measurement.meta.incompleteCandidatePaths !== undefined ? { incompleteCandidatePaths: measurement.meta.incompleteCandidatePaths } : {}),
          ...(measurement.meta.candidateScans !== undefined ? { candidateScans: measurement.meta.candidateScans } : {}),
          ...(measurement.meta.usageDelivery !== undefined ? { usageDelivery: measurement.meta.usageDelivery } : {}),
          ...(measurement.meta.deliveryStatus !== undefined ? { deliveryStatus: measurement.meta.deliveryStatus } : {}),
          ...(measurement.meta.recovery !== undefined ? { recovery: measurement.meta.recovery } : {}),
          ...(measurement.resultCount !== undefined ? { resultCount: measurement.resultCount } : {}),
          resultChars: measurement.resultChars,
          durationMs: Date.now() - started,
          status: "ok"
        });
      }
      return measurement.value;
    } catch (error) {
      const isRejected = error instanceof CodegenieError && (error.code === "path_outside_repo" || error.code === "budget_exhausted");
      const searchBudgetRefusal = tool === "search_files" && error instanceof CodegenieError && error.code === "budget_exhausted";
      if (context?.record !== false) {
        this.opts.telemetry.recordToolCall({
          ...toolCallContextRecordFields(context, stage),
          tool,
          args: cleanArgs(args),
          backend: "text",
          precision: "text",
          degraded: !searchBudgetRefusal,
          degradationReason: error instanceof Error ? error.message : String(error),
          ...(searchBudgetRefusal ? { deliveryStatus: "budget_rejected" as const, resultCount: 0 } : {}),
          ...(error instanceof SearchBudgetError ? error.meta : {}),
          resultChars: 0,
          durationMs: Date.now() - started,
          status: isRejected ? "rejected" : "error",
          ...(error instanceof CodegenieError ? { errorCode: error.code } : {})
        });
      }
      throw error;
    }
  }

  private guardTelemetry(toolName: string): Parameters<typeof containPath>[2] {
    return { telemetry: this.opts.telemetry, stage: 7, toolName };
  }

  private normalizeLikelyTestsInput(input: { path?: string; symbol?: SymbolRef; source?: SourceSelector }): {
    path?: string;
    symbol?: SymbolRef;
    source?: SourceSelector;
  } {
    const normalizedPath = input.path
      ? containPath(this.opts.resolver.repoRoot, input.path, this.guardTelemetry("find_likely_tests"))
      : undefined;
    const normalizedSymbol =
      input.symbol !== undefined
        ? {
            ...input.symbol,
            path: containPath(this.opts.resolver.repoRoot, input.symbol.path, this.guardTelemetry("find_likely_tests"))
          }
        : undefined;
    return {
      ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
      ...(normalizedSymbol !== undefined ? { symbol: normalizedSymbol } : {}),
      ...(input.source !== undefined ? { source: input.source } : {})
    };
  }

  private normalizeSearchOptions<T extends { pathGlob?: string; source?: SourceSelector; maxResults?: number; contextMode?: string }>(
    options: T,
    toolName: string
  ): T {
    if (options.pathGlob === undefined) {
      return options;
    }
    return {
      ...options,
      pathGlob: containGlob(this.opts.resolver.repoRoot, options.pathGlob, this.guardTelemetry(toolName))
    };
  }
}

export async function withRepositoryToolCallContext<T>(
  tools: RepositoryTools,
  context: RepositoryToolCallContext,
  run: () => Promise<T>
): Promise<T> {
  const contextualTools = tools as RepositoryTools & {
    withToolCallContext?: <U>(context: RepositoryToolCallContext, run: () => Promise<U>) => Promise<U>;
  };
  return contextualTools.withToolCallContext ? contextualTools.withToolCallContext(context, run) : run();
}

function metaFromSearch(execution: {
  backend: ToolBackend;
  precision: ToolPrecision;
  degraded: boolean;
  degradationReason?: string;
  truncated?: boolean;
  omittedCount?: number;
  omittedCountIsLowerBound?: boolean;
  discoveryLimited?: boolean;
  searchDelivery?: ToolResultMeta["searchDelivery"];
}): ToolResultMeta {
  return {
    backend: execution.backend,
    precision: execution.precision,
    degraded: execution.degraded,
    ...(execution.degradationReason !== undefined ? { degradationReason: execution.degradationReason } : {}),
    ...(execution.truncated !== undefined ? { truncated: execution.truncated } : {}),
    ...(execution.omittedCount !== undefined ? { omittedCount: execution.omittedCount } : {}),
    ...(execution.omittedCountIsLowerBound ? { omittedCountIsLowerBound: true } : {}),
    ...(execution.discoveryLimited ? { discoveryLimited: true } : {}),
    ...(execution.searchDelivery ? { searchDelivery: execution.searchDelivery } : {})
  };
}

function degradedMeta(backend: ToolBackend, precision: ToolPrecision, reason: string): ToolResultMeta {
  return {
    backend,
    precision,
    degraded: true,
    degradationReason: reason
  };
}

function withSourceMeta<T extends { meta: ToolResultMeta }>(
  measurement: ToolMeasurement<T>,
  requestedSource: "head" | "base" | "auto",
  sourceUsed: "head" | "base",
  sourceFallback: boolean,
  baseOnly: boolean
): ToolMeasurement<T> {
  const meta: ToolResultMeta = {
    ...measurement.meta,
    requestedSource,
    sourceUsed,
    ...(sourceFallback ? { sourceFallback: true } : {}),
    ...(baseOnly ? { baseOnly: true } : {})
  };
  return {
    ...measurement,
    meta,
    value: { ...measurement.value, meta }
  };
}

function definitionSourceSnippet(content: string, range: [number, number], maxLines: number, maxChars: number): {
  text: string; truncated: boolean; omittedCount: number; totalLines: number; deliveredLineRange?: [number, number]; nextLine?: number
} {
  const lines = content.length ? content.split("\n") : [];
  if (content.endsWith("\n")) lines.pop();
  const totalLines = lines.length;
  const end = Math.min(totalLines, range[1], range[0] + maxLines - 1);
  const delivered: string[] = [];
  let chars = 0;
  for (let line = range[0]; line <= end; line++) {
    const value = lines[line - 1] ?? "";
    const addition = value.length + (delivered.length ? 1 : 0);
    if (chars + addition > maxChars) break;
    delivered.push(value);
    chars += addition;
  }
  const last = range[0] + delivered.length - 1;
  const omittedCount = Math.max(0, Math.min(totalLines, range[1]) - last);
  return { text: delivered.join("\n"), totalLines, truncated: omittedCount > 0, omittedCount,
    ...(delivered.length ? { deliveredLineRange: [range[0], last] as [number, number] } : {}),
    ...(omittedCount > 0 ? { nextLine: last + 1 } : {}) };
}

function fallbackSymbolText(
  content: string,
  selector: { symbolName?: string; line?: number }
): (ReturnType<typeof definitionSourceSnippet> & { range: [number, number] }) | undefined {
  const lines = content.split(/\n/u);
  if (selector.line !== undefined) {
    const start = Math.max(1, selector.line - 20);
    const end = Math.min(lines.length, selector.line + 20);
    const range: [number, number] = [start, end];
    return { ...definitionSourceSnippet(content, range, SYMBOL_MAX_LINES, SYMBOL_MAX_CHARS), range };
  }
  if (selector.symbolName !== undefined) {
    const pattern = new RegExp(`\\b${escapeRegExp(selector.symbolName)}\\b`, "u");
    const index = lines.findIndex((line) => pattern.test(line));
    if (index >= 0) {
      const start = Math.max(0, index - 20);
      const end = Math.min(lines.length, index + 21);
      const range: [number, number] = [start + 1, end];
      return { ...definitionSourceSnippet(content, range, SYMBOL_MAX_LINES, SYMBOL_MAX_CHARS), range };
    }
  }
  return undefined;
}

/** Text declarations are useful leads, but are not verified definition evidence. */
export function isTextFallbackHit(hit: { symbol: SymbolInfo }): boolean {
  return hit.symbol.nativeKind === "text declaration" || hit.symbol.nativeKind === "text match";
}

function nestedDefinitionSymbols(parsed: ParsedFile, query: string, includeObjectMethods = false): SymbolInfo[] {
  const tree = treeFromParsed(parsed);
  if (!tree?.rootNode) return [];
  const qualified = bareIdentifierForDiscovery(query) !== query;
  const symbols: SymbolInfo[] = [];
  walkNamed(tree.rootNode, (node) => {
    if (includeObjectMethods && ["typescript", "tsx", "javascript"].includes(parsed.adapterId)
      && node.parent?.type === "object" && (node.type === "method_definition" || node.type === "pair")) {
      const name = node.childForFieldName(node.type === "pair" ? "key" : "name");
      const value = node.type === "pair" ? node.childForFieldName("value") : undefined;
      const callable = node.type === "method_definition" || value?.type === "function_expression" || value?.type === "arrow_function";
      const accessor = node.type === "method_definition" && node.children.some(child => child.type === "get" || child.type === "set");
      // Computed keys and spreads do not establish a literal member name.
      if (callable && name && ["property_identifier", "identifier"].includes(name.type)
        && !accessor) {
        const declaration = node.parent.parent;
        const binding = declaration?.type === "variable_declarator" ? declaration.childForFieldName("name") : undefined;
        const ownerType = binding?.type === "identifier" ? binding.text : undefined;
        const symbol: SymbolInfo = { path: parsed.path, name: name.text, kind: "method", nativeKind: "object method",
          ...(ownerType ? { ownerType } : {}), lineRange: lineRange(node) };
        if (symbolMatches(symbol, query)) symbols.push(symbol);
      }
      return;
    }
    // Qualified names need a syntactically established owner, not a bare-name guess.
    if (qualified) return;
    const isVariable = node.type === "variable_declarator" || node.type === "const_spec" || node.type === "var_spec";
    const isFunction = node.type === "function_declaration" || node.type === "generator_function_declaration";
    const isType = ["type_spec", "type_alias_declaration", "class_declaration", "interface_declaration", "enum_declaration"].includes(node.type);
    if (node.type === "short_var_declaration") {
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      const names = left?.namedChildren ?? [];
      const values = right?.namedChildren ?? [];
      const index = names.findIndex(name => name.type === "identifier" && name.text === query);
      if (index >= 0 && values[index]?.type === "func_literal") {
        symbols.push({ path: parsed.path, name: query, kind: "function", nativeKind: "local function", lineRange: lineRange(node) });
      }
      return;
    }
    if (!isVariable && !isFunction && !isType) return;
    const name = node.childForFieldName("name");
    const matchesName = (node.type === "const_spec" || node.type === "var_spec")
      ? declaredNames(node).includes(query) : name?.text === query && /identifier/u.test(name.type);
    if (!matchesName) return;
    const value = node.childForFieldName("value");
    const callable = isFunction || value?.type === "arrow_function" || value?.type === "function_expression";
    symbols.push({
      path: parsed.path, name: query, kind: isType ? "type" : callable ? "function" : "value",
      nativeKind: isType ? "local type" : callable ? "local function" : "local binding", lineRange: lineRange(node)
    });
  });
  return symbols;
}

function fallbackDefinitionFromText(content: string, path: string, symbolName: string): DefinitionHit | undefined {
  const bareName = bareIdentifierForDiscovery(symbolName);
  if (!/^[A-Za-z_$][\w$]*$/u.test(bareName)) {
    return undefined;
  }
  const escaped = escapeRegExp(bareName);
  const patterns = [
    new RegExp(`^\\s*func\\s+(?:\\([^)]*\\)\\s*)?${escaped}\\s*\\(`, "u"),
    new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`, "u"),
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b`, "u"),
    new RegExp(`^\\s*(?:export\\s+)?(?:class|interface|type|enum)\\s+${escaped}\\b`, "u"),
    new RegExp(`^\\s*(?:pub\\s+)?(?:async\\s+)?fn\\s+${escaped}\\b`, "u"),
    new RegExp(`^\\s*(?:pub\\s+)?(?:struct|enum|trait|type)\\s+${escaped}\\b`, "u"),
    new RegExp(`^\\s*(?:function|contract|interface|library|struct|enum|modifier|event|error)\\s+${escaped}\\b`, "u")
  ];
  const lines = content.split(/\n/u);
  const index = lines.findIndex((line) => patterns.some((pattern) => pattern.test(line)));
  if (index < 0) {
    return undefined;
  }
  const line = index + 1;
  const endLine = Math.min(lines.length - (content.endsWith("\n") ? 1 : 0), line + 39);
  const declaration = lines[index]?.trim() ?? bareName;
  const text = definitionSourceSnippet(content, [line, endLine], 80, SYMBOL_MAX_CHARS);
  return {
    symbol: {
      path,
      name: bareName,
      kind: fallbackSymbolKind(declaration),
      nativeKind: "text declaration",
      lineRange: [line, endLine],
      exported: /^[A-Z]/u.test(bareName) || /\bexport\b|\bpub\b/u.test(declaration),
      signature: declaration
    },
    text: text.text,
    totalLines: text.totalLines,
    ...(text.deliveredLineRange ? { deliveredLineRange: text.deliveredLineRange } : {}),
    ...(text.nextLine !== undefined ? { nextLine: text.nextLine } : {})
  };
}

function fallbackSymbolKind(declaration: string): SymbolInfo["kind"] {
  if (/\b(?:class|interface|type|enum|struct|trait|contract|library)\b/u.test(declaration)) {
    return "type";
  }
  if (/\b(?:const|let|var)\b/u.test(declaration)) {
    return "value";
  }
  return "function";
}

function symbolMatches(symbol: SymbolInfo, query: string): boolean {
  return symbol.name === query || `${symbol.ownerType ?? ""}.${symbol.name}`.replace(/^\./u, "") === normalizeQualifiedQuery(query);
}

function normalizeQualifiedQuery(query: string): string {
  const trimmed = query.trim();
  const receiverMethod = /(?:^|\.)(?:\(\*?([A-Za-z_$][\w$]*)\)|\*?([A-Za-z_$][\w$]*))\.([A-Za-z_$][\w$]*)$/u.exec(trimmed);
  if (receiverMethod) {
    return `${receiverMethod[1] ?? receiverMethod[2]}.${receiverMethod[3]}`;
  }
  return trimmed.replace(/^\(\*/u, "").replace(/^\*/u, "").replace(/\)/gu, "");
}

function bareIdentifierForDiscovery(query: string): string {
  const normalized = normalizeQualifiedQuery(query);
  const match = /[A-Za-z_$][\w$]*$/u.exec(normalized);
  return match?.[0] ?? normalized;
}

function cleanArgs(args: ToolArgs): RecordedToolArgs {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)) as RecordedToolArgs;
}

function toolCallContextRecordFields(
  context: RepositoryToolCallContext | undefined,
  fallbackStage: ReviewStage
): {
  stage: ReviewStage;
  initiator: "model" | "harness";
  workerId?: string;
  packetId?: string;
  candidateId?: string;
  modelCallId?: string;
} {
  if (context === undefined) {
    return { stage: fallbackStage, initiator: "harness" };
  }
  return {
    stage: context.stage,
    initiator: context.initiator,
    ...(context.workerId !== undefined ? { workerId: context.workerId } : {}),
    ...(context.packetId !== undefined ? { packetId: context.packetId } : {}),
    ...(context.candidateId !== undefined ? { candidateId: context.candidateId } : {}),
    ...(context.modelCallId !== undefined ? { modelCallId: context.modelCallId } : {})
  };
}

function capDefinitionResultsTotal(
  definitions: DefinitionHit[],
  initialOmittedCount: number
): { definitions: DefinitionHit[]; omittedCount: number; omittedDefinitions: DefinitionHit[] } {
  const capped = [...definitions];
  const omittedDefinitions: DefinitionHit[] = [];
  let omittedCount = initialOmittedCount;
  while (JSON.stringify(capped).length > FIND_DEFINITION_MAX_CHARS && capped.length > 0) {
    const removed = capped.pop();
    if (removed) omittedDefinitions.unshift(removed);
    omittedCount += 1;
  }
  return { definitions: capped, omittedCount, omittedDefinitions };
}

function recoveryReadRange(path: string, lineRange: [number, number], source: SourceSelector, reason: string): NonNullable<ToolResultMeta["recovery"]> {
  return {
    tool: "read_range",
    path,
    startLine: lineRange[0],
    endLine: lineRange[1],
    source: source.kind,
    reason
  };
}
