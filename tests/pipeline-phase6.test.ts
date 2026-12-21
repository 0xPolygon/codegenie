import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateToolCall } from "./helpers/pi-validation.js";
import { describe, expect, it, vi } from "vitest";
import { parseReviewCommand } from "../src/cli/review-command.js";
import { defaultConfig } from "../src/config/schema.js";
import { loadEvalArtifacts } from "../src/evals/eval-artifacts.js";
import { scoreEvalRun } from "../src/evals/eval-scoring.js";
import { parseStageModels } from "../src/github-action/models.js";
import type { PiAiAdapter, PiAssistantMessage, PiToolCall } from "../src/llm/llm-runner.js";
import { createRealPiAiAdapter } from "../src/llm/pi-runner.js";
import { buildRepositoryToolDefinitions } from "../src/llm/tool-definitions.js";
import { reviewCacheFingerprint, runReview } from "../src/pipeline/review-runner.js";
import { renderMarkdownReview } from "../src/output/markdown-renderer.js";
import { canonicalArtifactPath } from "../src/telemetry/run-artifacts.js";
import type { CodegenieConfig, PlannerDossier, RepositoryTools, ResolvedReviewInput, ReviewPacket, ReviewPlan } from "../src/types.js";
import { commitAll, git, initRepo, writeRepoFile } from "./helpers/git.js";

describe("phase 6 live review path", () => {
  it("keys review cache fingerprints on semantic inputs", () => {
    const resolved: ResolvedReviewInput = {
      mode: "commit_range",
      repoRoot: "/repo",
      startCommit: "base",
      endCommit: "head",
      mergeBase: "base",
      commits: [{ sha: "head", title: "change", body: "" }],
      rawDiff: "diff --git a/app.ts b/app.ts\n"
    };
    const baseConfig = {
      ...defaultConfig,
      telemetry: { ...defaultConfig.telemetry, runDir: ".codegenie/runs-a", debugTrace: false },
      eval: { ...defaultConfig.eval, logsDir: "logs-a" },
      cache: { ...defaultConfig.cache, dir: ".codegenie/cache-a" }
    };
    const changedOutputDirs = {
      ...baseConfig,
      telemetry: { ...baseConfig.telemetry, runDir: ".codegenie/runs-b", debugTrace: true },
      eval: { ...baseConfig.eval, logsDir: "logs-b" },
      cache: { ...baseConfig.cache, dir: ".codegenie/cache-b" }
    };

    const fingerprint = reviewCacheFingerprint(baseConfig, resolved, "registry");
    expect(reviewCacheFingerprint(changedOutputDirs, resolved, "registry")).toBe(fingerprint);
    expect(reviewCacheFingerprint({ ...baseConfig, review: { ...baseConfig.review, toolSurface: "current" } }, resolved, "registry")).toBe(fingerprint);
    expect(reviewCacheFingerprint({ ...baseConfig, review: { ...baseConfig.review, toolSurface: "six" } }, resolved, "registry")).not.toBe(fingerprint);
    expect(reviewCacheFingerprint({
      ...baseConfig,
      lenses: { ...baseConfig.lenses, extraSkillPaths: ["/worktree/skills"] },
      git: { baseBranch: "alias-for-the-same-base" }
    }, resolved, "registry")).toBe(fingerprint);
    expect(reviewCacheFingerprint(baseConfig, resolved, "other-registry")).not.toBe(fingerprint);
    expect(reviewCacheFingerprint(baseConfig, { ...resolved, rawDiff: `${resolved.rawDiff}+changed\n` }, "registry"))
      .not.toBe(fingerprint);
    for (const config of [
      { ...baseConfig, llm: { ...baseConfig.llm, model: "different-model" } },
      { ...baseConfig, llm: { ...baseConfig.llm, reasoning: "high" as const } },
      { ...baseConfig, llm: { ...baseConfig.llm, stages: { review: { model: "other/model" } } } },
      { ...baseConfig, lenses: { ...baseConfig.lenses, restrictTo: ["core/tests"] } }
    ]) {
      expect(reviewCacheFingerprint(config, resolved, "registry")).not.toBe(fingerprint);
    }
  });

  it("registers all six tools when the six-tool surface is selected", () => {
    const definitions = buildRepositoryToolDefinitions({} as RepositoryTools, { toolSurface: "six" });
    expect(definitions.map(tool => tool.name)).toEqual([
      "read_change", "read_range", "read_definition", "find_usages", "search_files", "list_files"
    ]);
  });

  it("ignores stage settings when the deterministic fake runner is selected", async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "codegenie-fake-stages-"));
    const repo = path.join(scratch, "repo");
    const isolatedGit = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, TMPDIR: scratch } }).trim();
    mkdirSync(repo);
    isolatedGit("init", "-b", "main");
    isolatedGit("config", "user.name", "Test User");
    isolatedGit("config", "user.email", "test@example.com");
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    isolatedGit("add", "app.ts");
    isolatedGit("commit", "-m", "base");
    const base = isolatedGit("rev-parse", "HEAD");
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    isolatedGit("add", "app.ts");
    isolatedGit("commit", "-m", "change");
    const head = isolatedGit("rev-parse", "HEAD");
    const cfg = liveConfig(path.join(scratch, "run"));
    const result = await runReview({ mode: "commit_range", startCommit: base, endCommit: head }, {
      ...cfg, telemetry: { ...cfg.telemetry, enabled: false },
      llm: { ...cfg.llm, provider: "fake", model: "fake-model", stages: { review: { model: "invalid/missing" } } }
    }, { repoRoot: repo, piAdapter: { resolveModel: () => { throw new Error("fake runner resolved a model"); }, complete: vi.fn(), validateToolCall } });
    expect(result.runStats?.stageModels).toBeUndefined();
    expect(result.health?.status).not.toBe("failed");
  });

  it("reports actual per-stage models across the production review pipeline", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number): number {\n  return total / Math.max(1, count);\n}\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number): number {\n  return total / count;\n}\n");
    const head = commitAll(repo, "change");
    const scratch = mkdtempSync(path.join(tmpdir(), "codegenie-stage-models-"));
    const runArtifactDir = path.join(scratch, "run");
    const cfg = liveConfig(runArtifactDir);
    const adapter = liveReviewAdapter({ exerciseRecovery: false });
    adapter.resolveModel = request => ({ provider: request.provider!, id: request.model!, raw: { id: request.model!, api: "faux" } });
    const args = ["review", base, head, "--provider", "scripted", "--model", "scripted-model", "--reasoning", "high"];
    const opts = { repoRoot: repo, env: {} };
    const parsed = parseReviewCommand(args, {
      ...opts,
      actionStageModels: parseStageModels("plan: {model: openrouter/planner}\nverify: {reasoning: medium}\ncompose: {model: anthropic/composer, reasoning: low}")!
    });
    const config = { ...cfg, llm: parsed.config.llm };
    const resolved: ResolvedReviewInput = { mode: "commit_range", repoRoot: repo, startCommit: base, endCommit: head, commits: [], rawDiff: "" };
    expect(reviewCacheFingerprint(config, resolved, "registry"))
      .not.toBe(reviewCacheFingerprint({ ...cfg, llm: parseReviewCommand(args, opts).config.llm }, resolved, "registry"));
    const result = await runReview(parsed.target, config, { repoRoot: repo, runArtifactDir, piAdapter: adapter });
    expect(result.runStats?.stageModels).toEqual({
      plan: { provider: "openrouter", id: "planner", reasoning: "high" },
      review: { provider: "scripted", id: "scripted-model", reasoning: "high" },
      verify: { provider: "scripted", id: "scripted-model", reasoning: "medium" },
      compose: { provider: "anthropic", id: "composer", reasoning: "low" }
    });
    expect(renderMarkdownReview(result)).toContain("Stage models (base reasoning)");
    const calls = readJsonl<{ stage: number; provider: string; model: string }>(path.join(runArtifactDir, "model-calls.jsonl"));
    expect(calls).toEqual(expect.arrayContaining([expect.objectContaining({ stage: 5, provider: "openrouter", model: "planner" }),
      expect.objectContaining({ stage: 7, provider: "scripted", model: "scripted-model", toolSurface: "current" }),
      expect.objectContaining({ stage: 9, provider: "scripted", model: "scripted-model", reasoningConfigured: "medium", toolSurface: "current" }),
      expect.objectContaining({ stage: 10, provider: "anthropic", model: "composer", reasoningConfigured: "low" })]));
  });

  it("records the bundled model in run.json when a progress observer is attached", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) { return total / Math.max(1, count); }\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) { return total / count; }\n");
    const head = commitAll(repo, "change");
    const codegenieHome = mkdtempSync(path.join(tmpdir(), "codegenie-bundled-run-"));
    const runArtifactDir = path.join(codegenieHome, "run");
    const model = "deepseek/deepseek-v4.1-flash-1214";
    const cfg = liveConfig(runArtifactDir);
    const config: CodegenieConfig = { ...cfg, llm: { ...cfg.llm, provider: "openrouter", model, reasoning: "high" } };
    const onTelemetryEvent = vi.fn();
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-only-bundled-key");
    try {
      const real = createRealPiAiAdapter({ codegenieHome });
      const resolved = await real.resolveModel({ provider: "openrouter", model });
      expect(resolved?.catalogUse?.source).toBe("bundled");
      const scripted = liveReviewAdapter({ exerciseRecovery: false });
      await runReview({ mode: "commit_range", startCommit: base, endCommit: head }, config, {
        repoRoot: repo, runArtifactDir, codegenieHome, onTelemetryEvent,
        piAdapter: { ...scripted, resolveModel: () => resolved }
      });
      expect(onTelemetryEvent).toHaveBeenCalled();
      const { modelCatalog } = JSON.parse(readFileSync(path.join(runArtifactDir, "run.json"), "utf8"));
      expect(modelCatalog).toMatchObject({
        local: null, bundled: { state: "loaded", sha256: expect.stringMatching(/^[\da-f]{64}$/u) },
        modelsUsed: { [`openrouter/${model}`]: { source: "bundled", bundled: { id: model } } }
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("replays model calls across worktrees and operational settings, with a miss on a budget change", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export const value = 1;\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export const value = 2;\n");
    const head = commitAll(repo, "update value");
    const scratch = mkdtempSync(path.join(tmpdir(), "codegenie-worktree-cache-"));
    const otherWorktree = path.join(scratch, "other-worktree");
    git(repo, ["worktree", "add", "--detach", otherWorktree, head]);
    const config = {
      ...liveConfig(path.join(scratch, "first")),
      cache: { enabled: true, dir: path.join(scratch, "shared-cache") }
    };
    const operationalConfig = {
      ...config,
      llm: { ...config.llm, maxConcurrentCalls: 2 },
      review: {
        ...config.review,
        concurrency: 2,
        maxTimeMs: config.review.maxTimeMs * 2,
        perPassTimeoutMs: config.review.perPassTimeoutMs * 2
      }
    };
    const changedBudgetConfig = {
      ...operationalConfig,
      review: { ...operationalConfig.review, maxModelCalls: 13 }
    };
    for (const [name, repoRoot, runConfig, providerCalls] of [
      ["first", repo, config, 1],
      ["other-worktree", otherWorktree, config, 0],
      ["operational-change", otherWorktree, operationalConfig, 0],
      ["budget-change", otherWorktree, changedBudgetConfig, 1]
    ] as const) {
      const adapter = partialBudgetAdapter();
      const runArtifactDir = path.join(scratch, `${name}-artifacts`);
      const result = await runReview({ mode: "commit_range", startCommit: base, endCommit: head }, runConfig, {
        repoRoot,
        runArtifactDir,
        piAdapter: adapter
      });

      expect(result.coverage.partial, name).toBe(false);
      expect(adapter.callsByPrompt, name).toEqual({
        planner: providerCalls,
        packetReview: providerCalls * 2,
        composer: providerCalls,
        verifier: 0
      });
      if (providerCalls === 0) {
        const events = readJsonl<{ message: string }>(path.join(runArtifactDir, "events.jsonl"));
        expect(events.filter((event) => event.message === "model_call_cache_hit"), name).toHaveLength(4);
      }
    }
  });

  it.each([false, true])("reviews all eligible hunks in planner priority order until budget stops (limited=%s)", async limited => {
    const repo = initRepo();
    const files = ["a.ts", "excluded.ts", "m.ts", "schema.generated.ts", "z.ts"];
    for (const file of files) writeRepoFile(repo, file, "export const value = 1;\n");
    const base = commitAll(repo, "base");
    for (const file of files) writeRepoFile(repo, file, "export const value = 2;\n");
    const head = commitAll(repo, "change");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-planner-coverage-")), "review");
    const config = liveConfig(runArtifactDir);
    const reviewed: Array<Pick<ReviewPacket, "path" | "coverage" | "attentionNotes">> = [];
    const adapter = partialBudgetAdapter();
    const complete = adapter.complete!;
    adapter.complete = async (model, context, options) => {
      const prompt = firstPrompt(context);
      const dossier = extractPromptJson<PlannerDossier>(prompt, "planner-dossier");
      if (dossier) {
        const entries = [["a.ts", "skip"], ["z.ts", "deep"]] as const;
        return assistant([toolCall("plan", "submit_plan", {
          diffUnderstanding: { declaredIntent: "Change constants.", inferredBehavior: "Updates the exported values." },
          partialReview: { isPartial: true, reason: "Planned only one hunk.", reviewedHunks: 1, totalHunks: 3 },
          coverage: entries.map(([file, coverage]) => ({
            hunkId: dossier.hunkIndex.find(entry => entry.path === file)!.hunkIds[0],
            path: file,
            coverage,
            lenses: coverage === "skip" ? [] : ["core/code-review"],
            reason: "Prioritize the changed constant.",
            focusNotes: ["Check the exported value."]
          }))
        })]);
      }
      const packet = extractPromptJson<ReviewPacket>(prompt, "review-hunks");
      if (packet) reviewed.push(packet);
      return complete(model, context, options);
    };

    const result = await runReview({ mode: "commit_range", startCommit: base, endCommit: head }, {
      ...config,
      review: { ...config.review, maxModelCalls: limited ? 4 : 12 },
      classification: { pathRules: [{ pattern: "excluded.ts", processingMode: "skip", reason: "Excluded by the fixture policy" }] }
    }, { repoRoot: repo, runArtifactDir, piAdapter: adapter });

    expect(reviewed[0]).toMatchObject({ path: "z.ts", coverage: "deep" });
    expect(reviewed.map(packet => packet.path).sort()).toEqual(limited ? ["z.ts"] : ["a.ts", "m.ts", "z.ts"]);
    if (!limited) expect(reviewed).toContainEqual(expect.objectContaining({
      path: "a.ts", coverage: "normal", attentionNotes: expect.arrayContaining(["Check the exported value."])
    }));
    expect(result.coverage).toMatchObject({
      totalHunks: 5,
      reviewedHunks: limited ? 1 : 3,
      skippedHunks: limited ? 4 : 2,
      excludedHunks: 2,
      failedHunks: 0,
      coverageByLevel: { deep: 1, normal: 2, light: 0, skip: 2 },
      partial: limited,
      budgetStopped: limited
    });
    const coverage = JSON.parse(readFileSync(path.join(runArtifactDir, canonicalArtifactPath("coverage.json")), "utf8"));
    expect(coverage.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "excluded.ts", source: "config", status: "skipped", reason: "configured skip rule" }),
      expect.objectContaining({ path: "schema.generated.ts", source: "config", status: "skipped", reason: "generated file" }),
      ...["a.ts", "m.ts"].map(file => expect.objectContaining({ path: file, status: limited ? "skipped" : "reviewed",
        ...(limited ? { reason: "budget_stopped before dispatch" } : {}) }))
    ]));
    if (limited) {
      const score = scoreEvalRun({ name: "coverage-skips", should_find: [{ id: "skipped-hunk", path: "a.ts" }] },
        await loadEvalArtifacts(runArtifactDir), "live");
      expect(score.expectationResults[0]?.loss?.subReason).toBe("hunk-skipped-by-budget");
    }
    const plan = JSON.parse(readFileSync(path.join(runArtifactDir, canonicalArtifactPath("review-plan.json")), "utf8")) as ReviewPlan;
    expect(plan.partialReview).toBeUndefined();
    expect(plan.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "a.ts", coverage: "normal" }),
      expect.objectContaining({ path: "z.ts", coverage: "deep" })
    ]));
  });

  it("uses the Pi runner end to end for branch reviews with repair, retry, and explicit unresolved follow-ups", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / Math.max(1, count);\n}\n");
    commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / count;\n}\n");
    commitAll(repo, "remove zero guard", "Drops the fallback denominator for zero counts.");

    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-phase6-")), "live-review");
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const adapter = liveReviewAdapter();
    const output: string[] = [];

    try {
      const result = await runReview(
        { mode: "branch", branchName: "feature" },
        liveConfig(runArtifactDir),
        {
          repoRoot: repo,
          runArtifactDir,
          piAdapter: adapter,
          writeOutput: (text) => output.push(text)
        }
      );

      expect(result.summary).toContain("1 confirmed finding");
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toMatchObject({
        title: "Division by zero guard was removed",
        path: "app.ts",
        publication: "inline",
        finalBody: expect.stringContaining("return total / count;")
      });
      expect(result.needsHumanAttention).toEqual([expect.objectContaining({ question: "Check whether callers can pass zero count." })]);
      expect(output.join("\n")).toContain("1 confirmed finding");
      expect(output.join("\n")).toContain("Needs Human Attention");
      expect(output.join("\n")).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
      expect(output.join("\n")).toContain("Diagnostic token: [redacted:");
      expect(adapter.callsByPrompt).toMatchObject({
        planner: 1,
        packetReview: 3,
        verifier: 2,
        composer: 1
      });

      const modelCalls = readJsonl<{ stage: number; role: string; kind: string; status: string; attempt: number; errorCode?: string }>(
        path.join(runArtifactDir, "model-calls.jsonl")
      );
      expect(modelCalls.map((call) => call.stage)).toEqual(expect.arrayContaining([5, 7, 9, 10]));
      expect(modelCalls.some((call) => call.stage === 8)).toBe(false);
      expect(modelCalls).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 7, role: "packetReview", status: "schema_invalid", errorCode: "llm_schema_invalid" }),
        expect.objectContaining({ stage: 7, role: "packetReview", kind: "repair", status: "ok" }),
        expect.objectContaining({ stage: 9, role: "verifier", status: "transient_error", attempt: 1 }),
        expect.objectContaining({ stage: 9, role: "verifier", status: "ok", attempt: 2 }),
        expect.objectContaining({ stage: 10, role: "composer", kind: "initial", status: "ok" })
      ]));

      const events = readJsonl<{ stage: number; message: string; data?: Record<string, unknown> }>(path.join(runArtifactDir, "events.jsonl"));
      expect(events).toContainEqual(expect.objectContaining({ stage: 10, message: "submit_semantic_canonicalization_accepted" }));
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 1, message: "stage_started" }),
        expect.objectContaining({ stage: 1, message: "stage_completed" }),
        expect.objectContaining({ stage: 2, message: "stage_started" }),
        expect.objectContaining({ stage: 2, message: "stage_completed" }),
        expect.objectContaining({ stage: 3, message: "stage_started" }),
        expect.objectContaining({ stage: 3, message: "stage_completed" }),
        expect.objectContaining({ stage: 7, message: "follow_up_hint" })
      ]));
      // Stage 8 (targeted system review) was deleted in #114.
      expect(events.filter((event) => event.stage === 8)).toEqual([]);
      expect(deferredStage8Artifacts(runArtifactDir)).toEqual([]);
      expect(existsSync(path.join(runArtifactDir, "final-review.md"))).toBe(true);
      const finalReview = readFileSync(path.join(runArtifactDir, "final-review.md"), "utf8");
      expect(finalReview).not.toContain("Restore the guard");
      expect(finalReview).not.toContain("Original assessments and supporting evidence");
      expect(finalReview).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
      expect(finalReview).toContain("Diagnostic token: [redacted:");
      const compositionSources = readFileSync(path.join(runArtifactDir, "stages/10-composition/composition-sources.json"), "utf8");
      expect(compositionSources).toContain("[redacted:");
      expect(compositionSources).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
      expect(JSON.parse(compositionSources)).toMatchObject({
        sourceComponents: expect.arrayContaining([
          expect.objectContaining({
            kind: "fix",
            text: "Restore the guard or reject zero counts before division.",
            suggestionAssessment: expect.objectContaining({ status: "unverified" })
          }),
          expect.objectContaining({ kind: "evidence", text: "return total / count;" })
        ]),
        candidateMetadata: [expect.objectContaining({ findingId: expect.any(String), severity: "high", confidence: "high" })]
      });
      const runJson = JSON.parse(readFileSync(path.join(runArtifactDir, "run.json"), "utf8")) as {
        totals: { packets: number; candidates: number; verified: number; finalFindings: number };
      };
      expect(runJson.totals).toMatchObject({ packets: 1, candidates: 1, verified: 1, finalFindings: 1 });
      const telemetryJson = JSON.parse(readFileSync(path.join(runArtifactDir, "telemetry.json"), "utf8")) as {
        stages: Record<string, { startedAt?: string; completedAt?: string; runtimeMs: number }>;
        packets: { generated: number; reviewed: number };
        candidates: { generated: number; verificationScheduled: number };
        verdicts: { accept: number };
        finalSelection: { finalFindings: number };
      };
      expect(telemetryJson.stages["1"]).toMatchObject({ startedAt: expect.any(String), completedAt: expect.any(String) });
      expect(telemetryJson.stages["2"]).toMatchObject({ startedAt: expect.any(String), completedAt: expect.any(String) });
      expect(telemetryJson.stages["3"]).toMatchObject({ startedAt: expect.any(String), completedAt: expect.any(String) });
      expect(telemetryJson.stages).not.toHaveProperty("8");
      expect(telemetryJson.packets).toMatchObject({ generated: 1, reviewed: 1 });
      expect(telemetryJson.candidates).toMatchObject({ generated: 1, verificationScheduled: 1 });
      expect(telemetryJson.verdicts).toMatchObject({ accept: 1 });
      expect(telemetryJson.finalSelection).toMatchObject({ finalFindings: 1 });
    } finally {
      random.mockRestore();
    }
  });

  it("records a terminal failed-health event for a nested provider error", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / Math.max(1, count);\n}\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / count;\n}\n");
    const head = commitAll(repo, "remove zero guard");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-failed-health-")), "run");
    const adapter = partialBudgetAdapter();
    const fallback = adapter.complete;
    adapter.complete = async (model, context, options) => {
      const prompt = firstPrompt(context);
      if (options.submitToolName === "submit_review") {
        const packet = extractPromptJson<PacketHeaderStub>(prompt, "packet-header")!;
        const review = packetReviewFromPacket(packet);
        const [finding] = review.findings as Record<string, unknown>[];
        return assistant([toolCall("submit-review", "submit_review", { ...review, followUpHints: [], findings: [finding, {
          ...finding, title: "Fixture candidate with a completed verdict", failureMode: "The guard change could break a range check."
        }] })]);
      }
      if (prompt.includes("verification")) {
        if (prompt.includes("Fixture candidate with a completed verdict")) {
          return assistant([toolCall("submit-reject", "submit_verdict", {
            verdict: "reject", reason: "The range check is outside this change.", requiredEvidencePresent: true, falsePositiveRisk: "high",
            proofAssessment: { status: "refuted", evidence: "The patch changes only the divisor.", assumptions: [] }
          })]);
        }
        const raw = JSON.stringify({ error: { code: "invalid_encrypted_content", message: "opaque item ID should stay private" } });
        return { ...assistant([]), stopReason: "error", errorMessage: `400: ${JSON.stringify({ message: "Provider returned error", code: 400, metadata: { raw } })}` };
      }
      return fallback(model, context, options);
    };

    const review = await runReview({ mode: "commit_range", startCommit: base, endCommit: head }, liveConfig(runArtifactDir), {
      repoRoot: repo, runArtifactDir, piAdapter: adapter
    });

    expect(review.health).toMatchObject({ status: "failed", verificationCandidateCount: 2 });
    expect(review.coverage.verificationIncompleteCount).toBe(1);
    expect(readFileSync(path.join(runArtifactDir, "final-review.md"), "utf8"))
      .toContain("Verification did not finish for 1 of 2 candidates selected for verification.");
    const calls = readJsonl<{ stage: number; status: string; callId: string; workerId?: unknown }>(path.join(runArtifactDir, "model-calls.jsonl"));
    const call = calls.find((call) => call.stage === 9 && call.status !== "ok")!;
    expect(call.workerId).toEqual(expect.any(String));
    const detail = { stage: 9, workerId: call.workerId, callId: call.callId, providerErrorCode: "invalid_encrypted_content" };
    const events = readJsonl<{ message: string }>(path.join(runArtifactDir, "events.jsonl"));
    expect(events.filter((event) => event.message === "review_health_failed")).toEqual([
      expect.objectContaining({ stage: 9, level: "error", data: expect.objectContaining(detail) })
    ]);
    expect(events).toContainEqual(expect.objectContaining({ stage: 9, message: "stage_completed",
      data: expect.objectContaining({ incompleteCount: 1, verificationCandidateCount: 2 }) }));
    const run = JSON.parse(readFileSync(path.join(runArtifactDir, "run.json"), "utf8"));
    expect(run.outcome).toMatchObject({ status: "failed", exitCode: 1, failure: detail });
    expect(JSON.stringify(run.outcome)).not.toContain("opaque item ID should stay private");
    const artifacts = await loadEvalArtifacts(runArtifactDir);
    const score = scoreEvalRun({ name: "failed-verification" }, artifacts, "live");
    expect(score).toMatchObject({
      status: "error",
      error: { code: "review_failed", message: expect.stringContaining("invalid_encrypted_content") },
      metrics: { candidateFindings: 2, modelCalls: calls.length, reviewCompleteness: "partial" }
    });
    expect(score.error?.message).not.toContain("opaque item ID should stay private");
    expect(score.metrics.costUSD).toBeGreaterThan(0);
  });

  it.each([
    { sibling: "keep", retryReason: "network_error", errorMessage: "terminated: Too many invalid HTTP/2 frames (ERR_HTTP2_TOO_MANY_INVALID_FRAMES)" },
    { sibling: "keep", retryReason: "stream_error", errorMessage: "Unexpected stream event or serving route" },
    { sibling: "reject", retryReason: "stream_error", errorMessage: "Unexpected stream event or serving route" },
    { sibling: "none", retryReason: "network_error", errorMessage: "getaddrinfo ENOTFOUND verifier.example" }
  ])("classifies exhausted verifier transport retries ($retryReason, sibling=$sibling)", async ({ sibling, retryReason, errorMessage }) => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / Math.max(1, count);\n}\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / count;\n}\n");
    const head = commitAll(repo, "remove zero guard");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-verifier-transport-")), "run");
    const adapter = liveReviewAdapter({ exerciseRecovery: false });
    const complete = adapter.complete;
    const failedTitle = "Division result bypasses the range check";
    adapter.resolveModel = ({ provider, model }) => ({ provider: provider!, id: model!, raw: { id: model!, api: "faux" } });
    adapter.complete = async (model, context, options) => {
      const prompt = firstPrompt(context);
      if (options.submitToolName === "submit_review") {
        const packet = extractPromptJson<PacketHeaderStub>(prompt, "packet-header")!;
        const review = packetReviewFromPacket(packet);
        const [finding] = review.findings as Record<string, unknown>[];
        return assistant([toolCall("submit-review", "submit_review", { ...review, followUpHints: [], findings: [finding, {
          ...finding, severity: "medium", title: failedTitle,
          failureMode: "The denominator change could cause a range check to reject a formerly accepted result."
        }] })]);
      }
      if (options.submitToolName === "submit_verdict") {
        expect(model).toMatchObject({ provider: "openrouter", id: "verify" });
        if (sibling === "none") throw Object.assign(new Error(errorMessage), { code: "ENOTFOUND" });
        if (prompt.includes(failedTitle)) {
          const obtainedSource = context.messages.some(message => (message as { role?: string }).role === "toolResult");
          if (!obtainedSource) {
            return assistant([toolCall("read-verifier-source", "read_range", { path: "app.ts", source: { kind: "head" }, startLine: 1, endLine: 3 })]);
          }
          if (retryReason === "network_error") throw new Error(errorMessage);
          return { ...assistant([]), stopReason: "error", errorMessage };
        }
        if (sibling === "reject") {
          return assistant([toolCall("submit-reject", "submit_verdict", {
            verdict: "reject", reason: "The relevant caller already guarantees a positive count.",
            requiredEvidencePresent: true, falsePositiveRisk: "high",
            proofAssessment: { status: "refuted", evidence: "The caller checks count before dividing.", assumptions: [] }
          })]);
        }
      }
      return complete(model, context, options);
    };

    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const config = liveConfig(runArtifactDir);
      const result = await runReview({ mode: "commit_range", startCommit: base, endCommit: head }, {
        ...config, llm: { ...config.llm, stages: { verify: { model: "openrouter/verify" } } }
      }, { repoRoot: repo, runArtifactDir, piAdapter: adapter });
      const allFailed = sibling === "none";
      const incompleteCount = allFailed ? 2 : 1;
      expect(result.coverage).toMatchObject({ partial: true, reviewedHunks: 1, verificationIncompleteCount: incompleteCount });
      expect(result.health).toMatchObject({ status: allFailed ? "failed" : "incomplete", verificationCandidateCount: 2 });
      expect([...result.findings, ...result.summaryOnlyFindings].map(finding => finding.title))
        .toEqual(sibling === "keep" ? ["Division by zero guard was removed"] : []);
      if (sibling === "keep") expect(adapter.callsByPrompt.composer).toBe(1);

      const calls = readJsonl<{ stage: number; kind: string; attempt: number; callId: string; promptHash: string }>(
        path.join(runArtifactDir, "model-calls.jsonl")
      ).filter(call => call.stage === 9 && call.kind === (allFailed ? "initial" : "tool-continuation"));
      const promptHashes = new Set(calls.map(call => call.promptHash));
      expect(promptHashes.size).toBe(incompleteCount);
      const records = JSON.parse(readFileSync(path.join(runArtifactDir, canonicalArtifactPath("verification.json")), "utf8"));
      for (const promptHash of promptHashes) {
        const attempts = calls.filter(call => call.promptHash === promptHash);
        expect(attempts.map(call => call.attempt)).toEqual([1, 2, 3, 4]);
        const terminal = attempts[3]!;
        expect(terminal).toMatchObject({ retryReason, retryExhausted: true, errorMessage });
        const diagnostic = { stage: 9, kind: allFailed ? "failure" : "incomplete", code: "llm_call_failed", callId: terminal.callId,
          workItem: expect.any(String), reason: expect.stringContaining(errorMessage), recoveryExhausted: true };
        expect(result.coverage.diagnostics).toContainEqual(expect.objectContaining(diagnostic));
        expect(records).toContainEqual(expect.objectContaining({ verificationStatus: "incomplete",
          verdict: expect.objectContaining({ verdict: "incomplete", diagnostic: expect.objectContaining(diagnostic) }) }));
      }
      expect(readFileSync(path.join(runArtifactDir, "final-review.md"), "utf8"))
        .toContain(allFailed ? "Review failed." : "Review incomplete.");
      const run = JSON.parse(readFileSync(path.join(runArtifactDir, "run.json"), "utf8"));
      expect(run.outcome).toMatchObject(allFailed ? { status: "failed", exitCode: 1 } : { status: "completed_partial", exitCode: 0 });
    } finally {
      random.mockRestore();
    }
  });

  it("retains verified findings when the budget stops verification", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / Math.max(1, count);\n}\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "app.ts", "export function divide(total: number, count: number) {\n  return total / count;\n}\n");
    const head = commitAll(repo, "remove zero guard");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-verification-budget-")), "run");
    const config = liveConfig(runArtifactDir);
    const adapter = liveReviewAdapter({ exerciseRecovery: false });
    const complete = adapter.complete;
    const maxBudgetTokens = 100_000;
    adapter.complete = async (model, context, options) => {
      const prompt = firstPrompt(context);
      if (options.submitToolName === "submit_review") {
        const packet = extractPromptJson<PacketHeaderStub>(prompt, "packet-header")!;
        const review = packetReviewFromPacket(packet);
        const [finding] = review.findings as Record<string, unknown>[];
        return assistant([toolCall("submit-review", "submit_review", { ...review, followUpHints: [], findings: [finding, {
          ...finding, severity: "medium", title: "Division result bypasses the range check",
          failureMode: "The denominator change could cause a range check to reject a formerly accepted result."
        }] })]);
      }
      const response = await complete(model, context, options);
      if (options.submitToolName !== "submit_verdict") return response;
      expect(prompt).toContain("Division by zero guard was removed");
      // The first completed verdict uses the rest of the run budget after the planner and packet R+B calls.
      const input = maxBudgetTokens - 3 * 140 - 40;
      return { ...response, usage: { input, output: 40, totalTokens: input + 40 } };
    };

    const result = await runReview({ mode: "commit_range", startCommit: base, endCommit: head }, {
      ...config, review: { ...config.review, maxBudgetTokens, concurrency: 1 }
    }, { repoRoot: repo, runArtifactDir, piAdapter: adapter });

    expect(adapter.callsByPrompt).toMatchObject({ verifier: 1, composer: 0 });
    expect(result.coverage).toMatchObject({ partial: true, reviewedHunks: 1, verificationIncompleteCount: 1,
      budgetStop: { reason: "max_budget_tokens", stage: 9 } });
    expect(result.health).toMatchObject({ status: "incomplete", verificationCandidateCount: 2 });
    expect(result.health?.diagnostics).toContainEqual(expect.objectContaining({ stage: 9, kind: "incomplete", code: "budget_exhausted" }));
    expect(result.composition?.mode).toBe("deterministic_fallback");
    expect([...result.findings, ...result.summaryOnlyFindings].map((finding) => finding.title)).toEqual(["Division by zero guard was removed"]);
    expect(readFileSync(path.join(runArtifactDir, "final-review.md"), "utf8")).toContain("Division by zero guard was removed");
    const run = JSON.parse(readFileSync(path.join(runArtifactDir, "run.json"), "utf8"));
    expect(run.outcome).toMatchObject({ status: "completed_partial", exitCode: 0 });
  });

  it("marks budget-limited packet dispatch as a partial run with explicit artifacts", async () => {
    const repo = initRepo();
    for (const name of ["one", "two", "three", "four"]) {
      writeRepoFile(repo, `${name}.ts`, `export const ${name} = 1;\n`);
    }
    const base = commitAll(repo, "base");
    git(repo, ["checkout", "-b", "feature"]);
    for (const name of ["one", "two", "three", "four"]) {
      writeRepoFile(repo, `${name}.ts`, `export const ${name} = 2;\n`);
    }
    const head = commitAll(repo, "feature");
    const runArtifactDir = path.join(mkdtempSync(path.join(tmpdir(), "codegenie-partial-budget-")), "live-review");
    const adapter = partialBudgetAdapter();

    const result = await runReview(
      { mode: "commit_range", startCommit: base, endCommit: head },
      {
        ...liveConfig(runArtifactDir),
        review: { ...defaultConfig.review, concurrency: 1, maxModelCalls: 4 },
        llm: { provider: "scripted", model: "scripted-model", maxConcurrentCalls: 1 }
      },
      {
        repoRoot: repo,
        runArtifactDir,
        piAdapter: adapter
      }
    );

    expect(adapter.callsByPrompt).toMatchObject({ planner: 1, packetReview: 2, verifier: 0, composer: 1 });
    expect(result.coverage).toMatchObject({
      partial: true,
      budgetStopped: true,
      reviewedHunks: 1,
      skippedHunks: 3,
      excludedHunks: 0,
      failedHunks: 0,
      budgetStop: expect.objectContaining({ reason: "max_model_calls", stage: 7 })
    });
    expect(result.coverage.unreviewedHunksByPath).toHaveLength(3);

    const finalReview = readFileSync(path.join(runArtifactDir, "final-review.md"), "utf8");
    expect(finalReview).toContain("**Partial review:** 3 hunks were not reviewed because budget was exhausted before dispatch.");
    expect(finalReview).toContain("**Incomplete work:** skipped due to budget 3.");
    expect(finalReview).toContain("Unreviewed hunks by file:");
    expect(finalReview).toContain("budget stopped before dispatch");

    const coverageJson = JSON.parse(readFileSync(path.join(runArtifactDir, canonicalArtifactPath("coverage.json")), "utf8")) as {
      status: { budgetStop?: { reason?: string }; unreviewedHunksByPath?: unknown[] };
      records: Array<{ status: string; reason?: string }>;
    };
    expect(coverageJson.status.budgetStop).toMatchObject({ reason: "max_model_calls" });
    expect(coverageJson.status.unreviewedHunksByPath).toHaveLength(3);
    expect(coverageJson.records.filter((record) => record.status === "skipped" && record.reason === "budget_stopped before dispatch")).toHaveLength(3);

    const runJson = JSON.parse(readFileSync(path.join(runArtifactDir, "run.json"), "utf8")) as {
      outcome: { status: string; exitCode: number; budgetStop?: { reason?: string } };
      budgetStop?: { reason?: string };
    };
    expect(runJson.outcome).toMatchObject({ status: "completed_partial", exitCode: 0 });
    expect(runJson.outcome.budgetStop).toMatchObject({ reason: "max_model_calls" });
    expect(runJson.budgetStop).toMatchObject({ reason: "max_model_calls" });

    const telemetryJson = JSON.parse(readFileSync(path.join(runArtifactDir, "telemetry.json"), "utf8")) as {
      budgetStop?: { reason?: string };
    };
    expect(telemetryJson.budgetStop).toMatchObject({ reason: "max_model_calls" });

    const events = readJsonl<{ stage?: number; message: string; data?: { reason?: string } }>(path.join(runArtifactDir, "events.jsonl"));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: "budget_stopped", data: expect.objectContaining({ reason: "max_model_calls" }) }),
      expect.objectContaining({ stage: 7, message: "packet_review_no_findings" })
    ]));
  });
});

function liveConfig(runArtifactDir: string): CodegenieConfig {
  return {
    ...defaultConfig,
    lenses: { enabled: ["core/code-review"], disabled: [], extraSkillPaths: [] },
    llm: { provider: "scripted", model: "scripted-model", maxConcurrentCalls: 1 },
    telemetry: { ...defaultConfig.telemetry, enabled: true, runDir: path.dirname(runArtifactDir) },
    review: { ...defaultConfig.review, concurrency: 1, maxModelCalls: 12 }
  };
}

function liveReviewAdapter({ exerciseRecovery = true }: { exerciseRecovery?: boolean } = {}): PiAiAdapter & { callsByPrompt: Record<"planner" | "packetReview" | "verifier" | "composer", number> } {
  const callsByPrompt = {
    planner: 0,
    packetReview: 0,
    verifier: 0,
    composer: 0
  };

  return {
    callsByPrompt,
    resolveModel: () => ({ provider: "scripted", id: "scripted-model", raw: { id: "scripted-model", api: "faux" } }),
    complete: async (_model, context, options) => {
      const prompt = firstPrompt(context);
      if (prompt.includes("planning")) {
        callsByPrompt.planner += 1;
        const dossier = extractPromptJson<PlannerDossier>(prompt, "planner-dossier");
        if (!dossier) {
          throw new Error("planner prompt did not include dossier");
        }
        return assistant([toolCall("submit-plan-live", "submit_plan", planFromDossier(dossier))]);
      }
      if (options.submitToolName === undefined && prompt.includes("untrusted-data label=review-hunks")) {
        callsByPrompt.packetReview += 1;
        return assistant([{ type: "text", text: "Division by zero guard was removed in app.ts:2." }]);
      }
      if (options.submitToolName === "submit_review" || prompt.includes("untrusted-data label=packet-header")) {
        callsByPrompt.packetReview += 1;
        if (exerciseRecovery && callsByPrompt.packetReview === 2) {
          return assistant([toolCall("submit-review-invalid", "submit_review", {})]);
        }
        const packet = extractPromptJson<PacketHeaderStub>(prompt, "packet-header");
        if (!packet) {
          throw new Error("packet convert prompt did not include packet-header");
        }
        return assistant([toolCall("submit-review-live", "submit_review", packetReviewFromPacket(packet))]);
      }
      if (prompt.includes("composition")) {
        callsByPrompt.composer += 1;
        const groups = extractPromptJson<Array<{ representativeId?: string; representative?: { id?: string }; sourceComponents: Array<{ id: string; kind: string; text: string; suggestionAssessment?: { status: string }; provenanceOnly?: boolean }> }>>(prompt, "grouped-findings") ?? [];
        const findingId = groups[0]?.representativeId ?? groups[0]?.representative?.id;
        if (!findingId) {
          throw new Error("composer prompt did not include a finding id");
        }
        return assistant([toolCall("submit-composition-live", "submit_composition", {
          summary: "⚠️ Found 1 verified issue.",
          attentionResolutions: (extractPromptJson<{ concerns: Array<{ id: string }> }>(prompt, "attention-reconciliation")?.concerns ?? [])
            .map(concern => ({ concernId: concern.id, disposition: "unresolved", supportingRefs: [], rationale: "Caller inputs are not established by supplied evidence." })),
          composedFindings: [
            {
              findingIds: [findingId],
              sections: ["impact", "verification", "fix", "test"].flatMap(kind => {
                const sources = groups.flatMap(group => group.sourceComponents).filter(source => source.kind === kind && !source.provenanceOnly && ((kind !== "fix" && kind !== "test") || source.suggestionAssessment?.status === "supported"));
                const refs = sources.map(source => source.id);
                // Redundant wrong-kind attribution is corrected locally.
                if (callsByPrompt.composer === 1 && kind === "impact") refs.push(groups.flatMap(group => group.sourceComponents).find(source => source.kind === "verification")!.id);
                return sources.length ? [{ kind, text: sources.map(source => source.text).join("\n") + (kind === "impact" ? " Diagnostic token: ghp_abcdefghijklmnopqrstuvwxyz1234567890." : ""), sourceRefs: refs }] : [];
              }),
              retainedSourceRefs: groups.flatMap(group => group.sourceComponents).filter(source => source.provenanceOnly || ((source.kind === "fix" || source.kind === "test") && source.suggestionAssessment?.status !== "supported")).map(source => source.id),
              evidenceRefs: groups.flatMap(group => group.sourceComponents).filter(source => source.kind === "evidence").map(source => source.id),
              finalBody:
                "Restoring the guard preserves the previous behavior when count is zero. Diagnostic token: ghp_abcdefghijklmnopqrstuvwxyz1234567890.",
              publication: "inline"
            }
          ]
        })]);
      }
      if (prompt.includes("verification")) {
        callsByPrompt.verifier += 1;
        if (exerciseRecovery && callsByPrompt.verifier === 1) {
          const error = new Error("rate limited") as Error & { status: number; headers: Record<string, string> };
          error.status = 429;
          error.headers = { "retry-after": "0" };
          throw error;
        }
        return assistant([toolCall("submit-verdict-live", "submit_verdict", {
          verdict: "keep",
          reason: "The changed code divides by an unguarded parameter.",
          proofAssessment: { status: "established", evidence: "The divisor guard was removed.", assumptions: [] },
          requiredEvidencePresent: true,
          falsePositiveRisk: "low"
        })]);
      }
      throw new Error("unknown live review prompt");
    },
    validateToolCall: (tools, call) => validateToolCall(tools, call)
  };
}

function partialBudgetAdapter(): PiAiAdapter & { callsByPrompt: Record<"planner" | "packetReview" | "verifier" | "composer", number> } {
  const callsByPrompt = {
    planner: 0,
    packetReview: 0,
    verifier: 0,
    composer: 0
  };

  return {
    callsByPrompt,
    resolveModel: () => ({ provider: "scripted", id: "scripted-model", raw: { id: "scripted-model", api: "faux" } }),
    complete: async (_model, context, options) => {
      const prompt = firstPrompt(context);
      if (prompt.includes("planning")) {
        callsByPrompt.planner += 1;
        const dossier = extractPromptJson<PlannerDossier>(prompt, "planner-dossier");
        if (!dossier) {
          throw new Error("planner prompt did not include dossier");
        }
        return assistant([toolCall("submit-plan-partial", "submit_plan", planFromDossier(dossier))]);
      }
      if (options.submitToolName === undefined && prompt.includes("untrusted-data label=review-hunks")) {
        callsByPrompt.packetReview += 1;
        return assistant([{ type: "text", text: "Reviewed the diff hunks and found no concrete failure mode." }]);
      }
      if (options.submitToolName === "submit_review" || prompt.includes("untrusted-data label=packet-header")) {
        callsByPrompt.packetReview += 1;
        return assistant([toolCall("submit-review-empty", "submit_review", {
          reviewStatus: "no_findings",
          findings: [],
          followUpHints: [],
          uncertainties: [],
          noFindingReason: "Reviewed the diff hunks and found no concrete failure mode."
        })]);
      }
      if (prompt.includes("composition")) {
        callsByPrompt.composer += 1;
        return assistant([toolCall("submit-composition-empty", "submit_composition", {
          summary: "No credible findings.",
          composedFindings: []
        })]);
      }
      if (prompt.includes("verification")) {
        callsByPrompt.verifier += 1;
        return assistant([toolCall("submit-verdict-unused", "submit_verdict", {
          verdict: "reject",
          reason: "No candidates should be verified in this test.",
          requiredEvidencePresent: false,
          falsePositiveRisk: "high"
        })]);
      }
      throw new Error("unknown live review prompt");
    },
    validateToolCall: (tools, call) => validateToolCall(tools, call)
  };
}

function planFromDossier(dossier: PlannerDossier): Record<string, unknown> {
  return {
    diffUnderstanding: {
      declaredIntent: "Remove divide guard.",
      inferredBehavior: "The divide helper now uses count directly."
    },
    coverage: dossier.files.flatMap((file) =>
      file.hunks.map((hunk) => ({
        hunkId: hunk.hunkId,
        path: file.path,
        coverage: "normal",
        lenses: ["core/code-review"],
        surroundingContextHints: [],
        reason: "The hunk changes divisor behavior.",
        focusNotes: ["The changed code removes a guard around a divisor."],
        relatedSymbols: ["divide"]
      }))
    )
  };
}

type PacketHeaderStub = {
  path: string;
  hunks: Array<{ id: string; head: { start: number; lines: number } }>;
};

function packetReviewFromPacket(packet: PacketHeaderStub): Record<string, unknown> {
  const hunk = packet.hunks[0];
  if (!hunk) {
    throw new Error("expected packet hunk");
  }
  const line = hunk.head.start + (hunk.head.lines > 1 ? 1 : 0);
  return {
    findings: [
      {
        title: "Division by zero guard was removed",
        severity: "high",
        confidence: "high",
        path: packet.path,
        anchor: { path: packet.path, line, side: "RIGHT", hunkId: hunk.id },
        category: "correctness",
        evidence: { changedCode: "return total / count;" },
        failureMode: "Calling divide with count equal to zero now returns Infinity instead of using the previous fallback denominator.",
        whyThisMatters: "Callers that rely on a finite result can now propagate invalid numeric values.",
        suggestedFix: "Restore the guard or reject zero counts before division.",
        suggestedTest: "Add a test for divide(total, 0).",
        verification: "The changed hunk replaces Math.max(1, count) with count."
      }
    ],
    followUpHints: [
      {
        question: "Check whether callers can pass zero count.",
        files: ["app.ts"],
        symbols: ["divide"],
        suggestedLenses: ["core/code-review"],
        reason: "The changed function now divides by count directly.",
        confidence: "medium"
      }
    ],
    uncertainties: []
  };
}

function firstPrompt(context: { messages: unknown[] }): string {
  const first = context.messages[0];
  if (first && typeof first === "object" && "content" in first) {
    return String((first as { content?: unknown }).content ?? "");
  }
  return "";
}

function assistant(
  content: PiAssistantMessage["content"],
  stopReason: PiAssistantMessage["stopReason"] = content.some((part) => part.type === "toolCall") ? "toolUse" : "stop"
): PiAssistantMessage {
  return {
    role: "assistant",
    provider: "scripted",
    model: "scripted-model",
    content,
    usage: {
      input: 100,
      output: 40,
      totalTokens: 140,
      cost: { total: 0.02 }
    },
    stopReason,
    timestamp: 0
  };
}

function toolCall(id: string, name: string, args: Record<string, unknown>): PiToolCall {
  return {
    type: "toolCall",
    id,
    name,
    arguments: args,
    ...(name.startsWith("submit_") ? { argumentParse: { state: "strict" as const } } : {})
  };
}

function extractPromptJson<T>(prompt: string, label: string): T | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`untrusted-data label=${escaped}\\n([\\s\\S]*?)\\n\`{4,}`, "u").exec(prompt);
  if (!match?.[1]) {
    return undefined;
  }
  return JSON.parse(match[1]) as T;
}

function readJsonl<T>(filePath: string): T[] {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

function deferredStage8Artifacts(runArtifactDir: string): string[] {
  return readdirSync(runArtifactDir).filter((entry) =>
    /(^|[-_])stage[-_]?8($|[-_.])|system[-_]?follow[-_]?up|system[-_]?review|review[-_]?signals/iu.test(entry)
  );
}
