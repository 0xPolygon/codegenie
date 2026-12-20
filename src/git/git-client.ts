import type { CommitInfo, SearchResult } from "../types.js";
import { CodegenieError } from "../util/errors.js";
import { redactThenTruncate } from "../telemetry/redaction.js";
import {
  assertSafeGlob,
  assertSafeLogRange,
  assertSafePathspec,
  assertSafeCommitRevision,
  assertSafeRef,
  assertSafeRefspec,
  runGit,
  runGitCapped,
  type GitEnvironment,
  type GitCommandOptions,
  type GitCappedCommandOptions
} from "./subprocess.js";

export type GrepPosition = Pick<SearchResult, "path" | "line">;
export type GrepResults = SearchResult[] & { omittedLines?: number; firstOmitted?: GrepPosition; emptyScope?: boolean };
type GrepOptions = {
  glob?: string; paths?: string[]; maxResults?: number; caseSensitive?: boolean; fixedString?: boolean; word?: boolean;
  startAt?: GrepPosition;
  positioned?: boolean;
  includeOversizedMatches?: boolean;
  timeoutMs?: number;
};

export interface GitClient {
  revParse(ref: string): Promise<string>;
  catFile(ref: string, path: string): Promise<string>;
  lsTree(ref: string): Promise<string[]>;
  lsFiles(paths: string[]): Promise<string[]>;
  grep(
    ref: string,
    pattern: string,
    opts?: GrepOptions
  ): Promise<GrepResults>;
  mergeBase(a: string, b: string): Promise<string>;
  log(range: string): Promise<CommitInfo[]>;
  diff(base: string, head: string): Promise<string>;
  fetch(refspec: string): Promise<void>;
  isShallow(): Promise<boolean>;
}

export type GitRemote = {
  name: string;
  url: string;
};

export type GitTreeEntry = {
  mode: string;
  type: string;
  oid: string;
};

export interface InternalGitClient extends GitClient {
  grepFiles?(ref: string, literal: string, signal?: AbortSignal): Promise<string[]>;
  currentBranch(): Promise<string | undefined>;
  isInsideWorktree(): Promise<boolean>;
  repoRoot(): Promise<string>;
  commitExists(sha: string): Promise<boolean>;
  resolveBranch(name: string): Promise<{ sha: string; ref: string } | undefined>;
  remotes(): Promise<GitRemote[]>;
  fetchFrom(remote: string, refspec: string, opts?: { deepen?: number }): Promise<void>;
  deleteRef(ref: string): Promise<void>;
  listRefs(prefix: string): Promise<string[]>;
  lsTreeEntry(ref: string, path: string): Promise<GitTreeEntry | undefined>;
  emptyTreeSha(): Promise<string>;
  firstParent(sha: string): Promise<string | undefined>;
  parentShas(sha: string): Promise<string[]>;
  checkIgnored(paths: string[]): Promise<Set<string>>;
  catFilePrefix(ref: string, path: string, opts: { maxBytes: number; maxLines: number }): Promise<string>;
}

type CreateGitClientOptions = {
  defaultRemote?: string;
  gitEnv?: GitEnvironment;
};

const LOG_FORMAT = "%H%x1f%an%x1f%aI%x1f%s%x1f%b%x1e";
const DIFF_FLAGS = [
  "-c",
  "core.quotepath=off",
  "-c",
  "diff.mnemonicPrefix=false",
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--unified=3",
  "--find-renames",
  "--find-copies",
  "--diff-algorithm=myers",
  "--src-prefix=a/",
  "--dst-prefix=b/"
];

export function createGitClient(repoRoot: string, opts: CreateGitClientOptions = {}): InternalGitClient {
  let emptyTree: string | undefined;
  const defaultRemote = opts.defaultRemote ?? "origin";
  const environment = opts.gitEnv === undefined ? {} : { gitEnv: opts.gitEnv };
  const run = (args: string[], options: GitCommandOptions = {}) =>
    runGit(repoRoot, args, { ...options, ...environment });
  const runCapped = (args: string[], options: GitCappedCommandOptions) =>
    runGitCapped(repoRoot, args, { ...options, ...environment });

  return {
    async grepFiles(ref: string, literal: string, signal?: AbortSignal): Promise<string[]> {
      assertSafeRef(ref);
      const stdout = await run(["grep", "-I", "-l", "-z", "-F", "-e", literal, ref, "--"], {
        allowedExitCodes: [0, 1], stripFinalNewline: false, errorCode: "git_ref_missing", maxBuffer: 8 * 1024 * 1024,
        ...(signal ? { signal } : {})
      });
      const prefix = `${ref}:`;
      return splitNul(stdout).map(entry => {
        if (!entry.startsWith(prefix)) throw new CodegenieError("git_ref_missing", "unexpected git grep filename output");
        return entry.slice(prefix.length);
      });
    },
    async revParse(ref: string): Promise<string> {
      assertSafeCommitRevision(ref);
      return trimSha(
        await run(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
          errorCode: "git_ref_missing"
        })
      );
    },

    async catFile(ref: string, filePath: string): Promise<string> {
      assertSafeRef(ref);
      assertSafePathspec(filePath);
      return run(["cat-file", "blob", `${ref}:${filePath}`], {
        stripFinalNewline: false,
        errorCode: "git_ref_missing"
      });
    },

    async lsTree(ref: string): Promise<string[]> {
      assertSafeRef(ref);
      const stdout = await run(["ls-tree", "-r", "-z", "--name-only", ref, "--"], {
        stripFinalNewline: false,
        errorCode: "git_ref_missing"
      });
      return splitNul(stdout);
    },

    async lsFiles(paths: string[]): Promise<string[]> {
      if (paths.length === 0) {
        return [];
      }
      for (const filePath of paths) {
        assertSafePathspec(filePath);
      }
      const stdout = await run(["ls-files", "-z", "--", ...paths.map(filePath => `:(literal)${filePath}`)], {
        stripFinalNewline: false,
        errorCode: "invalid_args"
      });
      return splitNul(stdout);
    },

    async grep(
      ref: string,
      pattern: string,
      grepOpts: GrepOptions = {}
    ): Promise<GrepResults> {
      assertSafeRef(ref);
      if (grepOpts.glob !== undefined) {
        assertSafeGlob(grepOpts.glob);
      }
      if (!grepOpts.fixedString && hasUnsupportedEreSyntax(pattern)) {
        throw new CodegenieError("invalid_args", "query uses unsupported regex syntax. Use POSIX ERE (e.g. name|other, [0-9], [[:space:]]); lookarounds and Perl digit classes are unsupported.", { context: { reason: "invalid_search_regex" } });
      }
      const maxResults = grepOpts.maxResults ?? 50;
      const startAt = grepOpts.startAt;
      const startPath = startAt ? Buffer.from(startAt.path) : undefined;
      if ((grepOpts.paths?.length ?? 0) > 20_000) throw new CodegenieError("budget_exhausted",
        "pathGlob expands to more than 20000 tracked paths; narrow the scope before searching (no files searched)",
        { context: { reason: "search_scope_limit" } });
      const chunks: string[][] = [[]];
      let chunkBytes = 0;
      for (const path of grepOpts.paths ?? []) {
        assertSafePathspec(path);
        const bytes = Buffer.byteLength(path) + 16;
        if (bytes > 24_000) throw new CodegenieError("budget_exhausted", "search path exceeds argument allowance; narrow pathGlob");
        if (chunkBytes + bytes > 24_000 || chunks[chunks.length - 1]!.length >= 256) {
          chunks.push([]);
          chunkBytes = 0;
        }
        chunks[chunks.length - 1]!.push(`:(literal)${path}`);
        chunkBytes += bytes;
      }
      const results: GrepResults = [];
      let omittedLines = 0;
      for (const paths of chunks) {
        const oversizedHits: SearchResult[] = [];
        const parseLine = (line: string) => parseGrepLine(line, ref, grepOpts.positioned);
        const args = ["grep", "-I", "-n", "--column", "--no-color",
          ...(grepOpts.positioned ? ["-z"] : []),
          grepOpts.fixedString === true ? "-F" : "-E",
          ...(grepOpts.word === true ? ["-w"] : []),
          ...(grepOpts.caseSensitive === false ? ["-i"] : []),
          "-e", pattern, ref, "--",
          ...paths,
          // Still ask Git to compile ERE when the selected scope is empty.
          ...(grepOpts.paths?.length === 0 ? [":(exclude,glob)**"] : []),
          ...(grepOpts.glob !== undefined ? [`:(glob)${grepOpts.glob}`] : [])];
        let stdout: string;
        try {
          stdout = await runCapped(args, {
            maxBytes: Math.max(64 * 1024, (maxResults - results.length) * 1024),
            maxLines: maxResults - results.length,
            lineLimitBytes: 32 * 1024,
            ...(grepOpts.positioned ? { nulHeaderFields: 3 } : {}),
            ...(startAt && startPath ? { includeLine: prefix => {
              const hit = parseLine(prefix);
              if (!hit) return false;
              const pathOrder = Buffer.compare(Buffer.from(hit.path), startPath);
              return pathOrder > 0 || (pathOrder === 0 && hit.line >= startAt.line);
            } } : {}),
            onOmittedLine: (prefix, oversized) => {
              const hit = parseLine(prefix);
              if (oversized && grepOpts.includeOversizedMatches && hit && hit.column && oversizedHits.length < maxResults - results.length) {
                oversizedHits.push({ ...hit, matchText: "", oversized: true, excerpt: true });
                return;
              }
              omittedLines++;
              if (!results.firstOmitted && hit) results.firstOmitted = { path: hit.path, line: hit.line };
            },
            ...(grepOpts.timeoutMs !== undefined ? { timeoutMs: grepOpts.timeoutMs } : {}),
            allowedExitCodes: [0, 1], errorCode: "git_ref_missing"
          });
        } catch (error) {
          const stderr = error instanceof CodegenieError ? String(error.context?.stderr ?? "") : "";
          if (/^fatal: (?:command line, |-e option, )/u.test(stderr)) {
            throw new CodegenieError("invalid_args", invalidEreMessage(redactThenTruncate(stderr, 300)), { cause: error, context: { reason: "invalid_search_regex" } });
          }
          throw error;
        }
        const records = grepOpts.positioned ? (stdout.match(/[^\0]+\0\d+\0\d+\0[^\n]*(?:\n|$)/gu) ?? [])
          : stdout.split("\n").filter(Boolean);
        const hits = records.map(parseLine).filter((result): result is SearchResult => result !== undefined);
        if (oversizedHits.length) {
          hits.push(...oversizedHits);
          hits.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)) || a.line - b.line);
        }
        results.push(...hits.slice(0, maxResults - results.length));
        if (results.length >= maxResults) break;
      }
      if (omittedLines) results.omittedLines = omittedLines;
      return results;
    },

    async mergeBase(a: string, b: string): Promise<string> {
      assertSafeRef(a, "merge-base ref");
      assertSafeRef(b, "merge-base ref");
      return trimSha(
        await run(["merge-base", a, b], {
          errorCode: "git_ref_missing"
        })
      );
    },

    async log(range: string): Promise<CommitInfo[]> {
      assertSafeLogRange(range);
      const stdout = await run(
        ["log", "--no-show-signature", "--date=iso-strict", `--format=${LOG_FORMAT}`, range, "--"],
        { errorCode: "git_ref_missing" }
      );
      return parseLog(stdout);
    },

    async diff(base: string, head: string): Promise<string> {
      assertSafeRef(base, "diff base");
      assertSafeRef(head, "diff head");
      try {
        return await run([...DIFF_FLAGS, base, head, "--"], {
          stripFinalNewline: false,
          errorCode: "git_ref_missing"
        });
      } catch (error) {
        if (error instanceof CodegenieError && error.context?.isMaxBuffer === true) {
          throw new CodegenieError("diff_parse_failed", error.message, {
            context: error.context,
            cause: error
          });
        }
        throw error;
      }
    },

    async fetch(refspec: string): Promise<void> {
      assertSafeRef(defaultRemote, "default remote");
      assertSafeRefspec(refspec);
      await run(["fetch", defaultRemote, refspec], {
        network: true,
        errorCode: "git_fetch_failed"
      });
    },

    async isShallow(): Promise<boolean> {
      const stdout = await run(["rev-parse", "--is-shallow-repository"], {
        errorCode: "git_ref_missing"
      });
      return stdout.trim() === "true";
    },

    async currentBranch(): Promise<string | undefined> {
      const stdout = await run(["rev-parse", "--abbrev-ref", "HEAD"], {
        errorCode: "git_ref_missing"
      });
      const branch = stdout.trim();
      return branch === "HEAD" ? undefined : branch;
    },

    async isInsideWorktree(): Promise<boolean> {
      try {
        const stdout = await run(["rev-parse", "--is-inside-work-tree"], {
          errorCode: "not_git_worktree"
        });
        return stdout.trim() === "true";
      } catch {
        return false;
      }
    },

    async repoRoot(): Promise<string> {
      return run(["rev-parse", "--show-toplevel"], {
        errorCode: "not_git_worktree"
      });
    },

    async commitExists(sha: string): Promise<boolean> {
      assertSafeRef(sha, "commit sha");
      try {
        await run(["cat-file", "-e", `${sha}^{commit}`], {
          errorCode: "git_ref_missing"
        });
        return true;
      } catch (error) {
        if (error instanceof CodegenieError && error.code === "git_ref_missing") {
          return false;
        }
        throw error;
      }
    },

    async resolveBranch(name: string): Promise<{ sha: string; ref: string } | undefined> {
      assertSafeRef(name, "branch name");
      const localRef = `refs/heads/${name}`;
      const local = await tryRevParse(localRef);
      if (local) {
        return { sha: local, ref: localRef };
      }

      for (const remote of orderRemotes(await this.remotes())) {
        const remoteRef = `refs/remotes/${remote.name}/${name}`;
        const remoteSha = await tryRevParse(remoteRef);
        if (remoteSha) {
          return { sha: remoteSha, ref: remoteRef };
        }
      }
      return undefined;
    },

    async remotes(): Promise<GitRemote[]> {
      const stdout = await run(["remote", "-v"], {
        allowedExitCodes: [0],
        errorCode: "git_ref_missing"
      });
      const seen = new Map<string, GitRemote>();
      for (const line of stdout.split("\n")) {
        const match = /^(?<name>\S+)\s+(?<url>\S+)\s+\((?:fetch|push)\)$/.exec(line);
        const name = match?.groups?.name;
        const url = match?.groups?.url;
        if (name !== undefined && url !== undefined && !seen.has(name)) {
          seen.set(name, { name, url });
        }
      }
      return [...seen.values()];
    },

    async fetchFrom(remote: string, refspec: string, fetchOpts: { deepen?: number } = {}): Promise<void> {
      assertSafeRef(remote, "remote");
      assertSafeRefspec(refspec);
      const args = ["fetch"];
      if (fetchOpts.deepen !== undefined) {
        args.push(`--deepen=${fetchOpts.deepen}`);
      }
      args.push(remote, refspec);
      await run(args, { network: true, errorCode: "git_fetch_failed" });
    },

    async deleteRef(ref: string): Promise<void> {
      assertSafeRef(ref);
      await run(["update-ref", "-d", ref], {
        allowedExitCodes: [0, 1],
        errorCode: "git_ref_missing"
      });
    },

    async listRefs(prefix: string): Promise<string[]> {
      assertSafeRef(prefix, "ref prefix");
      const stdout = await run(["for-each-ref", "--format=%(refname)", prefix], {
        errorCode: "git_ref_missing"
      });
      return stdout.split("\n").filter(Boolean);
    },

    async lsTreeEntry(ref: string, filePath: string): Promise<GitTreeEntry | undefined> {
      assertSafeRef(ref);
      assertSafePathspec(filePath);
      const stdout = await run(["ls-tree", ref, "--", `:(literal)${filePath}`], {
        errorCode: "git_ref_missing"
      });
      const line = stdout.split("\n").find(Boolean);
      if (!line) {
        return undefined;
      }
      const match = /^(?<mode>\d+)\s+(?<type>\S+)\s+(?<oid>[0-9a-fA-F]+)\t/.exec(line);
      const mode = match?.groups?.mode;
      const type = match?.groups?.type;
      const oid = match?.groups?.oid;
      return mode !== undefined && type !== undefined && oid !== undefined ? { mode, type, oid } : undefined;
    },

    async emptyTreeSha(): Promise<string> {
      emptyTree ??= trimSha(
        await run(["hash-object", "-t", "tree", "/dev/null"], {
          errorCode: "git_ref_missing"
        })
      );
      return emptyTree;
    },

    async firstParent(sha: string): Promise<string | undefined> {
      assertSafeRef(sha, "commit sha");
      try {
        return trimSha(
          await run(["rev-parse", "--verify", `${sha}^1`], {
            errorCode: "git_ref_missing"
          })
        );
      } catch (error) {
        if (error instanceof CodegenieError && error.code === "git_ref_missing") {
          return undefined;
        }
        throw error;
      }
    },

    async parentShas(sha: string): Promise<string[]> {
      assertSafeRef(sha, "commit sha");
      const stdout = await run(["cat-file", "-p", sha], {
        stripFinalNewline: false,
        errorCode: "git_ref_missing"
      });
      return stdout
        .split("\n")
        .slice(0, commitHeaderLineCount(stdout))
        .filter((line) => line.startsWith("parent "))
        .map((line) => line.slice("parent ".length).trim())
        .filter(Boolean);
    },

    async checkIgnored(paths: string[]): Promise<Set<string>> {
      if (paths.length === 0) {
        return new Set();
      }
      for (const filePath of paths) {
        assertSafePathspec(filePath);
      }
      const stdout = await run(["check-ignore", "--no-index", "--stdin", "-z"], {
        input: `${paths.join("\0")}\0`,
        stripFinalNewline: false,
        allowedExitCodes: [0, 1],
        errorCode: "git_ref_missing"
      });
      return new Set(splitNul(stdout));
    },

    async catFilePrefix(
      ref: string,
      filePath: string,
      prefixOpts: { maxBytes: number; maxLines: number }
    ): Promise<string> {
      assertSafeRef(ref);
      assertSafePathspec(filePath);
      return runCapped(["cat-file", "blob", `${ref}:${filePath}`], {
        maxBytes: prefixOpts.maxBytes,
        maxLines: prefixOpts.maxLines,
        errorCode: "git_ref_missing"
      });
    }
  };

  async function tryRevParse(ref: string): Promise<string | undefined> {
    try {
      return await (createGitClient(repoRoot, opts).revParse(ref));
    } catch (error) {
      if (error instanceof CodegenieError && error.code === "git_ref_missing") {
        return undefined;
      }
      throw error;
    }
  }
}

function commitHeaderLineCount(stdout: string): number {
  const lines = stdout.split("\n");
  const blankIndex = lines.findIndex((line) => line === "");
  return blankIndex === -1 ? lines.length : blankIndex;
}

function parseLog(stdout: string): CommitInfo[] {
  return stdout
    .split("\x1e")
    .map((record) => record.replace(/^\n/u, ""))
    .filter((record) => record.trim().length > 0)
    .map((record) => {
      const fields = record.split("\x1f");
      const [sha, authorName, authoredAt, title, body = ""] = fields;
      if (!sha || !title) {
        throw new CodegenieError("git_ref_missing", "failed to parse git log output");
      }
      return {
        sha,
        title,
        body: body.replace(/\n$/u, ""),
        ...(authorName ? { authorName } : {}),
        ...(authoredAt ? { authoredAt } : {})
      };
    });
}

function parseGrepLine(line: string, ref: string, positioned = false): SearchResult | undefined {
  const pathPrefix = `${ref}:`;
  const match = positioned
    ? /^(?<path>[^\0]+)\0(?<line>\d+)\0(?<column>\d+)\0(?<text>[^\n]*)\n?$/u.exec(line)
    : /^(?<path>.*?):(?<line>\d+):(?<column>\d+):(?<text>.*)$/u.exec(line);
  if (!match?.groups) {
    return undefined;
  }
  const rawPath = match.groups.path ?? "";
  return {
    path: rawPath.startsWith(pathPrefix) ? rawPath.slice(pathPrefix.length) : rawPath,
    line: Number(match.groups.line ?? "0"),
    column: Number(match.groups.column ?? "0"),
    matchText: match.groups.text ?? ""
  };
}

function splitNul(stdout: string): string[] {
  return stdout.split("\0").filter(Boolean);
}

function trimSha(stdout: string): string {
  return stdout.trim();
}

function orderRemotes(remotes: GitRemote[]): GitRemote[] {
  return [...remotes].sort((a, b) => {
    if (a.name === "origin") {
      return -1;
    }
    if (b.name === "origin") {
      return 1;
    }
    return a.name.localeCompare(b.name);
  });
}

export function invalidEreMessage(detail: string): string {
  return `query is invalid POSIX ERE: ${detail}. Check brackets and parentheses. Escape literal punctuation, for example name\\( or return \\{. Use name|other for alternatives.`;
}

// Detect recognizable dialect mistakes without using JavaScript to validate ERE.
// Escaped punctuation and character-class contents remain literal.
function hasUnsupportedEreSyntax(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      if (!inClass && /[dD]/u.test(pattern[i + 1] ?? "")) return true;
      i++;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (!inClass && char === "(" && pattern[i + 1] === "?") return true;
  }
  return false;
}
