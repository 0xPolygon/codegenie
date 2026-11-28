import type { CandidateDependent, DiffFile, DiffHunk, HunkSymbolFacts, ParsedFile, SearchResult, SymbolInfo } from "../types.js";
import { credentialSafeCut } from "../telemetry/redaction.js";
import { isRepositoryTestPath, isProsePath } from "../util/path-roles.js";
import { stableJson } from "../util/json.js";
import { isLineInside, lineRange, treeFromParsed, type LanguageAdapterRegistry } from "./language-adapter.js";
import { supportsValueSetExtraction, valueContracts, type ContractMember, type ValueContract } from "./dependent-values.js";
import type { SourceResolver } from "./source-resolver.js";

const MAX_CONTRACTS = 20;
const MAX_QUERIES = 40;
const MAX_FILES = 200;
const MAX_MS = 5_000;
const MAX_MATCHES = 100;
const MAX_LEADS_PER_PACKET = 6;
const MAX_PACKET_CHARS = 3_000;
const MAX_DECLARATION_LINES = 12;
const MAX_LINE_CHARS = 200;

type Range = [number, number];
type Side = "base" | "head";
type Contract = { path: string; hunks: Set<string>; before: ValueContract; after: ValueContract };
type FileView = { file: ParsedFile; symbols: SymbolInfo[]; lines: string[] };
type ConsumerReader = <T>(path: string, inspect: (head: FileView) => T) => Promise<T | undefined>;
type Lead = Omit<CandidateDependent, "hunkId">;
type Caps = "contracts" | "queries" | "files" | "time" | "aborted";
type Failure = "read_failed" | "parse_failed" | "grep_failed";

class TraceLimit extends Error {}
class TraceFailure extends Error {
  constructor(readonly reason: Failure) { super(reason); }
}

export type DependentTrace = {
  byHunk: Map<string, Lead[]>;
  telemetry: {
    contracts: number;
    queries: number;
    filesParsed: number;
    elapsedMs: number;
    scanLimitedQueries: number;
    failures: number;
    failureReasons: Partial<Record<Failure, number>>;
    caps: Caps[];
    contractsOmitted: number;
  };
};

type TraceInput = {
  resolver: SourceResolver;
  registry: LanguageAdapterRegistry;
  files: DiffFile[];
  symbolFacts?: readonly Pick<HunkSymbolFacts, "path" | "symbolKind">[];
  changedFiles: DiffFile[];
  skipsPath: (path: string) => boolean;
  signal?: AbortSignal;
};

export async function traceDependents(input: TraceInput): Promise<DependentTrace> {
  const started = performance.now();
  const deadlineSignal = AbortSignal.timeout(MAX_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, deadlineSignal]) : deadlineSignal;
  const caps = new Set<Caps>();
  const byHunk = new Map<string, Lead[]>();
  const telemetry: DependentTrace["telemetry"] = {
    contracts: 0, queries: 0, filesParsed: 0, elapsedMs: 0, scanLimitedQueries: 0, failures: 0, failureReasons: {}, caps: [], contractsOmitted: 0
  };
  let filesScanned = 0;
  const changed = new Map(input.changedFiles.map(file => [file.path, file.hunks]));
  const acceptsPath = (path: string) => !isRepositoryTestPath(path) && !isProsePath(path) && !input.skipsPath(path);
  const memo = new Map<string, FileView | undefined>();
  const saturate = (kind: Caps) => { caps.add(kind); throw new TraceLimit(kind); };
  const checkTime = () => {
    if (input.signal?.aborted) saturate("aborted");
    if (signal.aborted || performance.now() - started >= MAX_MS) saturate("time");
  };
  const checkFiles = () => {
    if (filesScanned >= MAX_FILES) saturate("files");
  };
  const query = () => {
    checkTime();
    if (telemetry.queries >= MAX_QUERIES) saturate("queries");
    telemetry.queries++;
  };
  const withinTime = async <T>(pending: Promise<T>): Promise<T> => {
    let onAbort: (() => void) | undefined;
    try {
      const value = await Promise.race([pending, new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })]);
      checkTime();
      return value;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  };
  const recordFailure = (error: unknown) => {
    if (input.signal?.aborted) caps.add("aborted");
    else if (signal.aborted || performance.now() - started >= MAX_MS) caps.add("time");
    else if (error instanceof TraceFailure) {
      telemetry.failures++;
      telemetry.failureReasons[error.reason] = (telemetry.failureReasons[error.reason] ?? 0) + 1;
    } else if (!(error instanceof TraceLimit)) throw error;
  };
  const view = async (path: string, side: Side): Promise<FileView | undefined> => {
    const key = `${side}:${path}`;
    if (memo.has(key)) return memo.get(key);
    checkTime();
    checkFiles();
    filesScanned++;
    const content = await withinTime(input.resolver.readFile(path, { kind: side }).catch(() => { throw new TraceFailure("read_failed"); }));
    if (!content) { memo.set(key, undefined); return undefined; }
    const adapter = input.registry.forPath(path);
    const file = await withinTime(adapter.parse({ ...content, language: adapter.id }).catch(() => { throw new TraceFailure("parse_failed"); }));
    if (file.tree) telemetry.filesParsed++;
    if (file.hasErrors && !file.tree) throw new TraceFailure("parse_failed");
    const symbols = adapter.listSymbols(file);
    const result = { file, symbols, lines: file.content.split("\n") };
    memo.set(key, result);
    return result;
  };
  const grep = async (pattern: string): Promise<SearchResult[]> => {
    query();
    const results = await withinTime(input.resolver.grep(pattern, {
      maxResults: MAX_MATCHES, timeoutMs: Math.max(1, Math.floor(MAX_MS - (performance.now() - started)))
    }).catch(() => { throw new TraceFailure("grep_failed"); }));
    if (results.length >= MAX_MATCHES || results.omittedLines) telemetry.scanLimitedQueries++;
    return results.filter(hit => acceptsPath(hit.path) && !overlaps([hit.line, hit.line], changed.get(hit.path) ?? []));
  };

  const contracts: Contract[] = [];
  const valuePaths = new Set(input.symbolFacts?.filter(fact => fact.symbolKind === "type" || fact.symbolKind === "value").map(fact => fact.path));
  const seeds = input.files.filter(file => supportsValueSetExtraction(file.language)
      && file.status !== "added" && file.status !== "deleted"
      && acceptsPath(file.path) && !input.skipsPath(file.oldPath ?? file.path))
    .sort((a, b) => Number(valuePaths.has(b.path)) - Number(valuePaths.has(a.path)));
  for (const [index, file] of seeds.entries()) {
    if (caps.size) break;
    try {
      const base = await view(file.oldPath ?? file.path, "base");
      const head = await view(file.path, "head");
      checkTime();
      if (!base || !head) continue;
      for (const contract of fileContracts(file, base, head, input.registry)) {
        if (contracts.length < MAX_CONTRACTS) contracts.push(contract);
        else telemetry.contractsOmitted++;
      }
    } catch (error) {
      recordFailure(error);
    }
    if (telemetry.contractsOmitted > 0 || (contracts.length === MAX_CONTRACTS && index + 1 < seeds.length)) {
      caps.add("contracts");
      break;
    }
  }

  for (const [index, contract] of contracts.entries()) {
    if ([...caps].some(cap => cap !== "contracts")) {
      telemetry.contractsOmitted += contracts.length - index;
      break;
    }
    const failedConsumers = new Set<string>();
    const readConsumer: ConsumerReader = async (path, inspect) => {
      if (failedConsumers.has(path)) return;
      try {
        const head = await view(path, "head");
        return head && inspect(head);
      } catch (error) {
        if (!(error instanceof TraceFailure) || error.reason !== "parse_failed") throw error;
        recordFailure(error);
        failedConsumers.add(path);
      }
    };
    try {
      telemetry.contracts++;
      const hits = await findValueSetHits(contract.before.members, contract.after.members, grep, readConsumer);
      const leads: Lead[] = [];
      for (const hit of hits) {
        const lead = await readConsumer(hit.path, head => {
          const declaration = enclosingSymbol(head, hit.line);
          const at = declaration?.lineRange;
          const range: Range = at && span(at) < MAX_DECLARATION_LINES && !overlaps(at, changed.get(hit.path) ?? [])
            ? at : [hit.line, hit.line];
          assertParsedRange(head.file, range);
          if (range[1] > head.lines.length) return;
          const text = head.lines.slice(range[0] - 1, range[1])
            .map(line => line.slice(0, credentialSafeCut(line, MAX_LINE_CHARS))).join("\n");
          if (!text.trim()) return;
          const enclosing = declaration?.name;
          return { path: hit.path, lineRange: range, text, ...(enclosing ? { enclosing } : {}),
            contract: contract.after.name, contractPath: contract.path };
        });
        if (lead) leads.push(lead);
      }
      const validLeads = leads.filter(lead => !failedConsumers.has(lead.path));
      for (const hunk of contract.hunks) {
        byHunk.set(hunk, [...(byHunk.get(hunk) ?? []), ...validLeads]);
      }
    } catch (error) {
      recordFailure(error);
      telemetry.contractsOmitted++;
    }
  }

  return { byHunk, telemetry: { ...telemetry, caps: [...caps], elapsedMs: Math.round(performance.now() - started) } };
}

function fileContracts(file: DiffFile, base: FileView, head: FileView, registry: LanguageAdapterRegistry): Contract[] {
  const byName = new Map<string, Contract>();
  const adapter = registry.forPath(file.path);
  const add = (key: string, id: string, before: ValueContract | undefined, after: ValueContract | undefined) => {
    if (!before || !after || before.members.length < 2 || !differentMembers(before.members, after.members)) return;
    assertParsedRange(base.file, before.range);
    assertParsedRange(head.file, after.range);
    const entry = byName.get(key) ?? { path: file.path, hunks: new Set(), before, after };
    entry.hunks.add(id);
    byName.set(key, entry);
  };
  const identity = (symbol: SymbolInfo) => `${symbol.ownerType ?? ""}:${symbol.name}`;
  const baseValues = valueContracts(base.file, base.symbols);
  const headValues = valueContracts(head.file, head.symbols);
  const valueFor = (symbol: SymbolInfo | undefined, sets: Map<string, ValueContract>) =>
    symbol && sets.get(`${symbol.name}:${symbol.lineRange[0]}`);
  const oldByName = new Map(base.symbols.map(symbol => [identity(symbol), symbol]));
  const newByName = new Map(head.symbols.map(symbol => [identity(symbol), symbol]));
  const oldSets = [...baseValues.values()];
  const newSets = [...headValues.values()];
  for (const hunk of file.hunks) {
    const touched = [
      ...adapter.getChangedSymbols(base.file, hunk),
      ...adapter.getChangedSymbols(head.file, hunk)
    ];
    for (const symbol of touched) {
      const key = identity(symbol);
      add(key, hunk.id, valueFor(oldByName.get(key), baseValues), valueFor(newByName.get(key), headValues));
    }

    // The Go adapter projects each constant as a symbol. A named const
    // block's value set belongs to the shared type rather than one member.
    if (file.language !== "go") continue;
    for (const [key, sets, side] of [["old", oldSets, "delete"], ["new", newSets, "add"]] as const) {
      for (const values of sets) {
        if (!hunk.lines.some(line => {
          const at = key === "old" ? line.oldLineNumber : line.newLineNumber;
          return line.kind === side && at !== undefined && at >= values.range[0] && at <= values.range[1];
        })) continue;
        const corresponding = (key === "old" ? newSets : oldSets).filter(set => set.name === values.name);
        if (corresponding.length !== 1 || sets.filter(set => set.name === values.name).length !== 1) continue;
        const before = key === "old" ? values : corresponding[0]!;
        const after = key === "new" ? values : corresponding[0]!;
        add(`const-set:${values.name}`, hunk.id, before, after);
      }
    }
  }
  return [...byName.values()];
}

function enclosingSymbol(view: FileView, line: number): SymbolInfo | undefined {
  return view.symbols.filter(symbol => isLineInside(symbol, line)).sort((a, b) => span(a.lineRange) - span(b.lineRange))[0];
}

function assertParsedRange(file: ParsedFile, [from, to]: Range): void {
  if (!file.hasErrors) return;
  const root = treeFromParsed(file)?.rootNode;
  if (!root) throw new TraceFailure("parse_failed");
  // A recovering parser can produce a sound declaration in a file whose
  // error is outside that declaration. Fail only when the range touches it.
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    const [start, end] = lineRange(node);
    if (end < from || start > to || !(node.hasError || node.isMissing)) continue;
    if (node.isError || node.isMissing) throw new TraceFailure("parse_failed");
    pending.push(...node.children);
  }
}

function overlaps([from, to]: Range, hunks: DiffHunk[]): boolean {
  return hunks.some(hunk => hunk.newLines > 0 && from < hunk.newStart + hunk.newLines && to >= hunk.newStart);
}

function span([from, to]: Range): number {
  return to - from;
}

function differentMembers(before: ContractMember[], after: ContractMember[]): boolean {
  const keys = (rows: ContractMember[]) => JSON.stringify([...new Set(rows.map(row => row.key))].sort());
  return keys(before) !== keys(after);
}

function escapeEre(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function memberPattern(member: ContractMember): string {
  if (member.qualified) return `(^|[^[:alnum:]_$])${escapeEre(member.qualified)}([^[:alnum:]_$]|$)`;
  if (member.key.startsWith("string:")) {
    return `["']${escapeEre(member.spelling.slice(1, -1))}["']`;
  }
  return `(^|[^[:alnum:]_$.])${escapeEre(member.spelling)}([^[:alnum:]_$.]|$)`;
}

async function findValueSetHits(
  before: ContractMember[], after: ContractMember[],
  grep: (pattern: string) => Promise<SearchResult[]>, readConsumer: ConsumerReader
): Promise<SearchResult[]> {
  if (before.every(member => member.number !== undefined) && after.every(member => member.number !== undefined)) {
    const old = [...new Set(before.map(member => member.number!))].sort((a, b) => a - b);
    const next = new Set(after.map(member => member.number!));
    const min = old[0]!, max = old.at(-1)!;
    if (old.length >= 2 && max - min + 1 === old.length && (old.length !== next.size || old.some(value => !next.has(value)))) {
      const lower = `(>=[[:space:]]*${min}|>[[:space:]]*${min - 1}|<[[:space:]]*${min}|<=[[:space:]]*${min - 1})([^[:alnum:]_.]|$)`;
      const upper = `(<=[[:space:]]*${max}|<[[:space:]]*${max + 1}|>[[:space:]]*${max}|>=[[:space:]]*${max + 1})([^[:alnum:]_.]|$)`;
      const leftLower = `(^|[^[:alnum:]_.])(${min}[[:space:]]*(<=|>)|${min - 1}[[:space:]]*(<|>=))`;
      const leftUpper = `(^|[^[:alnum:]_.])(${max}[[:space:]]*(>=|<)|${max + 1}[[:space:]]*(>|<=))`;
      const l = `(${lower}|${leftLower})`, u = `(${upper}|${leftUpper})`;
      return grep(`${l}.*${u}|${u}.*${l}`);
    }
  }

  const afterKeys = new Set(after.map(member => member.key));
  const beforeKeys = new Set(before.map(member => member.key));
  const hits: SearchResult[] = [];
  for (const member of before.filter(member => !afterKeys.has(member.key)).slice(0, 2)) {
    if (member.qualified || member.number === undefined) hits.push(...await grep(memberPattern(member)));
  }
  if (after.some(member => !beforeKeys.has(member.key))) {
    const candidates: SearchResult[][] = [];
    for (const member of before.slice(0, 3)) candidates.push(await grep(memberPattern(member)));
    for (const hit of candidates.filter(rows => rows.length > 0).sort((a, b) => a.length - b.length)[0] ?? []) {
      const matches = await readConsumer(hit.path, head => {
        const outer = enclosingSymbol(head, hit.line);
        if (!outer) return false;
        assertParsedRange(head.file, outer.lineRange);
        const text = head.lines.slice(outer.lineRange[0] - 1, outer.lineRange[1]).join("\n");
        // POSIX ERE's identifier class is used by Git. The equivalent here
        // checks member spellings over the bounded candidate declaration.
        const inText = before.filter(member => new RegExp(memberPattern(member).replaceAll("[:alnum:]", "A-Za-z0-9"), "u").test(text));
        return new Set(inText.map(member => member.spelling)).size >= 2;
      });
      if (matches) hits.push(hit);
    }
  }
  return hits;
}

export function selectPacketDependents(trace: DependentTrace, hunkIds: string[]) {
  const ranked = hunkIds.flatMap(hunkId => (trace.byHunk.get(hunkId) ?? []).map(lead => ({ ...lead, hunkId })))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.lineRange[0] - b.lineRange[0]);
  const seen = new Set<string>();
  const candidates: CandidateDependent[] = [];
  for (const lead of ranked) {
    const key = JSON.stringify([lead.contract, lead.path, lead.lineRange]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (candidates.length < MAX_LEADS_PER_PACKET && stableJson([...candidates, lead]).length <= MAX_PACKET_CHARS) {
      candidates.push(lead);
    }
  }
  return { candidates, counts: { preCap: seen.size, attached: candidates.length, omitted: seen.size - candidates.length } };
}
