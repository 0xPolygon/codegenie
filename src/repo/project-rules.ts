import { posix } from "node:path";
import { TOTAL_SKILL_CAP } from "../skills/prompt-builder.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import type { SourceResolver } from "./source-resolver.js";

const RULE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_LOAD_BYTES = 48_000;

export type ProjectRuleFile = { path: string; blobSha: string; text: string; cutAtLoad: boolean };
export type ProjectRuleBlock = { text: string; paths: string[]; cutPaths: string[] };
export type ProjectRules = {
  files: ProjectRuleFile[];
  blockFor(path: string): ProjectRuleBlock | undefined;
};

export async function loadProjectRules(
  resolver: SourceResolver,
  reviewedPaths: string[],
  telemetry: TelemetryRecorder,
  signal?: AbortSignal
): Promise<ProjectRules | undefined> {
  const wanted = new Set(reviewedPaths.flatMap(rulePathsFor));
  if (wanted.size === 0) return undefined;
  const skipped = (reason: string, path?: string) => telemetry.event({
    stage: 4, level: "debug", message: "project_rules_skipped", ...(path ? { file: path } : {}), data: { reason }
  });
  signal?.throwIfAborted();
  let headPaths: Set<string>;
  try {
    headPaths = new Set(await resolver.listFiles());
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    signal?.throwIfAborted();
    skipped("tree_unavailable");
    return undefined;
  }

  const head = resolver.binding.headCommit;
  const files = new Map<string, ProjectRuleFile>();
  for (const path of wanted) {
    signal?.throwIfAborted();
    if (!headPaths.has(path)) continue;
    try {
      const entry = await resolver.git.lsTreeEntry(head, path);
      signal?.throwIfAborted();
      if (entry?.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
        skipped("not_regular", path);
        continue;
      }
      const text = await resolver.git.catFilePrefix(head, path, { maxBytes: MAX_LOAD_BYTES, maxLines: MAX_LOAD_BYTES });
      signal?.throwIfAborted();
      if (text.includes("\0")) {
        skipped("contains_nul", path);
        continue;
      }
      const cutAtLoad = Buffer.byteLength(text) >= MAX_LOAD_BYTES;
      if (!cutAtLoad && text.trim().length === 0) {
        skipped("empty", path);
        continue;
      }
      files.set(path, { path, blobSha: entry.oid, text, cutAtLoad });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      signal?.throwIfAborted();
      skipped("unreadable", path);
    }
  }
  signal?.throwIfAborted();
  if (files.size === 0) return undefined;

  const loaded = [...files.values()];
  telemetry.event({
    stage: 4, level: "info", message: "project_rules_loaded",
    data: { files: loaded.map(({ path, blobSha, text, cutAtLoad }) => ({ path, blobSha, chars: text.length, cutAtLoad })) }
  });
  const blocks = new Map<string, ProjectRuleBlock | undefined>();
  return {
    files: loaded,
    blockFor(path) {
      const directory = posix.dirname(path);
      if (!blocks.has(directory)) {
        const applicable = rulePathsFor(path).flatMap(rulePath => {
          const file = files.get(rulePath);
          return file === undefined ? [] : [file];
        });
        blocks.set(directory, applicable.length > 0 ? buildBlock(applicable) : undefined);
      }
      return blocks.get(directory);
    }
  };
}

function rulePathsFor(path: string): string[] {
  // Paths from the diff and normalized anchors are repository-relative Git paths.
  if (path.startsWith("/") || path.split("/").includes("..")) return [];
  const paths: string[] = [];
  let directory = posix.dirname(path);
  while (directory !== ".") {
    paths.push(...RULE_NAMES.map(name => `${directory}/${name}`));
    directory = posix.dirname(directory);
  }
  paths.push(...RULE_NAMES);
  return paths;
}

function buildBlock(files: ProjectRuleFile[]): ProjectRuleBlock {
  const paths = files.map(file => file.path);
  const headers = files.map(file => `File: ${file.path}\n`);
  const texts = files.map(file => file.text.replace(/\r?\n$/u, ""));
  const separators = (files.length - 1) * 2;
  const fullLength = headers.reduce((length, header, index) => length + header.length + texts[index]!.length, separators);
  if (fullLength <= TOTAL_SKILL_CAP && files.every(file => !file.cutAtLoad)) {
    return { text: headers.map((header, index) => header + texts[index]).join("\n\n"), paths, cutPaths: [] };
  }
  const cutPaths: string[] = [];
  const parts: string[] = [];
  let remaining = TOTAL_SKILL_CAP;
  for (const [index, file] of files.entries()) {
    const header = headers[index]!;
    const text = texts[index]!;
    const whole = header + text;
    const tail = paths.slice(index + 1);
    const reserve = tail.length ? omittedMarker(tail, remaining).length + 2 : 0;
    const available = remaining - reserve;
    if (!file.cutAtLoad && whole.length <= available) {
      parts.push(whole);
      remaining -= whole.length + 2;
      continue;
    }

    // Only end at a complete delivered line. A byte-capped source can end in
    // the middle of a line, so that partial line is never counted as shown.
    let end = 0;
    let line = 1;
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", newline + 1)) {
      if (header.length + newline + 1 + cutMarker(file.path, line + 1).length > available) break;
      end = newline + 1;
      line++;
    }
    if (end > 0) {
      const retained = header + text.slice(0, end) + cutMarker(file.path, line);
      parts.push(retained);
      cutPaths.push(file.path);
      if (tail.length > 0) parts.push(omittedMarker(tail, remaining - retained.length - 2));
      cutPaths.push(...tail);
    } else {
      parts.push(omittedMarker(paths.slice(index), remaining));
      cutPaths.push(...paths.slice(index));
    }
    break;
  }
  return { text: parts.join("\n\n"), paths, cutPaths };
}

function cutMarker(path: string, line: number): string {
  return `[${path} is cut here; read it from line ${line} with the repository read tools]`;
}

function omittedMarker(paths: string[], available: number): string {
  const marker = `[not shown: ${paths.join(", ")}; read them from line 1 with the repository read tools]`;
  if (marker.length <= available) return marker;
  return "[More project rule files are not shown; list and read them from line 1 with the repository read tools]";
}

// Accept presentation differences while preserving the cited words. Only the
// repository's canonical relative paths can match the scoped file list.
const RULE_CITATION = /(?:\*\*)?\bRule\b(?:\*\*)?[ \t]+\(([^\r\n]+?)\)[ \t]*:(?:\*\*)?\s*(?:"((?:\\["\\]|\\(?!["\\])|[^"\\])+)"|“([^”]+)”)/gu;
const TRAILING_LINE = /(?::\d+(?:[-–]\d+|:\d+)?|,[ \t]*lines?[ \t]+\d+(?:[-–]\d+)?)$/iu;

export function parseRuleCitations(text: string): Array<{ path: string; quote: string }> {
  return [...text.matchAll(RULE_CITATION)].map(match => ({
    path: match[1]!.trim().replace(TRAILING_LINE, "").replace(/^(`+)(.*?)\1$/u, "$2").trim()
      .replace(TRAILING_LINE, "").replace(/^(?:\.\/)+/u, ""),
    quote: match[2] ?? match[3]!
  }));
}

export function parseRuleCitation(text: string): { path: string; quote: string } | undefined {
  return parseRuleCitations(text)[0];
}
