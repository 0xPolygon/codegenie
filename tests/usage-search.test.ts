import { describe, expect, it, vi } from "vitest";
import { textRepository } from "./helpers/text-repository.js";
import { git } from "./helpers/git.js";
import { SourceResolver } from "../src/repo/source-resolver.js";
import { LanguageAdapterRegistry } from "../src/repo/language-adapter.js";
import { TreeSitterService } from "../src/repo/tree-sitter/tree-sitter-service.js";
import { findUsages } from "../src/repo/usage-search.js";
import { packUsagePage, packUsageToolResult } from "../src/llm/usage-result-packing.js";
import { buildFindUsagesTool } from "../src/llm/usage-tool.js";
import { buildRepositoryToolDefinitions } from "../src/llm/tool-definitions.js";
import { createToolResultCache } from "../src/llm/tool-result-cache.js";
import type { RepositoryTools } from "../src/types.js";

describe("pinned usage search", () => {
  it("intersects dotted-name segments before the file-scan cap, including multiline chains", async () => {
    const decoys = Object.fromEntries(Array.from({ length: 501 }, (_, index) =>
      [`src/decoy-${String(index).padStart(3, "0")}.ts`, "export function unrelated() { cache.load(); }\n"]));
    const fixture = await textRepository({ ...decoys,
      "src/first.ts": "export function first() { lm.sessions.load(); }\n",
      "src/second.ts": "export function second() { lm.sessions.\n  load(); }\n" });
    try {
      const page = (await fixture.tools.findUsages("sessions.load")).page;
      expect(page).toMatchObject({ candidateFiles: 2, filesScanned: 2, filesParsed: 2, scanComplete: true, coverageComplete: true });
      expect(page.rows.map(row => row.path)).toEqual(["src/first.ts", "src/second.ts"]);
      expect(packUsagePage(page, "sessions.load", 4_000).text).toContain("candidate file 2 of 2");
      const plain = (await fixture.tools.findUsages("load")).page;
      expect(plain.candidateFiles).toBe(503);
    } finally { fixture.dispose(); }
  });

  it("reports an empty bounded scan as incomplete with a continuation", async () => {
    const paths = Array.from({ length: 501 }, (_, index) => `src/${String(index).padStart(3, "0")}.ts`);
    const source = { kind: "head" as const };
    const parsed = await new TreeSitterService().parse({ path: paths[0]!, language: "typescript", content: "// running\n", source });
    const resolver = { resolveSource: () => "pinned", grepFiles: async () => paths,
      readFile: async (file: string) => ({ path: file, source, content: "// running\n", contentSha: "same", commit: "pinned" }) } as unknown as SourceResolver;
    const registry = { forPath: () => ({ parse: async () => parsed }), languageForPath: () => "typescript" } as unknown as LanguageAdapterRegistry;
    const page = await findUsages(resolver, registry, "run");
    expect(page).toMatchObject({ filesScanned: 500, candidateFiles: 501, scanComplete: false, coverageComplete: false });
    expect(page.entries).toHaveLength(0);
    await expect(findUsages(resolver, registry, "run", { source: { kind: "base" }, cursor: page.nextCursor! }))
      .rejects.toMatchObject({ code: "invalid_args" });
    const delivery = packUsagePage(page, "run", 4_000);
    expect(delivery).toMatchObject({ isError: true, errorCode: "budget_exhausted", nextCursor: page.nextCursor });
    expect(delivery.text).toContain("file-scan limit");
    expect(delivery.text).toContain('Next candidate file "src/500.ts"@head.');
    const mockTools = { findUsages: async () => ({ page, meta: { backend: "tree-sitter" as const, precision: "syntactic" as const, degraded: false } }) } as unknown as RepositoryTools;
    const outcome = await buildFindUsagesTool(mockTools).execute({ symbols: ["run"] }, new AbortController().signal);
    expect(outcome).toMatchObject({ isError: true, errorCode: "budget_exhausted", meta: { deliveryStatus: "budget_rejected", degradationReason: "usage_scan_limit" } });
  });

  it("keeps unclassified text as leads, identifies class and top-level scopes, and excludes substring noise", async () => {
    const fixture = await textRepository({
      "src/sessions.ts": "export function load() { return 1; }\n",
      "src/strings.ts": 'import { load } from "./sessions";\nconst handlers = { ["load"]: load };\nexport function dispatch() { return handlers["load"](); }\n// load by name\nemit("load");\n',
      "src/module.ts": 'import * as sessions from "./sessions";\nexport const table = {\n  a: 1,\n  run: sessions.load,\n};\nexport class Svc {\n  loader = () => sessions?.load();\n  field = sessions.load;\n}\n',
      "docs/notes.md": "download reload payload\nload\n",
      "scripts/tool.py": "def preload():\n    autoload()\nload()\n"
    });
    try {
      const page = (await fixture.tools.findUsages("load")).page;
      const text = page.textMatches.map(row => `${row.path}:${row.line}`);
      expect(text).toEqual(expect.arrayContaining(["src/strings.ts:2", "src/strings.ts:3", "src/strings.ts:4", "src/strings.ts:5", "docs/notes.md:2", "scripts/tool.py:3"]));
      expect(text).not.toContain("docs/notes.md:1");
      expect(text).not.toContain("scripts/tool.py:1");
      expect(text).not.toContain("scripts/tool.py:2");
      expect(page.coverageComplete).toBe(false);
      const output = packUsagePage(page, "load", 100_000).text;
      expect(output).not.toContain("Scan complete for the selected scope");
      expect(output).toContain("At module level (lines 2-5)");
      expect(page.rows.find(row => row.path === "src/module.ts" && row.line === 7)?.enclosing.name).toBe("Svc.loader");
      expect(page.rows.find(row => row.path === "src/module.ts" && row.line === 7)?.enclosing.searchName).toBe("loader");
      expect(output).toContain('next-hop name "loader"');
      expect(page.rows.find(row => row.path === "src/module.ts" && row.line === 8)?.enclosing.name).toBe("Svc.field");
      const dotted = (await fixture.tools.findUsages("sessions.load")).page;
      expect(dotted.rows.filter(row => row.path === "src/module.ts").map(row => row.line)).toEqual([4, 7, 8]);
    } finally { fixture.dispose(); }
  });

  it("pages current Stage 7 usage results without resolving same-name imports", async () => {
    const fixture = await textRepository({
      "src/a.ts": "export function run() { return 1; }\n",
      "src/b.ts": "export function run() { return 2; }\n",
      "src/caller-a.ts": 'import { run } from "./a";\nexport function callA() { run(); }\n',
      "src/caller-b.ts": 'import { run } from "./b";\nexport function callB() { run(); }\n',
      "docs/notes.md": "run appears here\n"
    });
    try {
      const tools = buildRepositoryToolDefinitions(fixture.tools, { stage: 7 });
      const tool = tools.find(tool => tool.name === "find_usages")!;
      const signal = new AbortController().signal;
      const args = { symbols: ["run"] };
      const result = await tool.execute(args, signal);
      const page = result.usagePages![0]!.page;
      expect(page.rows.filter(row => row.role === "call").map(row => ({ path: row.path,
        candidate: row.bindingEvidence?.candidateModulePath, binding: row.bindingEvidence?.binding
      }))).toEqual([
        { path: "src/caller-a.ts", candidate: "src/a.ts", binding: "unresolved" },
        { path: "src/caller-b.ts", candidate: "src/b.ts", binding: "unresolved" }
      ]);
      expect(page.textMatches.map(row => row.path)).toContain("docs/notes.md");
      expect(result.text).toContain("Bindings are not resolved");

      const delivery = packUsagePage(page, "run", 820);
      expect(packUsageToolResult(result, 820)).toMatchObject({ text: delivery.text, meta: {
        usageDelivery: { deliveredRows: delivery.deliveredCount }
      } });
      expect(delivery.deliveredCount).toBeGreaterThan(0);
      expect(delivery.deliveredCount).toBeLessThan(page.entries.length);
      const unread = page.entries[delivery.deliveredCount]!;
      expect(delivery.nextCursor).toBe(unread.cursor);
      const next = await tool.execute({ ...args, cursor: delivery.nextCursor }, signal);
      expect(next.usagePages?.[0]?.page.entries[0]?.row).toEqual(unread.row);
      const wrongName = await tool.execute({ symbols: ["other"], cursor: delivery.nextCursor }, signal);
      expect(wrongName).toMatchObject({ isError: true, errorCode: "invalid_args" });
      expect(delivery.text.replace(delivery.nextCursor!, "<cursor>")).toMatchInlineSnapshot(`
        "find_usages "run" @head; scope all; delivered 1 of 7 discovered rows; visited through candidate file 5 of 5 (last may be partial); parsed 4 on this page.
        Columns are 1-based UTF-16 code units. Bindings are not resolved; aliases and re-exports are lexical evidence. Renamed re-exports in other files may be missed. Binary files are excluded.
        "src/a.ts"@head: 1 lines; delivered hit lines 1.
        In "run" (lines 1-1):
        1:17 declaration; spelling="run"
        1	export function run() { return 1; }
        Result budget stopped delivery. Next row "src/b.ts"@head:1:17. Continue with cursor <cursor>."
      `);
    } finally { fixture.dispose(); }
  });

  it("validates all names before scanning and collapses normalized repeats in order", async () => {
    const fixture = await textRepository({ "src/calls.ts": "open();\nStore.save();\n" });
    try {
      const findUsages = vi.fn(fixture.tools.findUsages.bind(fixture.tools));
      const tool = buildFindUsagesTool({ findUsages } as unknown as RepositoryTools);
      const signal = new AbortController().signal;
      for (const args of [
        { name: "open" }, { symbols: "open" }, { symbols: [] }, { symbols: Array(6).fill("open") },
        ...[" ", "a..b", "a\nb", "a\0b", "x".repeat(501), 1].map(symbol => ({ symbols: ["open", symbol] })),
        { symbols: ["open", "open"], cursor: "cursor" }
      ]) {
        expect(await tool.execute(args, signal)).toMatchObject({ isError: true, errorCode: "invalid_args" });
      }
      expect(findUsages).not.toHaveBeenCalled();
      const result = await tool.execute({ symbols: ["Store.save", "open", "Store . save", "open"] }, signal);
      expect(findUsages.mock.calls.map(([name]) => name)).toEqual(["Store.save", "open"]);
      expect(result.usagePages?.map(({ name }) => name)).toEqual(["Store.save", "open"]);
      expect(result.text.indexOf('find_usages "Store.save"')).toBeLessThan(result.text.indexOf('find_usages "open"'));
    } finally { fixture.dispose(); }
  });

  it("fits five ordered groups with mixed results and preserves usable siblings", async () => {
    const fixture = await textRepository({
      "src/calls.ts": "one();\ntwo();\ndeferred();\n",
      "src/wide.ts": `wide(${JSON.stringify("x".repeat(1_700))});\n`
    });
    try {
      const findUsages: RepositoryTools["findUsages"] = (name, options) => fixture.tools.findUsages(name,
        name === "deferred" ? { ...options, maxFilesScanned: 0 } : options);
      const tool = buildFindUsagesTool({ findUsages } as RepositoryTools);
      const symbols = ["one", "missing", "deferred", "wide", "two"];
      const result = await tool.execute({ symbols }, new AbortController().signal);
      const fitted = packUsageToolResult(result, 4_000);
      expect(fitted.text.length).toBeLessThanOrEqual(4_000);
      expect(fitted.isError).toBeUndefined();
      expect([...fitted.text.matchAll(/^find_usages "([^"]+)"/gmu)].map(match => match[1])).toEqual(symbols);
      expect(fitted.text).toContain('find_usages "deferred": Usage search reached its file-scan limit');
      expect(fitted.text).toContain('find_usages "missing" @head; scope all; delivered 0 of 0');
      expect(fitted.text).toContain('find_usages "wide": Usage search cannot deliver a complete row');
      expect(fitted.text).toContain("Retry this symbol alone.");
      expect(fitted.meta).toMatchObject({ deliveryStatus: "truncated", usageDelivery: {
        scanComplete: false, coverageComplete: false, stopReason: "file_scan_limit",
        discoveredRows: 3, deliveredRows: 2
      } });
      expect(fitted.deliveredRanges).toEqual([{ path: "src/calls.ts", side: "head", lineRange: [1, 2] }]);
      const rejected = packUsageToolResult(result, 1);
      expect(rejected).toMatchObject({ isError: true, errorCode: "budget_exhausted", deliveredRanges: [] });
      expect(rejected.text).toContain("Retry with one symbol at a time.");
    } finally { fixture.dispose(); }
  });

  it("repacks cached groups and resumes each cursor at its own first unread row", async () => {
    const fixture = await textRepository({
      "src/first.ts": Array.from({ length: 16 }, (_, index) => `first(${index});`).join("\n"),
      "src/second.ts": Array.from({ length: 16 }, (_, index) => `second(${index});`).join("\n")
    });
    try {
      const tool = buildFindUsagesTool(fixture.tools);
      const signal = new AbortController().signal;
      const filters = { source: { kind: "head" }, scope: "all", pathGlob: "src/**" };
      const args = { symbols: ["first", "second"], ...filters };
      const cache = createToolResultCache();
      const run = vi.fn(() => tool.execute(args, signal));
      const request = { toolName: tool.name, args, run };
      const canonical = (await cache.execute(request)).result;
      const cut = packUsageToolResult(canonical, 2_400);
      const cached = await cache.execute(request);
      expect(run).toHaveBeenCalledOnce();
      expect(cached.status).toBe("hit");
      expect(packUsageToolResult(cached.result, 2_400)).toEqual(cut);
      expect(packUsageToolResult(cached.result, 100_000).text).toBe(canonical.text);
      expect(cut.text.length).toBeLessThanOrEqual(2_400);
      const continuations = [...cut.text.matchAll(/delivered (\d+) of 16 discovered rows[^]*?Continue with cursor ([\w-]+)/gu)];
      expect(continuations).toHaveLength(2);
      for (const [index, [, count, cursor]] of continuations.entries()) {
        const { name, page } = canonical.usagePages![index]!;
        const delivered = Number(count);
        expect(delivered).toBeGreaterThan(0);
        expect(delivered).toBeLessThan(16);
        expect(cursor).toBe(page.entries[delivered]!.cursor);
        const resumed = await tool.execute({ symbols: [name], cursor, ...filters }, signal);
        expect(resumed.usagePages?.[0]?.page.entries).toEqual(page.entries.slice(delivered));
        for (const wrong of [{ symbols: ["wrong"] }, { source: { kind: "base" } },
          { scope: "tests" }, { pathGlob: "elsewhere/**" }]) {
          expect(await tool.execute({ symbols: [name], cursor, ...filters, ...wrong }, signal))
            .toMatchObject({ isError: true, errorCode: "invalid_args" });
        }
      }
    } finally { fixture.dispose(); }
  });

  it("stops the batch when its shared signal aborts", async () => {
    const fixture = await textRepository({ "src/calls.ts": "first();\n" });
    try {
      const controller = new AbortController();
      const page = await fixture.tools.findUsages("first");
      const findUsages = vi.fn(async () => {
        controller.abort();
        return page;
      });
      const tool = buildFindUsagesTool({ findUsages } as unknown as RepositoryTools);
      await expect(tool.execute({ symbols: ["first", "second"] }, controller.signal)).rejects.toMatchObject({ code: "llm_call_failed" });
      expect(findUsages).toHaveBeenCalledExactlyOnceWith("first", { signal: controller.signal });
    } finally { fixture.dispose(); }
  });

  it("pages source-backed calls and text leads without gaps, and binds cursors to the lookup", async () => {
    const fixture = await textRepository({
      "src/caller.ts": 'import { run as invoke } from "./worker";\nexport function caller() { invoke(); invoke(); }\n',
      "src/worker.ts": 'export function run() {}\n',
      "src/esm.ts": 'import { run } from "./worker.js";\nexport function call() { run(); }\n',
      "src/long.ts": `export function long() { run(); /* ${"x".repeat(2_100)} */ }\n`,
      "src/nested.ts": 'function outer() {\n  run();\n  consume(() => run());\n  run();\n}\n',
      "src/textmixed.ts": '// run first\nexport function mixed() { run(); return "run"; }\n',
      "src/worker.test.ts": 'import { run } from "./worker";\ntest("run", () => run());\n',
      "docs/guide.md": 'run appears here\n'
    }, { "src/worker.ts": 'export function run() { return 1; }\n' });
    try {
      const head = git(fixture.repo, ["rev-parse", "HEAD"]).trim();
      const base = git(fixture.repo, ["rev-parse", "HEAD^"]).trim();
      const resolver = await SourceResolver.create({ mode: "commit_range", repoRoot: fixture.repo, startCommit: base, endCommit: head,
        mergeBase: base, headSha: head, commits: [], rawDiff: "" });
      const registry = new LanguageAdapterRegistry(new TreeSitterService());
      let cursor: string | undefined;
      let finalCoverage = true;
      const positions: string[] = [];
      do {
        const page = await findUsages(resolver, registry, "run", { source: { kind: "head" }, maxRows: 1, ...(cursor ? { cursor } : {}) });
        for (const row of [...page.rows, ...page.textMatches]) positions.push(`${row.path}:${row.line}:${row.column}`);
        if (page.nextCursor) await expect(findUsages(resolver, registry, "other", { cursor: page.nextCursor })).rejects.toMatchObject({ code: "invalid_args" });
        finalCoverage = page.coverageComplete;
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(positions).size).toBe(positions.length);
      expect(positions.filter(x => x.startsWith("src/caller.ts:2:"))).toHaveLength(2);
      expect(positions.some(x => x.startsWith("docs/guide.md:1:"))).toBe(true);
      expect(positions.filter(x => x.startsWith("src/textmixed.ts:"))).toEqual([
        "src/textmixed.ts:2:27", "src/textmixed.ts:1:4", "src/textmixed.ts:2:42"
      ]);
      expect(finalCoverage).toBe(false);
      const nested = positions.filter(x => x.startsWith("src/nested.ts:"));
      expect(nested).toEqual(["src/nested.ts:2:3", "src/nested.ts:4:3", "src/nested.ts:3:17"]);
      const tests = await findUsages(resolver, registry, "run", { scope: "tests" });
      expect(tests.rows.length).toBeGreaterThan(0);
      expect(tests.rows.every(row => row.path === "src/worker.test.ts")).toBe(true);
      expect(tests.rows[0]).toMatchObject({ revision: "head", fileLines: 2 });
      const caller = await findUsages(resolver, registry, "run", { pathGlob: "src/caller.ts" });
      const viaFacade = await fixture.tools.findUsages("run", { pathGlob: "src/caller.ts" });
      expect(viaFacade.page.rows).toEqual(caller.rows);
      expect(viaFacade.meta).toMatchObject({ lookupStatus: "found", sourceUsed: "head" });
      expect(caller.rows.find(row => row.role === "call")?.bindingEvidence).toMatchObject({
        candidateModulePath: "src/worker.ts", binding: "unresolved"
      });
      const esm = await findUsages(resolver, registry, "run", { pathGlob: "src/esm.ts" });
      expect(esm.rows.find(row => row.role === "call")?.bindingEvidence).toMatchObject({
        moduleSpecifier: "./worker.js", candidateModulePath: "src/worker.ts", binding: "unresolved"
      });
      const long = await findUsages(resolver, registry, "run", { pathGlob: "src/long.ts" });
      expect(long.rows.find(row => row.role === "call")).toMatchObject({ excerptOmitted: true, line: 1 });
      expect(packUsagePage(long, "run", 4_000).text).toContain("source line omitted: too long to deliver");
      const fullText = packUsagePage(caller, "run", 100_000);
      expect(fullText.text.match(/src\/caller\.ts"@head: 2 lines/gu)).toHaveLength(1);
      expect(fullText.text).toContain('2\texport function caller() { invoke(); invoke(); }');
      const cut = Array.from({ length: fullText.text.length }, (_, n) => packUsagePage(caller, "run", n))
        .find(delivery => !delivery.isError && delivery.deliveredCount > 0 && delivery.deliveredCount < caller.entries.length)!;
      expect(cut.nextCursor).toBe(caller.entries[cut.deliveredCount]?.cursor);
      expect(cut.text).toContain(`Next row "src/caller.ts"@head:${caller.entries[cut.deliveredCount]!.row.line}:${caller.entries[cut.deliveredCount]!.row.column}`);
      const resumed = await findUsages(resolver, registry, "run", { pathGlob: "src/caller.ts", cursor: cut.nextCursor! });
      expect(resumed.entries[0]?.row).toEqual(caller.entries[cut.deliveredCount]?.row);
      expect(packUsagePage(caller, "run", 1)).toMatchObject({ isError: true, errorCode: "budget_exhausted", deliveredCount: 0 });
      const tool = buildFindUsagesTool(fixture.tools);
      const args = { symbols: ["run"], pathGlob: "src/caller.ts" };
      const cache = createToolResultCache();
      const execute = () => tool.execute(args, new AbortController().signal);
      const first = await cache.execute({ toolName: tool.name, args, run: execute });
      const budgeted = packUsageToolResult(first.result, 1);
      expect(budgeted).toMatchObject({ isError: true, errorCode: "budget_exhausted", meta: { deliveryStatus: "budget_rejected" } });
      const cached = await cache.execute({ toolName: tool.name, args, run: execute });
      expect(cached.status).toBe("hit");
      expect(packUsageToolResult(cached.result, 100_000).text).toBe(first.result.text);
      expect(first.result.isError).toBeUndefined();
      const old = await findUsages(resolver, registry, "run", { source: { kind: "base" }, pathGlob: "src/worker.ts" });
      expect(old.rows[0]).toMatchObject({ revision: "base", excerpt: "export function run() {}" });
      const noMatch = await findUsages(resolver, registry, "neverAppearsHere");
      expect(noMatch).toMatchObject({ entries: [], scanComplete: true, coverageComplete: true, candidateFiles: 0 });
      expect(packUsagePage(noMatch, "neverAppearsHere", 4_000).isError).toBeUndefined();
      const aborted = new AbortController();
      aborted.abort();
      await expect(tool.execute(args, aborted.signal)).rejects.toMatchObject({ code: "llm_call_failed" });
    } finally { fixture.dispose(); }
  });
});
