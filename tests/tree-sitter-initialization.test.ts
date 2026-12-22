import { expect, it, vi } from "vitest";
import { Parser, type Tree } from "web-tree-sitter";
import { TreeSitterService } from "../src/repo/tree-sitter/tree-sitter-service.js";
import type { ParsedFile } from "../src/types.js";

function rootNode(parsed: ParsedFile) {
  return (parsed.tree as Tree | undefined)?.rootNode;
}

it("shares one WASM initialization across overlapping cold services", async () => {
  const initialize = Parser.init.bind(Parser);
  const parserInit = vi.spyOn(Parser, "init").mockRejectedValueOnce(new Error("WASM unavailable"));
  const typescript = {
    path: "sample.ts",
    language: "typescript",
    source: { kind: "head" } as const,
    content: "export function example(n: number) { return n + 1; }"
  };
  try {
    const unsuccessful = await new TreeSitterService().parse(typescript);
    expect(unsuccessful.tree).toBeUndefined();

    // Hold the retry until a second review reaches initialization. They use
    // different grammars, so replacing the WASM heap would invalidate the
    // first review's grammar and cached tree.
    let releaseInitialization!: () => void;
    const hold = new Promise<void>((resolve) => { releaseInitialization = resolve; });
    parserInit.mockImplementation(async (options) => {
      await hold;
      await initialize(options);
    });
    const first = new TreeSitterService();
    const second = new TreeSitterService();
    const firstParse = first.parse(typescript);
    const secondParse = second.parse({
      path: "sample.py",
      language: "python",
      source: { kind: "head" },
      content: "class Example:\n    def value(self):\n        return 1\n"
    });
    const attemptsBeforeRelease = parserInit.mock.calls.length - 1;
    releaseInitialization();
    const [ts, py] = await Promise.all([firstParse, secondParse]);

    expect(attemptsBeforeRelease).toBe(1);
    expect(rootNode(ts)?.type).toBe("program");
    expect(rootNode(py)?.type).toBe("module");
    expect(rootNode(await first.parse(typescript))?.toString()).toContain("function_declaration");
    const fresh = await first.parse({ ...typescript, content: `${typescript.content}\n` });
    expect(rootNode(fresh)?.toString()).toContain("function_declaration");
  } finally {
    parserInit.mockRestore();
  }
});
