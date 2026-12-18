import { Type } from "typebox";
import type { RepositoryTools, SourceSelector } from "../types.js";
import { withRepositoryToolCallContext } from "../repo/repository-index.js";
import { normalizeUsageName } from "../repo/usage-search.js";
import { CodegenieError, isCodegenieError } from "../util/errors.js";
import type { ToolDefinition, ToolExecutionResult } from "./llm-runner.js";
import { packUsageToolResult } from "./usage-result-packing.js";

const MAX_SYMBOLS = 5;

export function buildFindUsagesTool(tools: RepositoryTools): ToolDefinition {
  return {
    name: "find_usages",
    description: 'Find callers and lexical uses of 1–5 symbols in one call. Example: {"symbols":["open","Store.save"]}. Includes calls, constructions, references, imports and re-exports. Pass source as {"kind":"head"} (default) or {"kind":"base"}. Pass scope and pathGlob at the top level beside source. Results identify source positions, enclosing declarations and import spelling; bindings and dynamic dispatch remain unresolved. Search an enclosing declaration\'s searchName to follow its callers; a dotted name narrows a common method. Set scope to tests to search test files. A cursor resumes the first unread row; pass only its symbol in symbols with the same source, scope and pathGlob. Text-only matches are labelled separately. A renamed re-export consumed in another file can be missed.',
    parameters: Type.Object({
      symbols: Type.Array(Type.String({ minLength: 1, maxLength: 500 })),
      source: Type.Optional(Type.Object({ kind: Type.Union([Type.Literal("head"), Type.Literal("base")]) }, { additionalProperties: false })),
      scope: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("tests")])),
      pathGlob: Type.Optional(Type.String({ minLength: 1 })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 }))
    }, { additionalProperties: false }),
    async execute(args, signal): Promise<ToolExecutionResult> {
      if (!tools.findUsages) throw new CodegenieError("invalid_args", "find_usages is unavailable for this repository adapter");
      const input = args as { symbols: string[]; source?: SourceSelector; scope?: "all" | "tests"; pathGlob?: string; cursor?: string };
      if (signal.aborted) throw new CodegenieError("llm_call_failed", "repository tool aborted");
      try {
        const { symbols, ...options } = input;
        if (!Array.isArray(symbols) || symbols.length < 1 || symbols.length > MAX_SYMBOLS) {
          throw new CodegenieError("invalid_args", `symbols must contain 1–${MAX_SYMBOLS} names`);
        }
        if (options.cursor && symbols.length !== 1) {
          throw new CodegenieError("invalid_args", "a cursor requires exactly one name in symbols");
        }
        const names = new Map<string, string>();
        for (const name of symbols) {
          if (typeof name !== "string") throw new CodegenieError("invalid_args", "symbols must contain strings");
          const normalized = normalizeUsageName(name);
          if (!names.has(normalized)) names.set(normalized, name);
        }
        const run = withRepositoryToolCallContext(tools, { stage: 7, initiator: "model", record: false }, async () => {
          const usagePages: NonNullable<ToolExecutionResult["usagePages"]> = [];
          const metadata = [];
          for (const name of names.values()) {
            if (signal.aborted) throw new CodegenieError("llm_call_failed", "repository tool aborted");
            const { page, meta } = await tools.findUsages!(name, { ...options, signal });
            usagePages.push({ name, page });
            metadata.push(meta);
          }
          const first = metadata[0]!;
          const degraded = metadata.find(meta => meta.degraded);
          const lookupStatus = metadata.find(meta => meta.lookupStatus === "found")?.lookupStatus
            ?? metadata.find(meta => meta.lookupStatus === "unavailable")?.lookupStatus ?? first.lookupStatus;
          const meta = metadata.length === 1 ? first : {
            ...first,
            backend: metadata.find(meta => meta.backend === "tree-sitter")?.backend ?? first.backend,
            precision: metadata.find(meta => meta.precision === "text")?.precision ?? first.precision,
            ...(lookupStatus ? { lookupStatus } : {}),
            degraded: degraded !== undefined,
            ...(degraded?.degradationReason ? { degradationReason: degraded.degradationReason } : {})
          };
          return packUsageToolResult({ text: "", usagePages, meta }, Number.MAX_SAFE_INTEGER);
        });
        return await raceAbort(run, signal);
      } catch (error) {
        if (isCodegenieError(error) && error.code === "llm_call_failed") throw error;
        if (isCodegenieError(error)) return { text: `tool error: ${error.code}: ${error.message}`, isError: true,
          errorCode: error.code, meta: { backend: "text", precision: "text", degraded: true, degradationReason: error.code } };
        throw error;
      }
    }
  };
}

async function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new CodegenieError("llm_call_failed", "repository tool aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
