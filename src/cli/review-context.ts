import { closeSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import { CodegenieError } from "../util/errors.js";

export type ReviewContext = { description?: string; hints?: string };

const MAX_INPUT_BYTES = 64 * 1024;
const MAX_SECTION_CHARS = 4_000;
const SECTION_NAMES = { description: "Description", hints: "Review hints" } as const;
const SECTION_HEADING = /^#\s+(description|review hints)(?:\s*#+)?\s*$/iu;
const LEVEL_ONE_HEADING = /^#(?:\s|$)/u;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u;

export function parseReviewContext(text: string): ReviewContext {
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) {
    throw new CodegenieError("invalid_args", "--context input exceeds 64 KiB");
  }
  return parseSections(text);
}

export function readReviewContext(arg: string, io?: { stdinIsTTY?: boolean }): ReviewContext {
  const stdin = arg === "-";
  if (stdin && (io?.stdinIsTTY ?? isatty(0))) {
    throw new CodegenieError("invalid_args", "--context - needs piped input");
  }

  const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
  let size = 0;
  try {
    const fd = stdin ? 0 : openSync(path.resolve(arg), "r");
    try {
      while (size < buffer.length) {
        const bytesRead = readSync(fd, buffer, size, buffer.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
    } finally {
      if (!stdin) closeSync(fd);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CodegenieError("invalid_args", `--context file could not be read: ${reason}`, { cause: error });
  }
  if (size > MAX_INPUT_BYTES) {
    throw new CodegenieError("invalid_args", "--context input exceeds 64 KiB");
  }
  return parseSections(buffer.toString("utf8", 0, size));
}

function parseSections(text: string): ReviewContext {
  if (!text.trim()) {
    throw new CodegenieError("invalid_args", "--context received no content");
  }

  const sections: Partial<Record<keyof ReviewContext, string[]>> = {};
  let active: string[] | undefined;
  let fence: string | undefined;
  for (const line of text.split(/\r\n?|\n/u)) {
    if (fence === undefined && LEVEL_ONE_HEADING.test(line)) {
      const heading = SECTION_HEADING.exec(line)?.[1];
      if (heading === undefined) {
        const name = line.slice(1).trim().replace(/(?:^|\s)#+$/u, "").trimEnd();
        throw new CodegenieError("invalid_args", `unknown --context heading '${name}'; use '# Description' and '# Review hints'`);
      }
      const key = heading.toLowerCase() === "description" ? "description" : "hints";
      if (sections[key] !== undefined) {
        throw new CodegenieError("invalid_args", `duplicate --context heading '${SECTION_NAMES[key]}'`);
      }
      active = [];
      sections[key] = active;
      continue;
    }

    if (active === undefined) {
      if (line.trim()) {
        throw new CodegenieError("invalid_args", "--context text must start with '# Description' or '# Review hints'");
      }
      continue;
    }

    active.push(line);
    const marker = FENCE_LINE.exec(line);
    if (marker === null) continue;
    const delimiter = marker[1]!;
    const suffix = marker[2]!;
    if (fence === undefined) {
      if (delimiter[0] === "~" || !suffix.includes("`")) fence = delimiter;
    } else if (delimiter[0] === fence[0] && delimiter.length >= fence.length && /^[ \t]*$/u.test(suffix)) {
      fence = undefined;
    }
  }

  const context: ReviewContext = {};
  for (const key of ["description", "hints"] as const) {
    const content = sections[key]?.join("\n").trim();
    if (!content) continue;
    if (content.length > MAX_SECTION_CHARS) {
      const name = SECTION_NAMES[key].toLowerCase();
      throw new CodegenieError("invalid_args", `--context ${name} is ${content.length} characters; the limit is 4000`);
    }
    context[key] = content;
  }
  if (context.description === undefined && context.hints === undefined) {
    throw new CodegenieError("invalid_args", "--context has no description or review hints");
  }
  return context;
}
