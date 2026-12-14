import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CliDisplayExit, parseReviewCommand } from "../src/cli/review-command.js";
import { getCodegeniePaths } from "../src/config/paths.js";
import { MAX_REVIEW_TIME_MINUTES } from "../src/config/schema.js";
import { saveProviderSettings } from "../src/provider/provider-settings.js";
import { CodegenieError } from "../src/util/errors.js";

describe("review command", () => {
  it.each([
    [undefined, undefined, true, "defaults"],
    [true, undefined, true, "repo-config"],
    [false, undefined, false, "repo-config"],
    [false, "--composition-reasoning-step-down", true, "cli"],
    [true, "--no-composition-reasoning-step-down", false, "cli"],
    [undefined, "--composition-reasoning-step-down", true, "cli"],
    [undefined, "--no-composition-reasoning-step-down", false, "cli"]
  ] as const)("resolves composition step-down config=%s flag=%s", (configured, flag, expected, source) => {
    const ctx = testContext();
    if (configured !== undefined) writeFileSync(path.join(ctx.repoRoot, "codegenie.toml"), `[review]\ncompositionReasoningStepDown = ${configured}\n`);
    const parsed = parseReviewCommand(["review", "--branch", "feature", ...(flag ? [flag] : [])], ctx);
    expect(parsed.config.review.compositionReasoningStepDown).toBe(expected);
    expect(parsed.configSources["review.compositionReasoningStepDown"]).toBe(source);
    expect(parsed.warnings).toEqual([]);
  });

  it.each([
    [undefined, undefined, true, "defaults"],
    [true, undefined, true, "repo-config"],
    [false, undefined, false, "repo-config"],
    [false, "--skip-svg-review", true, "cli"],
    [true, "--no-skip-svg-review", false, "cli"],
    [undefined, "--skip-svg-review", true, "cli"],
    [undefined, "--no-skip-svg-review", false, "cli"]
  ] as const)("resolves SVG skipping config=%s flag=%s", (configured, flag, expected, source) => {
    const ctx = testContext();
    if (configured !== undefined) writeFileSync(path.join(ctx.repoRoot, "codegenie.toml"), `[review]\nskipSvgReview = ${configured}\n`);
    const parsed = parseReviewCommand(["review", "--branch", "feature", ...(flag ? [flag] : [])], ctx);
    expect(parsed.config.review.skipSvgReview).toBe(expected);
    expect(parsed.configSources["review.skipSvgReview"]).toBe(source);
    expect(parsed.warnings).toEqual([]);
  });

  it("treats top-level help as a successful display exit", () => {
    expect(() => parseReviewCommand(["--help"], testContext())).toThrow(CliDisplayExit);

    try {
      parseReviewCommand(["--help"], testContext());
      throw new Error("expected help exit");
    } catch (error) {
      expect(error).toBeInstanceOf(CliDisplayExit);
      expect((error as CliDisplayExit).exitCode).toBe(0);
    }
  });

  it("treats review help as a successful display exit", () => {
    expect(() => parseReviewCommand(["review", "--help"], testContext())).toThrow(CliDisplayExit);
  });

  it("exposes provider help through the root command tree", () => {
    expect(() => parseReviewCommand(["help", "provider"], testContext())).toThrow(CliDisplayExit);
  });

  it("rejects conflicting targets", () => {
    const ctx = testContext();

    expect(() =>
      parseReviewCommand(["review", "--pr", "123", "--branch", "feature"], ctx)
    ).toThrow(CodegenieError);
    expect(() =>
      parseReviewCommand(["review", "--pr", "123", "--branch", "feature"], ctx)
    ).toThrow(/mutually exclusive/);
  });

  it("requires --pr for GitHub posting", () => {
    const ctx = testContext();

    expect(() => parseReviewCommand(["review", "--post-github-comments"], ctx)).toThrow(
      /requires --pr/
    );
  });

  it("applies --review-mode over user and repo config", () => {
    const ctx = testContext();
    writeFileSync(path.join(ctx.homeOverride, "config.toml"), "[github]\nreviewMode = \"comment\"\n");
    writeFileSync(path.join(ctx.repoRoot, "codegenie.toml"), "[github]\nreviewMode = \"comment\"\n");

    const parsed = parseReviewCommand(["review", "--pr", "123", "--post-github-comments", "--review-mode", "approve"], ctx);

    expect(parsed.config.github.reviewMode).toBe("approve");
    expect(parsed.configSources["github.reviewMode"]).toBe("cli");
  });

  it("defaults the GitHub review mode to comment", () => {
    const parsed = parseReviewCommand(["review", "--pr", "123", "--post-github-comments"], testContext());

    expect(parsed.config.github.reviewMode).toBe("comment");
    expect(parsed.options.skipGithubInlineComments).toBeUndefined();
  });

  it("requires --post-github-comments for --review-mode and --skip-github-inline-comments", () => {
    const ctx = testContext();

    expect(() => parseReviewCommand(["review", "--pr", "123", "--review-mode", "approve"], ctx)).toThrow(
      /--review-mode requires --post-github-comments/
    );
    expect(() => parseReviewCommand(["review", "--pr", "123", "--skip-github-inline-comments"], ctx)).toThrow(
      /--skip-github-inline-comments requires --post-github-comments/
    );
  });

  it("rejects an unknown --review-mode", () => {
    expect(() => parseReviewCommand(
      ["review", "--pr", "123", "--post-github-comments", "--review-mode", "request_changes"],
      testContext()
    )).toThrow(/--review-mode must be one of: comment, approve/);
  });

  it("parses --skip-github-inline-comments", () => {
    const parsed = parseReviewCommand(
      ["review", "--pr", "123", "--post-github-comments", "--review-mode", "approve", "--skip-github-inline-comments"],
      testContext()
    );

    expect(parsed.options.skipGithubInlineComments).toBe(true);
  });

  it("parses branch review flags, repeated lenses, cache, and output format", () => {
    const ctx = testContext();

    const parsed = parseReviewCommand(
      [
        "review",
        "--branch",
        "feature",
        "--base",
        "main",
        "--lens",
        "core/tests",
        "--lens",
        "lang/go",
        "--format",
        "json",
        "--cache"
      ],
      ctx
    );

    expect(parsed.target).toEqual({ mode: "branch", branchName: "feature", baseBranch: "main" });
    expect(parsed.options.format).toBe("json");
    expect(parsed.options.cacheOverride).toBe(true);
    expect(parsed.config.lenses.restrictTo).toEqual(["core/tests", "lang/go"]);
    expect(parsed.config.cache.enabled).toBe(true);
  });

  it.each(["openai-codex", "openrouter", undefined])(
    "uses the qualified review model with stored provider %s",
    (defaultProvider) => {
      const ctx = testContext();
      if (defaultProvider) {
        saveProviderSettings({
          defaultProvider,
          defaultModel: defaultProvider === "openrouter" ? "openai/gpt-6-luna" : "gpt-6-luna",
          defaultReasoning: "low"
        }, getCodegeniePaths(ctx.homeOverride));
      }

      const parsed = parseReviewCommand(["review", "--model", "openai-codex/gpt-6-luna:high"], ctx);

      expect(parsed.config.llm).toMatchObject({ provider: "openai-codex", model: "gpt-6-luna", reasoning: "high" });
      expect(parsed.configSources).toMatchObject({
        "llm.provider": "cli", "llm.model": "cli", "llm.reasoning": "cli"
      });
    }
  );

  it.each([
    ["--provider", "openrouter", "--model", "openai/gpt-6-luna:high"],
    ["--model", "openrouter/openai/gpt-6-luna:high"]
  ])("preserves the provider-native slash in the model id (%s)", (...args) => {
    const parsed = parseReviewCommand(["review", ...args], testContext());
    expect(parsed.config.llm).toMatchObject({ provider: "openrouter", model: "openai/gpt-6-luna", reasoning: "high" });
  });

  it.each(["provider-settings", "environment", "user-config"] as const)(
    "preserves an exact slash-containing OpenRouter model with the %s default",
    (source) => {
      const ctx = testContext();
      const paths = getCodegeniePaths(ctx.homeOverride);
      if (source === "provider-settings") saveProviderSettings({ defaultProvider: "openrouter" }, paths);
      if (source === "environment") ctx.env.CODEGENIE_PROVIDER = "openrouter";
      if (source === "user-config") writeFileSync(paths.configTomlPath, '[llm]\nprovider = "openrouter"\n');

      const parsed = parseReviewCommand(["review", "--model", "openai/gpt-6-luna:high"], ctx);

      expect(parsed.config.llm).toMatchObject({ provider: "openrouter", model: "openai/gpt-6-luna", reasoning: "high" });
      expect(parsed.configSources).toMatchObject({ "llm.provider": source, "llm.model": "cli", "llm.reasoning": "cli" });
    }
  );

  it("accepts a :reasoning suffix on --model and rejects combining it with --reasoning", () => {
    const parsed = parseReviewCommand(["review", "feature", "--model", "deepseek/deepseek-v4.1-flash:max"], testContext());
    expect(parsed.config.llm).toMatchObject({ provider: "deepseek", model: "deepseek-v4.1-flash" });
    expect(parsed.config.llm.reasoning).toBe("max");
    expect(parsed.configSources["llm.reasoning"]).toBe("cli");

    // a non-level suffix stays part of the model id
    const ollama = parseReviewCommand(["review", "feature", "--model", "ollama/llama3:8b"], testContext());
    expect(ollama.config.llm.model).toBe("ollama/llama3:8b");
    expect(ollama.configSources["llm.reasoning"]).toBeUndefined();

    expect(() =>
      parseReviewCommand(["review", "feature", "--model", "claude-opus-5:max", "--reasoning", "low"], testContext())
    ).toThrow("pass reasoning as either --model <model>:<reasoning> or --reasoning, not both");
    expect(() => parseReviewCommand(["review", "feature", "--reasoning", "ultra"], testContext())).toThrow(
      "--reasoning must be one of: minimal, low, medium, high, xhigh, max, auto"
    );
  });

  it("applies --budget-boost as a review budget override", () => {
    const parsed = parseReviewCommand(["review", "feature", "--budget-boost", "2"], testContext());
    expect(parsed.config.review.budgetBoost).toBe(2);
    expect(parsed.configSources["review.budgetBoost"]).toBe("cli");
  });

  it("rejects a non-positive or non-numeric --budget-boost", () => {
    expect(() => parseReviewCommand(["review", "feature", "--budget-boost", "0"], testContext())).toThrow(
      /--budget-boost must be a positive number/
    );
    expect(() => parseReviewCommand(["review", "feature", "--budget-boost", "abc"], testContext())).toThrow(
      /--budget-boost must be a positive number/
    );
  });

  it("applies --max-time in minutes as the highest-precedence max time override", () => {
    const ctx = testContext();
    writeFileSync(path.join(ctx.homeOverride, "config.toml"), "[review]\nmaxTime = 45\n");
    writeFileSync(path.join(ctx.repoRoot, "codegenie.toml"), "[review]\nmaxTime = 60\n");

    const parsed = parseReviewCommand(["review", "feature", "--max-time", "75.5"], ctx);

    expect(parsed.config.review.maxTimeMs).toBe(75.5 * 60 * 1000);
    expect(parsed.configSources["review.maxTime"]).toBe("cli");
  });

  it("rejects a non-positive or non-numeric --max-time", () => {
    expect(() => parseReviewCommand(["review", "feature", "--max-time", "0"], testContext())).toThrow(
      /--max-time must be a positive number of minutes/
    );
    expect(() => parseReviewCommand(["review", "feature", "--max-time", "abc"], testContext())).toThrow(
      /--max-time must be a positive number of minutes/
    );
    expect(() =>
      parseReviewCommand(
        ["review", "feature", "--max-time", String(MAX_REVIEW_TIME_MINUTES * 2)],
        testContext()
      )
    ).toThrow(/exceeds the supported maximum/);

    const maximum = parseReviewCommand(
      ["review", "feature", "--max-time", String(MAX_REVIEW_TIME_MINUTES)],
      testContext()
    );
    expect(Number.isSafeInteger(maximum.config.review.maxTimeMs * 2)).toBe(true);
  });

  it("enables progress by default and disables it for CI-friendly output", () => {
    expect(parseReviewCommand(["review", "feature"], testContext()).options.progress).toBe(true);
    expect(parseReviewCommand(["review", "feature", "--ci"], testContext()).options.progress).toBe(false);
    expect(parseReviewCommand(["review", "feature", "--no-progress"], testContext()).options.progress).toBe(false);
  });

  it("parses explicit head/base review flags", () => {
    const parsed = parseReviewCommand(
      ["review", "--head", "49f4645b40e3", "--base", "master"],
      testContext()
    );

    expect(parsed.target).toEqual({
      mode: "head",
      headRef: "49f4645b40e3",
      baseRef: "master"
    });
  });

  it("parses base...head shorthand as pinned PR-style review", () => {
    const parsed = parseReviewCommand(["review", "master...49f4645b40e3"], testContext());

    expect(parsed.target).toEqual({
      mode: "head",
      headRef: "49f4645b40e3",
      baseRef: "master"
    });
  });

  it("rejects head review without base", () => {
    expect(() => parseReviewCommand(["review", "--head", "49f4645b40e3"], testContext())).toThrow(
      /--base requires a value/
    );
  });

  it("rejects invalid base...head shorthand", () => {
    expect(() => parseReviewCommand(["review", "master..."], testContext())).toThrow(
      /base\/head shorthand/
    );
  });

  it("rejects --base with positional base...head shorthand", () => {
    expect(() =>
      parseReviewCommand(["review", "master...49f4645b40e3", "--base", "main"], testContext())
    ).toThrow(/--base is only valid/);
  });

  it("parses one positional target as a branch-or-commit ref", () => {
    const parsed = parseReviewCommand(["review", "feature"], testContext());

    expect(parsed.target).toEqual({
      mode: "single_ref",
      ref: "feature"
    });
  });

  it("allows --base with one positional branch-or-commit ref", () => {
    const parsed = parseReviewCommand(["review", "feature", "--base", "develop"], testContext());

    expect(parsed.target).toEqual({
      mode: "single_ref",
      ref: "feature",
      baseBranch: "develop"
    });
  });

  it("rejects --base with two positional range refs", () => {
    expect(() =>
      parseReviewCommand(["review", "abc123", "def456", "--base", "main"], testContext())
    ).toThrow(/--base is only valid/);
  });

  it("loads repo config from the git worktree root when invoked inside a subdirectory", () => {
    const ctx = testContext();
    execFileSync("git", ["init"], { cwd: ctx.repoRoot, stdio: "ignore" });
    writeFileSync(path.join(ctx.repoRoot, "codegenie.toml"), "[review]\nmaxFindings = 3\n");
    mkdirSync(path.join(ctx.repoRoot, "src", "nested"), { recursive: true });

    const parsed = parseReviewCommand(["review", "--branch", "feature"], {
      ...ctx,
      repoRoot: path.join(ctx.repoRoot, "src", "nested")
    });

    expect(parsed.repoRoot).toBe(ctx.repoRoot);
    expect(parsed.config.review.maxFindings).toBe(3);
  });

  it("rejects the retired --depth flag", () => {
    expect(() => parseReviewCommand(["review", "--branch", "feature", "--depth", "normal"], testContext()))
      .toThrow(expect.objectContaining({ code: "invalid_args", message: expect.stringContaining("unknown option '--depth'") }));
  });

  it("lets --no-cache override a configured cache default", () => {
    const ctx = testContext();
    writeFileSync(path.join(ctx.homeOverride, "config.toml"), "[cache]\nenabled = true\n");

    const parsed = parseReviewCommand(["review", "--branch", "feature", "--no-cache"], ctx);

    expect(parsed.options.cacheOverride).toBe(false);
    expect(parsed.config.cache.enabled).toBe(false);
    expect(parsed.configSources["cache.enabled"]).toBe("cli");
  });

  it("parses commit ranges", () => {
    const parsed = parseReviewCommand(["review", "abc123", "def456"], testContext());

    expect(parsed.target).toEqual({
      mode: "commit_range",
      startCommit: "abc123",
      endCommit: "def456"
    });
  });
});

function testContext(): { repoRoot: string; homeOverride: string; env: NodeJS.ProcessEnv } {
  return {
    repoRoot: mkdtempSync(path.join(tmpdir(), "codegenie-repo-")),
    homeOverride: mkdtempSync(path.join(tmpdir(), "codegenie-home-")),
    env: {}
  };
}
