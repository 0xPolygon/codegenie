import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CliDisplayExit, parseReviewCommand } from "../src/cli/review-command.js";
import { AGENT_SKILL } from "../src/cli/skill.js";
import { parseDiff } from "../src/git/diff-parser.js";
import { captureLocalReview } from "../src/git/local-review.js";
import { resolveReviewCommandTarget } from "../src/git/review-input-resolver.js";
import { commitAll, git, initRepo, nullTelemetry, writeRepoFile } from "./helpers/git.js";

const reviewRecipes = [...AGENT_SKILL.matchAll(/(?:^[ \t]*|`)(codegenie review\b[^`\r\n]*)/gmu)]
  .map(([, recipe]) => recipe!.trimEnd());

describe("agent skill review targets", () => {
  let scratch: string;
  let homeOverride: string;
  let mainCheckout: string;
  let featureCheckout: string;
  let base: string;
  let first: string;
  let last: string;

  beforeAll(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "codegenie-agent-skill-"));
    homeOverride = path.join(scratch, "home");
    mkdirSync(homeOverride);
    mainCheckout = initRepo();
    writeRepoFile(mainCheckout, "mixed.ts", "export const a = 0;\nexport const b = 0;\n");
    base = commitAll(mainCheckout, "base");
    git(mainCheckout, ["update-ref", "refs/tags/base-tag", base]);

    featureCheckout = path.join(scratch, "feature");
    git(mainCheckout, ["worktree", "add", "-b", "feature", featureCheckout, "main"]);
    writeRepoFile(featureCheckout, "first.ts", "export const first = 1;\n");
    first = commitAll(featureCheckout, "first branch change");
    writeRepoFile(featureCheckout, "last.ts", "export const last = 1;\n");
    last = commitAll(featureCheckout, "last branch change");
    git(mainCheckout, ["remote", "add", "origin", mainCheckout]);
    git(mainCheckout, ["update-ref", "refs/remotes/origin/main", first]);

    writeRepoFile(featureCheckout, "mixed.ts", "export const a = 1;\nexport const b = 0;\n");
    writeRepoFile(featureCheckout, "new.ts", "export const staged = 1;\n");
    git(featureCheckout, ["add", "--", "mixed.ts", "new.ts"]);
    writeRepoFile(featureCheckout, "mixed.ts", "export const a = 1;\nexport const b = 20;\n");
    writeRepoFile(featureCheckout, "untracked.ts", "export const untracked = 1;\n");
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(mainCheckout, { recursive: true, force: true });
  });

  function parseRecipe(recipe: string, refs: Record<string, string> = {}, repoRoot = featureCheckout) {
    expect(reviewRecipes).toContain(recipe);
    const argv = recipe.replace(/<([^>]+)>/gu, (_, placeholder: string) =>
      refs[placeholder] ?? (placeholder === "number" ? "1" : "HEAD")
    ).split(/\s+/u).slice(1);
    return parseReviewCommand(argv, { repoRoot, homeOverride, env: {} });
  }

  async function resolveRecipe(recipe: string, refs?: Record<string, string>, checkout?: string) {
    const { target, config, repoRoot } = parseRecipe(recipe, refs, checkout);
    if (target.mode === "staged" || target.mode === "uncommitted") {
      const cleanup: Array<() => Promise<void>> = [];
      try {
        const { resolved } = await captureLocalReview(target, {
          repoRoot, runsRoot: path.join(scratch, "runs"), onCleanup: (task) => cleanup.push(task)
        });
        return resolved;
      } finally {
        await Promise.all(cleanup.map((task) => task()));
      }
    }
    return resolveReviewCommandTarget(target, config, nullTelemetry(), { repoRoot });
  }

  it("resolves current and named branches against the local main before its remote", async () => {
    const current = await resolveRecipe("codegenie review --no-progress");
    const named = await resolveRecipe("codegenie review <branch> --base <base-branch> --no-progress", {
      branch: "feature", "base-branch": "main"
    }, mainCheckout);
    const branchName = await resolveRecipe("codegenie review <sha> --no-progress", { sha: "feature" });
    for (const resolved of [current, named, branchName]) {
      expect(resolved).toMatchObject({ mode: "branch", baseRef: base, mergeBase: base, headSha: last });
      expect(resolved.commits.map((commit) => commit.sha)).toEqual([last, first]);
      expect(parseDiff(resolved.rawDiff).files.map((file) => file.path)).toEqual(["first.ts", "last.ts"]);
    }
  });

  it("requires an explicit target on a detached HEAD", async () => {
    const detached = path.join(scratch, "detached");
    git(mainCheckout, ["worktree", "add", "--detach", detached, last]);
    await expect(resolveRecipe("codegenie review --no-progress", {}, detached)).rejects.toMatchObject({
      code: "invalid_args", message: expect.stringContaining("HEAD is detached")
    });
  });

  it("resolves exact base and head in either spelling, including the branch-only pass", async () => {
    const flags = await resolveRecipe("codegenie review --base <base> --head <head> --no-progress", {
      base: "base-tag", head: last
    });
    const shorthand = await resolveRecipe("codegenie review <base>...<head> --no-progress", { base: "main", head: "feature" });
    const branchOnly = await resolveRecipe("codegenie review --base <base> --head HEAD --no-progress", { base });
    for (const resolved of [flags, shorthand, branchOnly]) {
      expect(resolved).toMatchObject({ mode: "head", baseRef: base, mergeBase: base, headSha: last });
      expect(parseDiff(resolved.rawDiff).files.map((file) => file.path)).toEqual(["first.ts", "last.ts"]);
    }
  });

  it("excludes the range start unless given its parent and resolves a lone SHA against its first parent", async () => {
    const range = await resolveRecipe("codegenie review <older> HEAD --no-progress", { older: first });
    const ownRun = await resolveRecipe("codegenie review <first>^ <last> --no-progress", { first, last });
    const single = await resolveRecipe("codegenie review <sha> --no-progress", { sha: last });
    for (const resolved of [range, single]) {
      expect(resolved).toMatchObject({ mode: "commit_range", baseRef: first, headSha: last });
      expect(resolved.commits.map((commit) => commit.sha)).toEqual([last]);
      expect(parseDiff(resolved.rawDiff).files.map((file) => file.path)).toEqual(["last.ts"]);
    }
    expect(ownRun).toMatchObject({ mode: "commit_range", baseRef: base, headSha: last });
    expect(ownRun.commits.map((commit) => commit.sha)).toEqual([last, first]);
    expect(parseDiff(ownRun.rawDiff).files.map((file) => file.path)).toEqual(["first.ts", "last.ts"]);
  });

  it("uses the head form to compare against a remote-tracking ref", async () => {
    for (const baseBranch of [first, "origin/main"]) {
      await expect(resolveRecipe("codegenie review <branch> --base <base-branch> --no-progress", {
        branch: "feature", "base-branch": baseBranch
      })).rejects.toMatchObject({ code: "git_base_branch_unresolved" });
    }
    const relativeBase = await resolveRecipe("codegenie review <branch> --base <base-branch> --no-progress", {
      branch: "feature", "base-branch": "HEAD~1"
    });
    expect(relativeBase).toMatchObject({ mode: "branch", baseRef: first, mergeBase: first, headSha: last });

    const remoteBase = await resolveRecipe("codegenie review --base origin/main --head HEAD --no-progress");
    expect(remoteBase).toMatchObject({ mode: "head", baseRef: first, mergeBase: first, headSha: last });
    expect(parseDiff(remoteBase.rawDiff).files.map((file) => file.path)).toEqual(["last.ts"]);
  });

  it("includes the staged addition in both local targets and includes unstaged edits only in --uncommitted", async () => {
    const staged = await resolveRecipe("codegenie review --staged --no-progress");
    const uncommitted = await resolveRecipe("codegenie review --uncommitted --no-progress");
    expect(staged.mode).toBe("staged");
    expect(uncommitted.mode).toBe("uncommitted");
    for (const resolved of [staged, uncommitted]) {
      expect(parseDiff(resolved.rawDiff).files).toMatchObject([
        { path: "mixed.ts", status: "modified" },
        { path: "new.ts", status: "added" }
      ]);
      expect(resolved.rawDiff).toContain("+export const a = 1;");
    }
    expect(staged.rawDiff).not.toContain("+export const b = 20;");
    expect(uncommitted.rawDiff).toContain("+export const b = 20;");
    expect(uncommitted.untrackedFiles).toBe(1);
  });

  it("parses the PR recipe with publishing disabled", () => {
    const { target, options } = parseRecipe("codegenie review --pr <number> --no-progress");
    expect(target).toEqual({ mode: "github_pr", prNumber: 1 });
    expect(options.postGithubComments).toBe(false);
    expect(options.progress).toBe(false);
  });

  it.each(reviewRecipes)("parses %s without interactive progress", (recipe) => {
    if (recipe === "codegenie review --help") {
      const parse = () => parseRecipe(recipe);
      expect(parse).toThrow(CliDisplayExit);
      expect(parse).toThrow(expect.objectContaining({ exitCode: 0 }));
    } else {
      expect(parseRecipe(recipe).options.progress).toBe(false);
    }
  });
});
