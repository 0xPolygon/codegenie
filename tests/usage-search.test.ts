import { describe, expect, it } from "vitest";
import { textRepository } from "./helpers/text-repository.js";
import { git } from "./helpers/git.js";
import { SourceResolver } from "../src/repo/source-resolver.js";
import { LanguageAdapterRegistry } from "../src/repo/language-adapter.js";
import { TreeSitterService } from "../src/repo/tree-sitter/tree-sitter-service.js";
import { findUsages } from "../src/repo/usage-search.js";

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
      expect(page.rows.find(row => row.path === "src/module.ts" && row.line === 7)?.enclosing.name).toBe("Svc.loader");
      expect(page.rows.find(row => row.path === "src/module.ts" && row.line === 7)?.enclosing.searchName).toBe("loader");
      expect(page.rows.find(row => row.path === "src/module.ts" && row.line === 8)?.enclosing.name).toBe("Svc.field");
      const dotted = (await fixture.tools.findUsages("sessions.load")).page;
      expect(dotted.rows.filter(row => row.path === "src/module.ts").map(row => row.line)).toEqual([4, 7, 8]);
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
      const old = await findUsages(resolver, registry, "run", { source: { kind: "base" }, pathGlob: "src/worker.ts" });
      expect(old.rows[0]).toMatchObject({ revision: "base", excerpt: "export function run() {}" });
      const noMatch = await findUsages(resolver, registry, "neverAppearsHere");
      expect(noMatch).toMatchObject({ entries: [], scanComplete: true, coverageComplete: true, candidateFiles: 0 });
    } finally { fixture.dispose(); }
  });
});
