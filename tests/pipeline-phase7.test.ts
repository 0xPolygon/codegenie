import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { executeReviewCommand, parseReviewCommand } from "../src/cli/review-command.js";
import * as githubClient from "../src/github/github-client.js";
import { runReview } from "../src/pipeline/review-runner.js";
import { canonicalArtifactPath } from "../src/telemetry/run-artifacts.js";
import { stripCredentialsAtSink } from "../src/telemetry/redaction.js";
import type { CodegenieConfig, GitHubClient, PullRequestMetadata } from "../src/types.js";
import { commitAll, git, initRepo, writeRepoFile } from "./helpers/git.js";

describe("phase 7 GitHub pipeline integration", () => {
  it("runs PR review and posts through Stage 11 when requested", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const base = commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "app.ts", "export const value = 2; // CODEGENIE_FAKE_FINDING HIGH_CONFIDENCE\n");
    const head = commitAll(repo, "feature");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-")), "pr-review");
    const lockDir = path.join(repo, ".codegenie", "locks", "pr-44.refs.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(path.join(lockDir, "owner.json"), `${JSON.stringify({ runId: "stale", prNumber: 44, pid: 99_999_999 })}\n`);
    const output: string[] = [];
    const posted: Array<{ comments: unknown[]; body: string }> = [];

    const result = await runReview(
      { mode: "github_pr", prNumber: 44 },
      phase7Config(runArtifactDir),
      {
        repoRoot: repo,
        runArtifactDir,
        postGithubComments: true,
        github: fakeGithub(base, head, posted),
        writeOutput: (text) => output.push(text)
      }
    );

    expect(result.posting).toMatchObject({ status: "posted", inlinePosted: 1 });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.comments).toHaveLength(1);
    expect(output.join("\n")).toContain("Status: posted");
    expect(output.join("\n")).toContain("Inline comments posted: 1");
    expect(existsSync(runFilePath(runArtifactDir, "github-posting.json"))).toBe(true);
    expect(readFileSync(runFilePath(runArtifactDir, "github-posting.json"), "utf8")).toContain("\"status\": \"posted\"");
    expect(existsSync(lockDir)).toBe(false);
  });

  it("posts the configured no-findings review for zero-work PR runs", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const base = commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-zero-")), "pr-review");
    const output: string[] = [];
    const posted: Array<{ comments: unknown[]; body: string }> = [];

    const result = await runReview(
      { mode: "github_pr", prNumber: 44 },
      { ...phase7Config(runArtifactDir), github: { ...defaultConfig.github, summaryWhenNoFindings: true } },
      {
        repoRoot: repo,
        runArtifactDir,
        postGithubComments: true,
        github: fakeGithub(base, base, posted),
        writeOutput: (text) => output.push(text)
      }
    );

    expect(result.noFindings).toBe(true);
    expect(result.posting).toMatchObject({ status: "posted", inlinePosted: 0 });
    expect(posted).toEqual([{ comments: [], body: expect.stringMatching(/^Nothing to review\.\n\n— codegenie v\S+( \(`[0-9a-f]{1,10}`\))?( · \[View Workflow Job\]\(.+\))?$/u) }]);
    expect(output.join("\n")).toContain("Status: posted");
    expect(readFileSync(runFilePath(runArtifactDir, "github-posting.json"), "utf8")).toContain("\"inlinePosted\": 0");
  });

  it.each(["pathRules", "generated marker", "repo-disabled lens", "repo SVG skip"] as const)(
    "blocks approval when repository policy can hide work: %s", async (kind) => {
      const repo = initRepo();
      writeRepoFile(repo, "app.ts", "export const value = 1;\n");
      const other = kind === "repo SVG skip" ? "diagram.svg" : "lib.ts";
      writeRepoFile(repo, other, "content before\n");
      const base = commitAll(repo, "base");
      writeRepoFile(repo, "app.ts", "export const value = 2;\n");
      writeRepoFile(repo, other, kind === "generated marker"
        ? "// @generated\nexport const name = 2;\n" : "content after\n");
      const head = commitAll(repo, "head");
      const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-policy-")), "pr-review");
      const config = phase7Config(runArtifactDir);
      config.github.reviewMode = "approve";
      if (kind === "pathRules") {
        config.classification = { pathRules: [{ pattern: "lib.ts", processingMode: "skip", reason: "fixture" }] };
      }
      if (kind === "repo-disabled lens") config.lenses.disabled = ["core/tests"];
      const posted: Array<{ comments: unknown[]; body: string }> = [];
      const result = await runReview({ mode: "github_pr", prNumber: 44 }, config, {
        repoRoot: repo, runArtifactDir, postGithubComments: true,
        github: fakeGithub(base, head, posted), repoLensesDisabled: kind === "repo-disabled lens",
        repoSkipSvgReview: kind === "repo SVG skip",
        writeOutput: () => undefined
      });
      expect(result.coverage.reviewedHunks).toBeGreaterThan(0);
      expect(result.posting).toMatchObject({ reviewEvent: "REQUEST_CHANGES", reviewReason: "policy-changed" });
      expect(posted[0]?.body).toContain("A person needs to review and approve this PR.");
      const explanation = {
        pathRules: "- `lib.ts` · repository pathRules skip",
        "generated marker": "- `lib.ts` · generated content marker",
        "repo-disabled lens": "- `core/tests` · lens disabled by repository config",
        "repo SVG skip": "- `diagram.svg` · SVG review disabled (review.skipSvgReview)"
      };
      expect(posted[0]?.body).toContain(explanation[kind]);
    }
  );

  it.each([
    ["auth.generated.ts", "added", "REQUEST_CHANGES"],
    ["vendor/auth.ts", "added", "REQUEST_CHANGES"],
    ["auth.generated.ts", "renamed", "REQUEST_CHANGES"],
    ["vendor/auth.ts", "renamed", "REQUEST_CHANGES"],
    ["vendor/auth.ts", "copied", "REQUEST_CHANGES"],
    ["auth.generated.ts", "modified", "APPROVE"],
    ["vendor/auth.ts", "modified", "APPROVE"],
    ["pnpm-lock.yaml", "added", "APPROVE"],
    ["asset.bin", "added", "APPROVE"]
  ] as const)("posts the expected verdict for a skipped %s file when %s", async (filePath, change, event) => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const original = "export const allowed = true;\n";
    if (change !== "added") {
      writeRepoFile(repo, change === "modified" ? filePath : "auth.ts", original);
    }
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    if (change === "renamed") {
      mkdirSync(path.dirname(path.join(repo, filePath)), { recursive: true });
      git(repo, ["mv", "auth.ts", filePath]);
    } else if (change === "copied") {
      writeRepoFile(repo, "auth.ts", original + "export const enabled = false;\n");
      writeRepoFile(repo, filePath, original);
    } else {
      writeRepoFile(repo, filePath, filePath.endsWith(".bin") ? "fixture\0data" : "export const allowed = false;\n");
    }
    const head = commitAll(repo, "head");
    if (change === "copied") {
      expect(git(repo, ["diff", "--find-copies", "--name-status", base, head])).toContain(`C100\tauth.ts\t${filePath}\n`);
    }
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-skip-")), "pr-review");
    const config = phase7Config(runArtifactDir);
    config.github = { ...config.github, reviewMode: "approve" };
    const posted: Array<{ comments: unknown[]; body: string }> = [];
    const result = await runReview({ mode: "github_pr", prNumber: 44 }, config, {
      repoRoot: repo, runArtifactDir, postGithubComments: true, github: fakeGithub(base, head, posted),
      writeOutput: () => undefined
    });
    expect(result.coverage.reviewedHunks).toBe(change === "copied" ? 2 : 1);
    expect(result.posting).toMatchObject({ reviewEvent: event });
    expect(result.posting?.reviewReason).toBe(event === "REQUEST_CHANGES" ? "policy-changed" : undefined);
    if (event === "REQUEST_CHANGES") {
      const kind = filePath.startsWith("vendor/") ? "vendored" : "generated";
      expect(posted[0]?.body).toContain(`- \`${filePath}\` · skipped ${change} ${kind} file`);
    }
  });

  it("blocks approval when the repo enabled list removes a lens enabled in user config", async () => {
    const repo = initRepo();
    const homeOverride = mkdtempSync(path.join(tmpdir(), "codegenie-phase7-lens-home-"));
    writeRepoFile(homeOverride, "config.toml", [
      '[lenses]', 'enabled = ["local/optional"]', '[llm]', 'provider = "fake"', 'model = "fake-model"'
    ].join("\n"));
    writeRepoFile(repo, "codegenie.toml", '[lenses]\nenabled = ["core/code-review"]\n[github]\nreviewMode = "approve"\n');
    writeRepoFile(repo, ".codegenie/skills/optional.md", [
      "---", "id: local/optional", "title: Optional lens", 'lenses: ["local/optional"]', "enabledByDefault: false",
      "---", "# Purpose", "Check the fixture contract.", "# Checks", "1. Read the changed code."
    ].join("\n"));
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    const head = commitAll(repo, "head");
    const parsed = parseReviewCommand(["review", "--pr", "44", "--post-github-comments"], { repoRoot: repo, homeOverride, env: {} });
    const client = vi.spyOn(githubClient, "createGitHubClient").mockReturnValue(fakeGithub(base, head, []));
    try {
      const { review } = await executeReviewCommand(parsed, { writeOutput: () => undefined });
      expect(review.coverage.reviewedHunks).toBe(1);
      expect(review.posting).toMatchObject({ reviewEvent: "REQUEST_CHANGES", reviewReason: "policy-changed" });
    } finally {
      client.mockRestore();
    }
  });

  it("refuses an explicit approve flag for a user and downgrades repository approval with a notice", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const head = commitAll(repo, "base");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-identity-")), "pr-review");
    const config = phase7Config(runArtifactDir);
    config.github = { reviewMode: "approve", summaryWhenNoFindings: true };
    const events: string[] = [];
    const github = fakeGithub(head, head, [], { events });
    github.getReviewIdentity = async () => "user";
    const output: string[] = [];
    const overrides = { repoRoot: repo, runArtifactDir, postGithubComments: true, github,
      writeOutput: (text: string) => output.push(text) };
    await expect(runReview({ mode: "github_pr", prNumber: 44 }, config, { ...overrides, explicitGitHubReviewMode: true }))
      .rejects.toMatchObject({ code: "invalid_args", message: expect.stringContaining("bot token") });
    expect(events).toEqual([]);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await runReview({ mode: "github_pr", prNumber: 44 }, config, overrides);
      expect(events).toEqual(["COMMENT"]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Posting comments only"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("requests changes on an empty PR in approve mode", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const head = commitAll(repo, "base");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-empty-")), "pr-review");
    const config = phase7Config(runArtifactDir);
    config.github.reviewMode = "approve";
    const result = await runReview({ mode: "github_pr", prNumber: 44 }, config, {
      repoRoot: repo, runArtifactDir, postGithubComments: true, github: fakeGithub(head, head, []),
      writeOutput: () => undefined
    });
    expect(result.posting).toMatchObject({ reviewEvent: "REQUEST_CHANGES", reviewReason: "no-hunks" });
  });

  it("posts a failed verdict when a review throws after resolving the GitHub target", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    const head = commitAll(repo, "head");
    const events: string[] = [];
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-failure-")), "pr-review");
    const config = phase7Config(runArtifactDir);
    config.github.reviewMode = "approve";
    config.lenses.restrictTo = ["missing-lens"];
    const posted: NonNullable<import("../src/types.js").ReviewResult["posting"]>[] = [];
    await expect(runReview({ mode: "github_pr", prNumber: 44 }, config, {
      repoRoot: repo, runArtifactDir, postGithubComments: true, github: fakeGithub(base, head, [], { events }),
      onPosting: (posting) => posted.push(posting), writeOutput: () => undefined
    })).rejects.toThrow("unknown lens");
    expect(events).toEqual(["REQUEST_CHANGES"]);
    expect(posted).toMatchObject([{ reviewEvent: "REQUEST_CHANGES", reviewReason: "failed", reviewedSha: head }]);
  });

  it("scrubs pinned secret patterns from final review artifacts", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "console.log(\"safe\");\n");
    const base = commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "app.ts", "console.log(\"xoxb-abcdefghijklmnop\"); // CODEGENIE_FAKE_FINDING HIGH_CONFIDENCE\n");
    const head = commitAll(repo, "feature");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-scrub-")), "branch-review");

    await runReview(
      { mode: "commit_range", startCommit: base, endCommit: head },
      phase7Config(runArtifactDir),
      { repoRoot: repo, runArtifactDir }
    );

    const finalReview = readFileSync(path.join(runArtifactDir, "final-review.md"), "utf8");
    const finalFindings = readFileSync(runFilePath(runArtifactDir, "final-findings.json"), "utf8");
    expect(finalReview).not.toContain("xoxb-abcdefghijklmnop");
    expect(finalFindings).not.toContain("xoxb-abcdefghijklmnop");
    expect(finalReview).toContain("[redacted:slack-token]");
    expect(finalFindings).toContain("[redacted:slack-token]");
  });

  it.each([false, true])("scrubs structured CLI JSON before rendering in normal and posting modes (post=%s) (#639)", async (postGithubComments) => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const send = () => null;\n");
    const base = commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(
      repo,
      "app.ts",
      [
        'export const send = (tok: string) => ({ Authorization: `Bearer ${tok}`, "content-type": "application/json" });',
        "// HTTP Authorization: Digest username=\"Mufasa\", response=\"literal-cli-secret\" // CODEGENIE_FAKE_FINDING HIGH_CONFIDENCE"
      ].join("\n") + "\n"
    );
    const head = commitAll(repo, "feature");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase7-cli-json-")), "review");
    const stdout: string[] = [];
    const posted: Array<{ comments: unknown[]; body: string }> = [];

    const review = await runReview(
      postGithubComments ? { mode: "github_pr", prNumber: 44 } : { mode: "commit_range", startCommit: base, endCommit: head },
      phase7Config(runArtifactDir),
      {
        repoRoot: repo,
        runArtifactDir,
        format: "json",
        postGithubComments,
        ...(postGithubComments ? { github: fakeGithub(base, head, posted) } : {}),
        writeOutput: (text) => stdout.push(text)
      }
    );

    expect(stdout).toHaveLength(1);
    const rawJson = stdout[0]!;
    expect(rawJson).not.toContain("literal-cli-secret");
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    // A second scrub must leave the entire parsed JSON object equal.
    expect(JSON.parse(stripCredentialsAtSink(rawJson))).toEqual(parsed);
    const finalJson = JSON.parse(readFileSync(path.join(runArtifactDir, "final-review.json"), "utf8")) as Record<string, unknown>;
    expect(JSON.stringify(finalJson)).not.toContain("literal-cli-secret");
    if (postGithubComments) {
      expect(parsed).toMatchObject({ status: "posted", reviewedSha: head });
      expect(parsed.health).toBeDefined();
      expect(posted[0]?.body).not.toContain("literal-cli-secret");
    } else {
      const findings = parsed.findings as Array<{ path: string; anchor?: unknown; mergedAnchors?: unknown[] }>;
      const finalFindings = finalJson.findings as Array<{ anchor?: unknown; mergedAnchors?: unknown[] }>;
      expect(findings.length).toBeGreaterThan(0);
      expect(findings[0]!.path).toBe("app.ts");
      expect(findings[0]!.anchor).toEqual(review.findings[0]!.anchor);
      expect(findings[0]!.mergedAnchors).toEqual(review.findings[0]!.mergedAnchors);
      expect(finalFindings[0]!.mergedAnchors).toEqual(review.findings[0]!.mergedAnchors);
      expect(parsed.coverage).toBeDefined();
    }
  });
});

function phase7Config(runArtifactDir: string): CodegenieConfig {
  return {
    ...defaultConfig,
    lenses: { enabled: ["core/code-review"], disabled: [], extraSkillPaths: [] },
    llm: { provider: "fake", model: "fake-model", maxConcurrentCalls: 1 },
    telemetry: { ...defaultConfig.telemetry, enabled: true, runDir: path.dirname(runArtifactDir) },
    review: { ...defaultConfig.review, concurrency: 1, maxModelCalls: 12 }
  };
}

function fakeGithub(
  baseSha: string,
  headSha: string,
  posted: Array<{ comments: unknown[]; body: string }>,
  approvals: { reviews?: Awaited<ReturnType<GitHubClient["listOwnReviews"]>>; events?: string[] } = {}
): GitHubClient {
  const metadata: PullRequestMetadata = {
    owner: "0xPolygon",
    repo: "codegenie",
    number: 44,
    title: "Phase 7 PR",
    body: "",
    url: "https://github.com/0xPolygon/codegenie/pull/44",
    baseRefName: "main",
    baseSha,
    headRefName: "feature",
    headSha
  };
  return {
    viewPr: async () => metadata,
    listOwnComments: async () => [],
    listOwnReviews: async () => approvals.reviews ?? [],
    getReviewIdentity: async () => "bot",
    createReview: async (_number, review) => {
      posted.push({ comments: review.comments, body: review.body });
      approvals.events?.push(review.event);
      return String(posted.length);
    }
  };
}

function runFilePath(runDir: string, relPath: string): string {
  return path.join(runDir, canonicalArtifactPath(relPath));
}
