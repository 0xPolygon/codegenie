import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeReviewCommand, parseReviewCommand } from "../src/cli/review-command.js";
import { renderCodegenieError } from "../src/cli/render-error.js";
import { canonicalArtifactPath } from "../src/telemetry/run-artifacts.js";
import { ReviewTargetUsageError, errorExitCode } from "../src/util/errors.js";
import { commitAll, git, initRepo, writeRepoFile } from "./helpers/git.js";

describe("review command pipeline", () => {
  it.each([["0.01", 135], ["60", 180]])("seals the run for %s effective max-time minutes with a floor", async (maxTime, leaseMinutes) => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    const home = mkdtempSync(path.join(tmpdir(), "codegenie-home-"));
    const ambientHome = mkdtempSync(path.join(tmpdir(), "codegenie-ambient-home-"));
    vi.stubEnv("CODEGENIE_HOME", ambientHome);
    try {
      const parsed = parseReviewCommand(["review", "--branch", "feature", "--max-time", maxTime], {
        repoRoot: repo, homeOverride: home, env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
      });
      const { runId, runDir } = await executeReviewCommand(enableTelemetry(parsed));
      const { startedAt } = JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8"));
      const seal = JSON.parse(readFileSync(path.join(runDir, ".codegenie-run"), "utf8"));
      const expected = Date.parse(startedAt) + Number(leaseMinutes) * 60_000;
      expect(seal).toMatchObject({ runId, liveUntil: expected });
      expect(readFileSync(path.join(home, "retention.key"))).toHaveLength(32);
      expect(existsSync(path.join(ambientHome, "retention.key"))).toBe(false);
      expect(parsed.config.review.maxTimeMs).toBe(Number(maxTime) * 60_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs the fake pipeline end to end and writes stage artifacts", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "app.ts", "export const value = 'CODEGENIE_FAKE_FINDING';\n");
    commitAll(repo, "feature");

    let stdout = "";
    const parsed = parseReviewCommand(["review", "--branch", "feature"], {
      repoRoot: repo,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });
    const result = await executeReviewCommand(enableTelemetry(parsed), { writeOutput: (text) => (stdout += text) });

    expect(result.hunks).toBe(1);
    for (const relPath of [
      "resolved-input.json",
      "diff.json",
      "file-filter-decisions.json",
      "file-facts.json",
      "planner-dossier.json",
      "review-plan.json",
      "coverage.json",
      "candidate-findings.json",
      "verification.json",
      "final-selection.json",
      "final-findings.json",
      "final-review.md"
    ]) {
      expect(existsSync(runFilePath(result.runDir, relPath)), relPath).toBe(true);
    }
    expect(readdirSync(path.join(result.runDir, "stages", "06-packets", "packets")).filter((file) => file.endsWith(".json"))).toHaveLength(1);
    const coverage = JSON.parse(readFileSync(runFilePath(result.runDir, "coverage.json"), "utf8"));
    expect(coverage).toMatchObject({
      status: {
        totalHunks: 1,
        reviewedHunks: 1,
        partial: false
      },
      records: [
        {
          path: "app.ts",
          coverage: "normal",
          status: "reviewed"
        }
      ]
    });
    expect(result.review.noFindings).toBe(false);
    expect(stdout).toContain("Fake finding in app.ts");
  });

  it.each([
    ["--base HEAD~1", ["--base", "HEAD~1"], "HEAD~1", "HEAD"],
    ["--base HEAD^ --head HEAD", ["--base", "HEAD^", "--head", "HEAD"], "HEAD^", "HEAD"],
    ["HEAD^", ["HEAD^"], "HEAD~2", "HEAD^"]
  ] as const)("reviews the requested ancestry revision with %s", async (_label, args, base, head) => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    commitAll(repo, "first");
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    commitAll(repo, "second");
    writeRepoFile(repo, "app.ts", "export const value = 3;\n");
    commitAll(repo, "third");

    const parsed = parseReviewCommand(["review", ...args], {
      repoRoot: repo,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });
    const result = await executeReviewCommand(enableTelemetry(parsed));
    const resolved = JSON.parse(readFileSync(runFilePath(result.runDir, "resolved-input.json"), "utf8"));
    expect(resolved).toMatchObject({
      baseRef: git(repo, ["rev-parse", base]).trim(),
      headSha: git(repo, ["rev-parse", head]).trim()
    });
    expect(result.review.coverage).toMatchObject({ totalHunks: 1, reviewedHunks: 1, partial: false });
  });

  it("forwards repo config trust warnings into stage-0 logger and telemetry records", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "codegenie.toml", "[llm]\nprovider = \"ignored\"\n");
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    commitAll(repo, "feature");

    const parsed = parseReviewCommand(["review", "--branch", "feature"], {
      repoRoot: repo,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });

    expect(parsed.warnings).toContainEqual(expect.objectContaining({
      source: "repo-config",
      key: "llm.provider"
    }));

    const result = await executeReviewCommand(enableTelemetry(parsed));
    const warningMessage = "repo codegenie.toml cannot set user-scoped key llm.provider; value ignored";
    const logs = readJsonl(path.join(result.runDir, "run.log")) as Array<{ stage: number; event: string; message: string; data?: { key?: string } }>;
    const events = readJsonl(path.join(result.runDir, "events.jsonl")) as Array<{ stage: number; message: string; data?: { key?: string; message?: string } }>;

    expect(logs).toContainEqual(expect.objectContaining({
      stage: 0,
      event: "config_warning",
      message: warningMessage,
      data: expect.objectContaining({ key: "llm.provider" })
    }));
    expect(events).toContainEqual(expect.objectContaining({
      stage: 0,
      message: "config_warning",
      data: expect.objectContaining({ key: "llm.provider", message: warningMessage })
    }));
  });

  it("returns inventory counts without telemetry artifacts", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    commitAll(repo, "feature");

    const parsed = parseReviewCommand(["review", "--branch", "feature"], {
      repoRoot: repo,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });
    expect(parsed.config.telemetry.enabled).toBe(false);
    const result = await executeReviewCommand(parsed);

    expect(result.runDir).toBe("");
    expect(result.filesChanged).toBe(1);
    expect(result.keptFiles).toBe(1);
    expect(result.hunks).toBe(1);
    expect(result.review.coverage.totalHunks).toBe(1);
  });

  it("short-circuits empty diffs without LLM stage artifacts", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);

    const parsed = parseReviewCommand(["review", "--branch", "feature"], {
      repoRoot: repo,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });
    const result = await executeReviewCommand(enableTelemetry(parsed));

    expect(result.review).toMatchObject({
      noFindings: true,
      coverage: {
        totalHunks: 0,
        reviewedHunks: 0,
        skippedHunks: 0,
        partial: false
      }
    });
    expect(existsSync(path.join(result.runDir, "planner-dossier.json"))).toBe(false);
    expect(existsSync(runFilePath(result.runDir, "planner-dossier.json"))).toBe(false);
  });

  it("rejects unknown explicit lenses before zero-work short-circuiting", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);

    const parsed = parseReviewCommand(["review", "--branch", "feature", "--lens", "typo/not-real"], {
      repoRoot: repo,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });

    const writeOutput = vi.fn();
    await expect(executeReviewCommand(enableTelemetry(parsed), { conciseTargetErrors: true, writeOutput })).rejects.toMatchObject({
      code: "invalid_args",
      context: expect.objectContaining({ unknown: ["typo/not-real"] })
    });

    const runsRoot = path.join(repo, ".codegenie", "runs");
    const runDirs = readdirSync(runsRoot);
    expect(runDirs).toHaveLength(1);
    const runDir = path.join(runsRoot, runDirs[0] ?? "");
    expect(existsSync(path.join(runDir, "planner-dossier.json"))).toBe(false);
    expect(existsSync(runFilePath(runDir, "planner-dossier.json"))).toBe(false);
    expect(existsSync(path.join(runDir, "review-plan.json"))).toBe(false);
    expect(existsSync(runFilePath(runDir, "review-plan.json"))).toBe(false);
    const runJson = JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8"));
    expect(runJson.outcome).toMatchObject({
      status: "failed",
      errorCode: "invalid_args",
      failure: { stage: 2 }
    });
    expect(writeOutput).toHaveBeenCalledWith(expect.stringContaining("Review failed"));
    expect(existsSync(runFilePath(runDir, "final-review.json"))).toBe(true);
  });

  it("finalizes failed runs after run directory creation", async () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), "codegenie-not-git-"));
    const parsed = parseReviewCommand(["review", "--branch", "feature"], {
      repoRoot,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });

    await expect(executeReviewCommand(enableTelemetry(parsed))).rejects.toMatchObject({ code: "not_git_worktree" });

    const runsRoot = path.join(repoRoot, ".codegenie", "runs");
    const runDirs = readdirSync(runsRoot);
    expect(runDirs).toHaveLength(1);
    const runJson = JSON.parse(readFileSync(path.join(runsRoot, runDirs[0] ?? "", "run.json"), "utf8"));
    expect(runJson.outcome).toMatchObject({
      status: "failed",
      errorCode: "not_git_worktree",
      exitCode: 2
    });
    expect(existsSync(runFilePath(path.join(runsRoot, runDirs[0] ?? ""), "final-review.md"))).toBe(true);
  });

  it.each([
    { args: [], code: "invalid_args", reason: "current branch main is the base branch" },
    { args: ["--branch", "bad?ref"], code: "invalid_args", reason: "invalid git ref characters" },
    { args: ["--branch", "missing"], code: "git_ref_missing", reason: "review branch 'missing' could not be resolved" },
    { args: ["missing...HEAD", "--format", "json"], code: "git_ref_missing", reason: "missing^{commit}" },
    { args: ["--branch", "main", "--base", "missing"], code: "git_base_branch_unresolved", reason: "CLI --base 'missing' could not be resolved" },
    { args: [], code: "not_git_worktree", reason: "must run inside a git worktree" }
  ])("reports Stage 1 target errors as usage errors ($reason)", async ({ args, code, reason }) => {
    const repoRoot = code === "not_git_worktree" ? mkdtempSync(path.join(tmpdir(), "codegenie-not-git-")) : initRepo();
    if (code !== "not_git_worktree") {
      writeRepoFile(repoRoot, "app.ts", "export const value = 1;\n");
      commitAll(repoRoot, "base");
    }
    const parsed = parseReviewCommand(["review", ...args], {
      repoRoot,
      homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
      env: { CODEGENIE_PROVIDER: "fake", CODEGENIE_MODEL: "fake-model" }
    });
    const writeOutput = vi.fn();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let runDir = "";
    try {
      const error = await executeReviewCommand(enableTelemetry(parsed), {
        conciseTargetErrors: true,
        writeOutput,
        onRunStart: (run) => { runDir = run.runDir; }
      }).catch((error: unknown) => error);
      if (!(error instanceof ReviewTargetUsageError)) {
        throw new Error("expected a review target usage error", { cause: error });
      }
      expect(error).toMatchObject({ code, message: expect.stringContaining(reason) });
      expect(errorExitCode(error)).toBe(2);
      expect(renderCodegenieError(error)).toContain(reason);
      expect(renderCodegenieError(error)).toContain("codegenie review --pr N");
      expect(writeOutput).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }

    expect(existsSync(runFilePath(runDir, "final-review.md"))).toBe(false);
    expect(existsSync(runFilePath(runDir, "final-review.json"))).toBe(false);
    const errorJson = JSON.parse(readFileSync(runFilePath(runDir, "error.json"), "utf8"));
    expect(errorJson).toMatchObject({ stage: 1, errorCode: code });
    const runJson = JSON.parse(readFileSync(path.join(runDir, "run.json"), "utf8"));
    expect(runJson.outcome).toMatchObject({ status: "failed", errorCode: code, exitCode: 2, failure: { stage: 1 } });
    expect(readJsonl(path.join(runDir, "events.jsonl"))).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 1, message: "review pipeline failed" }),
      expect.objectContaining({ stage: 1, message: "review_health_failed" })
    ]));
  });
});

function readJsonl(filePath: string): unknown[] {
  return readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

function enableTelemetry(parsed: ReturnType<typeof parseReviewCommand>): ReturnType<typeof parseReviewCommand> {
  return {
    ...parsed,
    config: {
      ...parsed.config,
      telemetry: {
        ...parsed.config.telemetry,
        enabled: true
      }
    }
  };
}

function runFilePath(runDir: string, relPath: string): string {
  return path.join(runDir, canonicalArtifactPath(relPath));
}
