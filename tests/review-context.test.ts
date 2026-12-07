import { execFile, execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseReviewCommand } from "../src/cli/review-command.js";
import { parseReviewContext, readReviewContext } from "../src/cli/review-context.js";
import { buildIntentSignals } from "../src/pipeline/intent-signals.js";

const invalidArgs = (message: string | RegExp) => expect.objectContaining({
  code: "invalid_args", message: typeof message === "string" ? message : expect.stringMatching(message)
});

describe("review context Markdown", () => {
  it("accepts either section alone or both in any order, ignoring heading case and trim", () => {
    expect(parseReviewContext("\n# DESCRIPTION ##\r\n\r\n  Plan text.  \r\n")).toEqual({ description: "Plan text." });
    expect(parseReviewContext("# Review hints\n- Check callers.\n")).toEqual({ hints: "- Check callers." });
    expect(parseReviewContext("# rEvIeW hInTs\n- Check callers.\n# Description\nPlan text.\n## Sub\nDetails.\n"))
      .toEqual({ description: "Plan text.\n## Sub\nDetails.", hints: "- Check callers." });
    expect(parseReviewContext("# Description\n\n# Review hints\n- Check callers.")).toEqual({ hints: "- Check callers." });
  });

  it("keeps headings inside code fences with matching character and length rules", () => {
    const description = ["   ````sh", "# comment", "```", "# Description", "~~~~", "# unknown", "`````"];
    const hints = ["~~~~text", "# another comment", "~~~", "# Description", "~~~~ not a closing fence", "# unknown", "~~~~~"];
    expect(parseReviewContext(["# Description", "Before script", ...description, "# Review hints", ...hints].join("\n")))
      .toEqual({ description: ["Before script", ...description].join("\n"), hints: hints.join("\n") });
  });

  it.each([
    ["", "--context received no content"],
    [" \n\t\r\n", "--context received no content"],
    ["Text\n# Description\nPlan text.", "--context text must start with '# Description' or '# Review hints'"],
    ["```sh\n# Description\nPlan text.", "--context text must start with '# Description' or '# Review hints'"],
    ["# Description\nPlan text.\n# Unexpected ###", "unknown --context heading 'Unexpected'; use '# Description' and '# Review hints'"],
    ["# Description\nPlan text.\n# deScription", "duplicate --context heading 'Description'"],
    ["# Review hints\n- Check callers.\n# REVIEW HINTS", "duplicate --context heading 'Review hints'"],
    ["# Description\n\n# Review hints\n  ", "--context has no description or review hints"],
    [`# Description\n${"a".repeat(4001)}`, "--context description is 4001 characters; the limit is 4000"],
    [`# Review hints\n${"b".repeat(4001)}`, "--context review hints is 4001 characters; the limit is 4000"],
    ["é".repeat(32769), "--context input exceeds 64 KiB"]
  ].map(([input, message]) => ({ input: input!, message: message! })))("rejects invalid Markdown with $message", ({ input, message }) => {
    expect(() => parseReviewContext(input)).toThrow(invalidArgs(message));
  });

  it("applies the character limit after trimming", () => {
    const maxSection = "x".repeat(4000);
    expect(parseReviewContext(`# Description\n  ${maxSection}  \n`)).toEqual({ description: maxSection });
  });
});

describe("reading CLI review context", () => {
  let scratch: string;

  beforeAll(() => { scratch = mkdtempSync(path.join(tmpdir(), "codegenie-context-input-")); });
  afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

  const stdinReader = ["--input-type=module", "--eval", `
    import { readReviewContext } from './dist/cli/review-context.js';
    try {
      process.stdout.write(JSON.stringify(readReviewContext('-')));
    } catch (error) {
      process.stdout.write(JSON.stringify({ code: error.code, message: error.message }));
    }
  `];

  function runWithOpenPipe(args: string[], input: Buffer, env = process.env): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, args, { timeout: 5000, env }, (error, stdout) => {
        if (error) reject(error);
        else {
          try { resolve(JSON.parse(stdout)); }
          catch (parseError) { reject(parseError); }
        }
      });
      child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
      });
      child.stdin!.write(input);
    });
  }

  it("accepts 65,536 bytes and refuses 65,537 before parsing", () => {
    const file = path.join(scratch, "bytes.md");
    const context = "\n# Description\nCafé\n";
    const limit = " ".repeat(65_536 - Buffer.byteLength(context)) + context;
    writeFileSync(file, limit);
    expect(readReviewContext(file)).toEqual({ description: "Café" });
    writeFileSync(file, limit + " ");
    expect(() => readReviewContext(file)).toThrow(invalidArgs("--context input exceeds 64 KiB"));
  });

  it("refuses an oversized pipe as soon as it receives the 65,537th byte", async () => {
    // The writer stays open, so any read past the byte ceiling would time out.
    await expect(runWithOpenPipe(stdinReader, Buffer.alloc(65_537, 32))).resolves.toEqual({
      code: "invalid_args", message: "--context input exceeds 64 KiB"
    });
  }, 7000);

  it("rejects TTY input, empty files and unreadable files", () => {
    const empty = path.join(scratch, "empty.md");
    writeFileSync(empty, "");
    expect(() => readReviewContext("-", { stdinIsTTY: true })).toThrow(invalidArgs("--context - needs piped input"));
    expect(() => readReviewContext(empty)).toThrow(invalidArgs("--context received no content"));
    expect(() => readReviewContext(path.join(scratch, "missing.md"))).toThrow(invalidArgs(/^--context file could not be read: .*ENOENT/u));
  });

  it("rejects empty piped input and direct input from the null device", () => {
    const nullFd = openSync(devNull, "r");
    try {
      const empty = execFileSync(process.execPath, stdinReader, { input: "", encoding: "utf8", timeout: 5000 });
      const nullInput = execFileSync(process.execPath, stdinReader, { stdio: [nullFd, "pipe", "pipe"], encoding: "utf8", timeout: 5000 });
      for (const output of [empty, nullInput]) {
        expect(JSON.parse(output)).toEqual({ code: "invalid_args", message: "--context received no content" });
      }
    } finally {
      closeSync(nullFd);
    }
  });

  it("fills parsed context from a file", () => {
    const file = path.join(scratch, "description.md");
    writeFileSync(file, "# Description\nPlan text.\n");
    const parsed = parseReviewCommand(["review", "--uncommitted", "--context", file], {
      repoRoot: scratch, homeOverride: scratch, env: {}
    });
    expect(parsed.reviewContext).toEqual({ description: "Plan text." });
  });

  it("reads piped stdin only when explicitly requested", async () => {
    const parseCli = (withStdin: boolean) => ["--input-type=module", "--eval", `
      import { parseReviewCommand } from './dist/cli/review-command.js';
      const parsed = parseReviewCommand(${JSON.stringify(["review", "--uncommitted", ...(withStdin ? ["--context", "-"] : [])])}, {
        repoRoot: process.env.CODEGENIE_HOME, homeOverride: process.env.CODEGENIE_HOME, env: {}
      });
      process.stdout.write(JSON.stringify({ reviewContext: parsed.reviewContext }));
    `];
    const env = { ...process.env, CODEGENIE_HOME: scratch };
    const output = execFileSync(process.execPath, parseCli(true), {
      input: "# Review hints\n- Check callers.\n", encoding: "utf8", env, timeout: 5000
    });
    expect(JSON.parse(output)).toEqual({ reviewContext: { hints: "- Check callers." } });
    await expect(runWithOpenPipe(parseCli(false), Buffer.from("unrelated input"), env)).resolves.toEqual({});
  }, 7000);
});

it("attributes requester claims and gives PR and commit signals precedence under the cap", () => {
  const description = "pure refactor, no behavior change";
  expect(buildIntentSignals({ description })).toMatchObject({
    refactorLike: true,
    explicitlyBehaviorPreserving: true,
    signals: expect.arrayContaining([
      expect.objectContaining({ kind: "refactorLike", source: "description" }),
      expect.objectContaining({ kind: "explicitlyBehaviorPreserving", source: "description" })
    ])
  });

  const pr = { title: "Refactor title", body: "Refactor body" };
  const commits = Array.from({ length: 14 }, (_, index) => ({ title: `Refactor commit ${index}` }));
  const existing = buildIntentSignals({ pr, commits });
  expect(existing.signals).toHaveLength(16);
  expect(buildIntentSignals({ pr, commits, description })).toEqual(existing);
});
