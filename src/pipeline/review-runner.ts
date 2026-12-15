import { deriveReviewHealth, reviewDiagnostic } from "../util/review-health.js";
import { DEFAULT_TRACE_DEPENDENTS } from "../config/schema.js";
import path from "node:path";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRunTelemetry, provisionCodegenieGitignore } from "../telemetry/run-artifacts.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import { parseDiff } from "../git/diff-parser.js";
import { classifyChangedFiles, filterDiffFiles } from "../git/file-classifier.js";
import { createGitClient, type InternalGitClient } from "../git/git-client.js";
import { captureLocalReview } from "../git/local-review.js";
import { SourceResolver } from "../repo/source-resolver.js";
import { cleanupPullRequestRefs, resolveReviewCommandTarget } from "../git/review-input-resolver.js";
import { scrubGitHubSecrets } from "../github/comment-sanitizer.js";
import { GitHubVerdictRefused, maybePublishToGitHub } from "../github/publisher.js";
import { createGitHubClient } from "../github/github-client.js";
import { createPiRunner } from "../llm/pi-runner.js";
import { isReasoningLevel } from "../provider/reasoning.js";
import { assertRepositoryToolSurfaceAvailable } from "../llm/tool-definitions.js";
import type { CreateRunnerOptions, LlmCallUsage, LlmRunner, ModelCallCache, PiAiAdapter } from "../llm/llm-runner.js";
import { buildModelCallCacheKey, createModelCallCache } from "../llm/model-call-cache.js";
import { createToolResultCache } from "../llm/tool-result-cache.js";
import { createFakeRunner, shouldUseFakeRunner } from "../llm/fake-runner.js";
import { buildRepositoryIndex } from "../repo/repository-index.js";
import { buildLensRegistry, droppedLensesFromFailures } from "../skills/lens-registry.js";
import { createPromptBuilder } from "../skills/prompt-builder.js";
import { loadSkills } from "../skills/skill-loader.js";
import type {
  BudgetExtension,
  BudgetStop,
  BudgetLimitEvent,
  BudgetSummary,
  BudgetStopReason,
  BudgetUsageByStage,
  ContextPressureSummary,
  CodegenieConfig,
  ConfigSource,
  ConfigWarning,
  CoverageLevel,
  DiffFile,
  FileFilterDecision,
  GitHubClient,
  OutputFormat,
  PacketReviewResult,
  RepositoryToolsHost,
  ResolvedReviewInput,
  ReviewCommandTarget,
  ReviewContext,
  ReviewInput,
  ReviewPacket,
  ReviewPlan,
  ReviewResult,
  ReviewRunStats,
  ReviewStage,
  RunCoverageStatus,
  RunOutcome,
  TelemetryEvent
} from "../types.js";
import { CodegenieError, ReviewTargetUsageError, errorExitCode, isCodegenieError } from "../util/errors.js";
import { buildPlannerDossier, runPlanner } from "./planner.js";
import { replayPlanner, type PlannerReplay } from "./planner-replay.js";
import { TransportAdmissionError } from "../llm/transport-admission.js";
import { buildReviewPackets, packetReviewContextFromDossier } from "./packet-builder.js";
import { runLensPackets } from "./lens-runner.js";
import { aggregateAttentionEfficiency, buildAttentionRecords } from "./attention.js";
import { applyCoverageEscalations } from "./coverage-escalation.js";
import { promoteUncertaintiesForVerification } from "./uncertainty-promotion.js";
import { verifyFindings } from "./verifier.js";
import { dedupeRankAndComposeReview, refreshReviewHealth, reviewRetainedOnCompositionFailure } from "./composer.js";
import { renderMarkdownReview } from "../output/markdown-renderer.js";
import { renderReviewForStdout, renderPostingSummaryForStdout } from "../output/stdout-renderer.js";
import { BUDGET_SKIPPED_REASON, isDisclosableCoverageReason, PLANNER_DEGRADED_REASON, uniqueDisclosableCoverageReasons } from "../util/coverage-reasons.js";
import { sha256Hex } from "../util/hashing.js";
import { scaleBudgetValue, scaleOptionalBudgetValue } from "../util/budget.js";
import { scheduleLongTimeout } from "../util/long-timeout.js";
import { codegenieVersionInfo } from "../util/version-info.js";
import { isReviewStage, STAGE_LABELS } from "../review-stages.js";

type RunReviewOverrides = {
  repoRoot?: string;
  codegenieHome?: string;
  configSources?: Record<string, ConfigSource>;
  runArtifactDir?: string;
  format?: OutputFormat;
  postGithubComments?: boolean;
  reviewContext?: ReviewContext;
  skipGithubInlineComments?: boolean;
  explicitGitHubReviewMode?: boolean;
  repoLensesDisabled?: boolean;
  repoRemovedEnabledLenses?: string[];
  repoSkipSvgReview?: boolean;
  onPosting?: (posting: import("../types.js").RunPostingRecord) => void;
  onRetainedReview?: (review: ReviewResult) => void;
  configWarnings?: ConfigWarning[];
  conciseTargetErrors?: boolean;
  writeOutput?: (text: string) => void;
  runner?: LlmRunner;
  piAdapter?: PiAiAdapter;
  fetchForCall?: CreateRunnerOptions["fetchForCall"];
  plannerReplay?: PlannerReplay;
  github?: GitHubClient;
  onRunStart?: (run: { runId: string; runDir: string }) => void;
  onInventory?: (inventory: { filesChanged: number; keptFiles: number }) => void;
  onTelemetryEvent?: (event: Omit<TelemetryEvent, "runId" | "eventId" | "timestamp">) => void;
};

type RunContext = {
  runId: string;
  readonly currentStage: ReviewStage | 0;
  telemetry: TelemetryRecorder;
  logger: ReturnType<typeof createRunTelemetry>["logger"];
  budget: BudgetLedger;
  abort: AbortController;
  addCleanupTask(task: () => Promise<void>): void;
  setReviewRefs(baseRef: string, headRef: string): void;
  finalize(outcome: RunOutcome): Promise<void>;
};

type CoverageOptions = {
  allFiles?: DiffFile[];
  packets?: ReviewPacket[];
  degradedPlanning?: boolean;
  budgetStopped?: boolean;
  budgetStop?: BudgetStop;
};

type PullRequestRefLockOwner = {
  runId?: string;
  prNumber?: number;
  pid?: number;
  acquiredAt?: string;
};

const MISSING_LOCK_OWNER_STALE_MS = 5_000;

export async function runReview(
  input: ReviewInput | ReviewCommandTarget,
  config: CodegenieConfig,
  overrides: RunReviewOverrides = {}
): Promise<ReviewResult> {
  assertRepositoryToolSurfaceAvailable(config.review.toolSurface);
  const repoRoot = await resolveRunRepoRoot(overrides.repoRoot);
  let verdictIdentityAllowed = true;
  if (input.mode === "github_pr" && overrides.postGithubComments === true && config.github.reviewMode === "approve") {
    const github = overrides.github ?? createGitHubClient(repoRoot);
    overrides = { ...overrides, github };
    const identity = await github.getReviewIdentity().catch(() => undefined);
    if (identity !== "bot") {
      verdictIdentityAllowed = false;
      if (identity === "user" && overrides.explicitGitHubReviewMode === true) {
        throw new CodegenieError("invalid_args", "--review-mode approve requires a GitHub App installation or bot token");
      }
      const notice = "GitHub approve mode requires a verified bot identity. Posting comments only.";
      process.stderr.write(`${notice}\n`);
      config = { ...config, github: { ...config.github, reviewMode: "comment" } };
    }
  }
  const run = await startRun(config, input, repoRoot, overrides);
  const reviewContext = overrides.reviewContext;
  let retainedReview: ReviewResult | undefined;
  let failureTarget: ResolvedReviewInput | undefined;
  let postingStarted = false;
  let plannerSkipped = false;
  let policyExclusions: ReturnType<typeof policyExcludedFiles> = [];
  const publishOptions = () => ({
    ...(overrides.github !== undefined ? { github: overrides.github } : {}),
    ...(overrides.skipGithubInlineComments === true ? { skipInlineComments: true } : {}),
    ...(overrides.onPosting !== undefined ? { onPosting: overrides.onPosting } : {}),
    policyExclusions, plannerSkipped, verdictIdentityAllowed, postRequested: overrides.postGithubComments === true
  });

  try {
    await registerPullRequestRefCleanup(input, repoRoot, run);
    run.telemetry.event({
      stage: 1,
      level: "info",
      message: "stage_started",
      data: { name: "input_resolution" }
    });
    if (reviewContext !== undefined) {
      run.telemetry.event({
        stage: 1,
        level: "info",
        message: "review context loaded",
        data: {
          ...reviewContextCounts(reviewContext),
          ...(reviewContext.description !== undefined ? { descriptionSha256: sha256Hex(reviewContext.description) } : {}),
          ...(reviewContext.hints !== undefined ? { hintsSha256: sha256Hex(reviewContext.hints) } : {})
        }
      });
    }
    const { resolved, git } = await resolveInput(input, config, run, repoRoot, overrides);
    const gitOptions = git !== undefined ? { git } : {};
    failureTarget = resolved;
    throwIfHardAborted(run);
    const untrackedNotice = localUntrackedNotice(resolved);
    if (untrackedNotice !== undefined) {
      run.logger.warn({
        runId: run.runId, stage: 1, event: "local_review_untracked_files",
        message: untrackedNotice, data: { count: resolved.untrackedFiles }
      });
    }
    await run.telemetry.writeArtifact("resolved-input.json", summarizeResolvedInput(resolved));
    run.telemetry.event({
      stage: 1,
      level: "info",
      message: "stage_completed",
      data: {
        mode: resolved.mode,
        commits: resolved.commits.length,
        prNumber: resolved.pr?.number ?? null
      }
    });
    run.telemetry.event({
      stage: 2,
      level: "info",
      message: "stage_started",
      data: { name: "diff_parsing_filtering" }
    });
    const diff = parseDiff(resolved.rawDiff);
    await run.telemetry.writeArtifact("diff.json", diff);
    run.telemetry.event({
      stage: 2,
      level: "info",
      message: "pipeline_metrics",
      data: {
        totals: { filesChanged: diff.files.length, hunks: diffHunkCount(diff.files) },
        coverage: { hunks: { total: diffHunkCount(diff.files) } }
      }
    });

    const { kept, decisions } = await filterDiffFiles(resolved, diff, config, run.telemetry, gitOptions);
    policyExclusions = policyExcludedFiles(diff.files, decisions, overrides.repoSkipSvgReview === true);
    throwIfHardAborted(run);
    await run.telemetry.writeArtifact("file-filter-decisions.json", decisions);
    run.telemetry.event({
      stage: 2,
      level: "info",
      message: "stage_completed",
      data: {
        files: diff.files.length,
        keptFiles: kept.length,
        skippedFiles: decisions.filter((decision) => decision.action === "skip").length
      }
    });
    overrides.onInventory?.({ filesChanged: diff.files.length, keptFiles: kept.length });
    if (isZeroWork(diff.files, kept)) {
      if (overrides.plannerReplay !== undefined) throw new TransportAdmissionError("binding_mismatch");
      await validateExplicitCliLensesForZeroWork(config, repoRoot, run);
    }
    postingStarted = isZeroWork(diff.files, kept);
    const zeroWork = await maybeZeroWork(diff.files, kept, decisions, resolved, config, run, overrides, publishOptions());
    if (zeroWork) {
      await run.finalize({ status: "completed_full", exitCode: 0 });
      return zeroWork;
    }
    run.telemetry.event({
      stage: 3,
      level: "info",
      message: "stage_started",
      data: { name: "file_classification", keptFiles: kept.length }
    });
    const fileFacts = await classifyChangedFiles(resolved, kept, decisions, config, run.telemetry, gitOptions);
    throwIfHardAborted(run);
    await run.telemetry.writeArtifact("file-facts.json", fileFacts);
    run.telemetry.event({
      stage: 3,
      level: "info",
      message: "stage_completed",
      data: {
        files: fileFacts.length,
        keptFiles: kept.length,
        highPriorityFiles: fileFacts
          .filter((fact) => fact.reviewPriority === "critical" || fact.reviewPriority === "high")
          .length
      }
    });
    const repoIndex = await buildRepositoryIndex(resolved, kept, fileFacts, config, run.telemetry, gitOptions);
    throwIfHardAborted(run);
    const services = await createPipelineServices(config, repoRoot, resolved, run, overrides);
    for (const lens of services.lensRegistry.allLenses()) {
      if (!lens.enabled && (overrides.repoRemovedEnabledLenses?.includes(lens.id) ||
          (overrides.repoLensesDisabled === true && lens.enabledByDefault && config.lenses.disabled.includes(lens.id)))) {
        policyExclusions.push({ name: lens.id, reason: "lens disabled by repository config" });
      }
    }
    if (services.runner.stageModels) {
      run.telemetry.event({ stage: 0, level: "info", message: "stage_models", data: { models: services.runner.stageModels } });
    }
    const dossier = await buildPlannerDossier(resolved, kept, fileFacts, decisions, repoIndex, run.telemetry, {
      lenses: services.lenses,
      allFiles: diff.files,
      ...(reviewContext?.description !== undefined ? { description: reviewContext.description } : {})
    });
    const plannerResult = overrides.plannerReplay !== undefined
      ? await replayPlanner(overrides.plannerReplay, dossier, resolved.rawDiff, run.telemetry)
      : await runPlanner(dossier, config, run.telemetry, {
          runner: services.runner,
          promptBuilder: services.promptBuilder,
          lenses: services.lenses,
          skills: services.skills
        });
    throwIfHardAborted(run);
    const packets = applyCoverageEscalations(
      await buildReviewPackets(plannerResult.plan, kept, fileFacts, repoIndex, run.telemetry, {
        config,
        enabledLenses: services.lenses.filter((lens) => lens.enabled).map((lens) => lens.id),
        reviewContext: packetReviewContextFromDossier(dossier, reviewContext?.hints),
        signal: run.abort.signal
      }),
      plannerResult.plan,
      run.telemetry
    );
    run.telemetry.event({
      stage: 6,
      level: "info",
      message: "pipeline_metrics",
      data: {
        totals: { packets: packets.length },
        packets: {
          generated: packets.length,
          degraded: packets.filter((packet) => packet.contextLoss !== undefined).length,
          sliced: packets.filter((packet) => packet.contextQuality === "sliced").length
        },
        lenses: {
          selected: new Set(packets.flatMap((packet) => packet.lenses)).size,
          byLens: lensCounts(packets)
        }
      }
    });
    throwIfHardAborted(run);
    if (isToolsHost(repoIndex.tools)) {
      repoIndex.tools.bindPackets(packets);
    }
    run.budget.setPlannedStage7Packets(packets.length);
    const packetResults = await runLensPackets(packets, repoIndex.tools, config, run.telemetry, {
      runner: services.runner,
      promptBuilder: services.promptBuilder,
      lensRegistry: services.lensRegistry,
      signal: run.abort.signal,
      checkpoint: (stage) => run.budget.checkpoint(stage),
      onPacketFinished: () => run.budget.recordStage7PacketCompletion(),
      diff
    });
    throwIfHardAborted(run);
    const promoted = await promoteUncertaintiesForVerification(
      { packetResults, packets, budgetBoost: config.review.budgetBoost },
      run.telemetry
    );
    const packetResultsForVerification = promoted.packetResults;
    const candidateFindings = packetResultsForVerification.flatMap((result) => result.findings);
    await run.telemetry.writeArtifact("candidate-findings.json", candidateFindings);
    const verified = await verifyFindings({ packetResults: packetResultsForVerification, packets }, repoIndex.tools, config, run.telemetry, {
      runner: services.runner,
      promptBuilder: services.promptBuilder,
      lensRegistry: services.lensRegistry,
      signal: run.abort.signal,
      checkpoint: (stage) => run.budget.checkpoint(stage),
      reserve: (stage, estimatedTokens, estimatedModelCalls) => run.budget.reserve(stage, estimatedTokens, estimatedModelCalls),
      releaseReservation: (stage, estimatedTokens, estimatedModelCalls) => run.budget.releaseReservation(stage, estimatedTokens, estimatedModelCalls),
      diff
    });
    throwIfHardAborted(run);
    const budgetStop = run.budget.stopSnapshot();
    const budgetStopped = run.budget.hasDispatchBlocks();
    const coverage = aggregateRunCoverage(plannerResult.plan, decisions, packetResults, verified, run.telemetry, {
      allFiles: diff.files,
      packets,
      degradedPlanning: plannerResult.degradedPlanning,
      budgetStopped,
      ...(budgetStopped && budgetStop !== undefined ? { budgetStop } : {})
    });
    const budgetExtension = run.budget.extensionSnapshot();
    if (budgetExtension) coverage.budgetExtension = budgetExtension;
    if (untrackedNotice !== undefined) coverage.reasons.push(untrackedNotice);
    run.telemetry.event({
      stage: 9,
      level: "info",
      message: "pipeline_metrics",
      data: {
        coverage: {
          byLevel: coverage.coverageByLevel,
          hunks: {
            total: coverage.totalHunks,
            reviewed: coverage.reviewedHunks,
            skipped: coverage.skippedHunks,
            failed: coverage.failedHunks,
            degraded: packets.filter((packet) => packet.contextLoss !== undefined).reduce((sum, packet) => sum + packet.hunks.length, 0)
          }
        }
      }
    });
    discloseSkillLoadFailures(coverage, services.skills, services.skillFailures);
    const repositoryPaths = await (await SourceResolver.create(resolved, git)).listFiles();
    const finalReview = await dedupeRankAndComposeReview(verified, plannerResult.plan, resolved, coverage, config, run.telemetry, {
      runner: services.runner,
      promptBuilder: services.promptBuilder,
      packetResults: packetResultsForVerification,
      packets,
      diff,
      repositoryPaths,
      ...(overrides.postGithubComments !== undefined ? { postGithubComments: overrides.postGithubComments } : {})
    });
    if (run.budget.hasDispatchBlocks()) {
      markCoverageBudgetStopped(finalReview.coverage, run.budget.stopSnapshot());
    }
    refreshReviewHealth(finalReview);
    retainedReview = finalReview;
    emitBudgetStop(run, finalReview.coverage.budgetStop);
    finalReview.budgetSummary = run.budget.summary(finalReview.coverage, buildContextPressureSummary(run.telemetry, packets, finalReview));
    throwIfHardAborted(run);
    const attentionRecords = buildAttentionRecords({
      packets,
      plannedHunkIds: new Set(plannerResult.plan.coverage.map((decision) => decision.hunkId)),
      packetResults,
      candidateFindings,
      verdicts: verified.verdicts,
      publishedFindings: [...finalReview.findings, ...finalReview.summaryOnlyFindings]
    });
    await run.telemetry.writeArtifact("attention.json", attentionRecords);
    run.telemetry.event({
      stage: 10,
      level: "info",
      message: "attention_efficiency",
      data: aggregateAttentionEfficiency(attentionRecords) as unknown as Record<string, unknown>
    });
    await run.telemetry.writeArtifact("coverage.json", {
      status: finalReview.coverage,
      records: buildCoverageRecords(diff.files, decisions, plannerResult.plan, packetResults, packets)
    });
    await run.telemetry.writeArtifact("budget-summary.json", finalReview.budgetSummary);
    plannerSkipped = plannerResult.plan.coverage.some((entry) => entry.coverage === "skip" || entry.reason === "planner_skip_overridden");
    finalReview.runStats = buildRunStats(resolved, run, reviewContext, plannerResult.plannerCoverage, services.runner.stageModels);
    postingStarted = true;
    const posting = await maybePublishToGitHub(finalReview, resolved, config, run.telemetry, { diff, ...publishOptions() });
    if (posting !== undefined) {
      run.telemetry.event({
        stage: 11,
        level: posting.status === "failed" ? "error" : "info",
        message: "pipeline_metrics",
        data: {
          totals: { postedComments: posting.inlinePosted },
          posting: {
            attempted: posting.attempted ? 1 : 0,
            postedComments: posting.inlinePosted,
            skippedDuplicates: posting.skippedDuplicates,
            failed: posting.status === "failed" ? 1 : 0
          }
        }
      });
    }
    finalReview.runStats = buildRunStats(resolved, run, reviewContext, plannerResult.plannerCoverage, services.runner.stageModels);
    await renderOutputs(finalReview, overrides, run.telemetry);
    const failed = finalReview.health?.status === "failed";
    const failure = finalReview.health?.diagnostics.find((diagnostic) => diagnostic.kind === "failure");
    await run.finalize({
      status: failed ? "failed" : finalReview.coverage.partial ? "completed_partial" : "completed_full",
      exitCode: failed ? 1 : 0,
      ...(failed ? { errorCode: "review_failed" as const, ...(failure ? { failure } : {}) } : {}),
      ...(finalReview.coverage.budgetStop !== undefined ? { budgetStop: finalReview.coverage.budgetStop } : {})
    });
    return finalReview;
  } catch (cause) {
    const reason: unknown = run.abort.signal.reason;
    const error = isCodegenieError(reason) && reason.code === "provider_unavailable" ? reason : cause;
    const failure = reviewFailureRecord(error);
    const failureStage = run.currentStage;
    const diagnostic = reviewDiagnostic(failureStage, error);
    const usageError = overrides.conciseTargetErrors === true && failureStage === 1 && isTargetUsageFailure(error)
      ? new ReviewTargetUsageError(error)
      : undefined;
    if (usageError === undefined) {
      run.logger.error({
        runId: run.runId,
        stage: failureStage,
        event: "review_pipeline_failed",
        // Carry the code and message inline so run.log states the cause without
        // a reader having to open the failure record beside it.
        message: isCodegenieError(error)
          ? `review pipeline failed: ${error.code}: ${error.message}`
          : "review pipeline failed",
        data: failure
      });
    }
    run.telemetry.event({
      stage: failureStage,
      level: "error",
      message: "review pipeline failed",
      data: failure
    });
    try {
      await run.telemetry.writeArtifact("error.json", { schemaVersion: 1, runId: run.runId, stage: failureStage, ...failure });
      const replayRefusal = overrides.plannerReplay !== undefined && error instanceof TransportAdmissionError && error.reason === "binding_mismatch" && failureStage <= 5;
      if (usageError === undefined && !replayRefusal) {
        const coverage: RunCoverageStatus = { unavailable: true, totalHunks: 0, reviewedHunks: 0, skippedHunks: 0, failedHunks: 0,
          coverageByLevel: { deep: 0, normal: 0, light: 0, skip: 0 }, degradedPlanning: false, budgetStopped: false,
          verificationIncompleteCount: 0, partial: true, reasons: [], diagnostics: [diagnostic] };
        const retained = retainedReview ?? reviewRetainedOnCompositionFailure(error);
        const failureReport: ReviewResult = retained
          ? { ...retained, coverage: { ...retained.coverage, partial: true,
              diagnostics: [...(retained.coverage.diagnostics ?? []), diagnostic] } }
          : { summary: "Review terminated before a trustworthy report could be assembled.", coverage,
              health: deriveReviewHealth(coverage, 0), findings: [], summaryOnlyFindings: [], needsHumanAttention: [], noFindings: true };
        refreshReviewHealth(failureReport);
        failureReport.budgetSummary = run.budget.summary(failureReport.coverage);
        if (failureTarget !== undefined) failureReport.runStats = buildRunStats(failureTarget, run, overrides.reviewContext);
        overrides.onRetainedReview?.(failureReport);
        if (error instanceof GitHubVerdictRefused) failureReport.posting = error.posting;
        if (!postingStarted && failureTarget?.pr !== undefined && overrides.postGithubComments === true) {
          try {
            await maybePublishToGitHub(failureReport, failureTarget, config, run.telemetry, { ...publishOptions(), verdictOnly: true });
          } catch (postingError) {
            run.logger.error({ runId: run.runId, stage: 11, event: "failure_verdict_post_failed",
              message: postingError instanceof Error ? postingError.message : String(postingError) });
          }
        }
        await renderOutputs(failureReport, overrides, run.telemetry);
      }
    } catch (diagnosticError) {
      run.logger.error({ runId: run.runId, stage: 0, event: "failure_artifact_write_failed", message: "Could not write failure artifacts; original error retained", data: { diagnosticError: String(diagnosticError) } });
    }
    const budgetStop = run.budget.stopSnapshot();
    emitBudgetStop(run, budgetStop);
    try {
      await run.telemetry.flush();
      await run.finalize({ status: "failed", ...(isCodegenieError(error) ? { errorCode: error.code } : {}),
        exitCode: errorExitCode(error), failure: diagnostic, ...(budgetStop !== undefined ? { budgetStop } : {}) });
    } catch (diagnosticError) {
      run.logger.error({ runId: run.runId, stage: 0, event: "failure_finalize_failed", message: "Could not finalize diagnostics; original error retained", data: { diagnosticError: String(diagnosticError) } });
    }
    throw usageError ?? error;
  }
}

function isTargetUsageFailure(error: unknown): error is CodegenieError {
  return isCodegenieError(error) && (
    error.code === "invalid_args" || error.code === "git_ref_missing" ||
    error.code === "git_base_branch_unresolved" || error.code === "not_git_worktree"
  );
}

async function startRun(
  config: CodegenieConfig,
  input: ReviewInput | ReviewCommandTarget,
  repoRoot: string,
  overrides: RunReviewOverrides
): Promise<RunContext> {
  const runArtifactDir = overrides.runArtifactDir;
  const telemetryConfig = runArtifactDir
    ? {
        ...config.telemetry,
        enabled: true,
        runDir: path.dirname(path.resolve(runArtifactDir))
      }
    : config.telemetry;
  const run = createRunTelemetry({
    telemetryConfig,
    maxTimeMs: config.review.maxTimeMs,
    ...(overrides.codegenieHome !== undefined ? { codegenieHome: overrides.codegenieHome } : {}),
    ...(runArtifactDir ? { directoryNameFactory: () => path.basename(path.resolve(runArtifactDir)) } : {}),
    runMetadata: {
      argv: process.argv,
      repoRoot,
      review: {
        mode: input.mode,
        target: input,
        concurrency: config.review.concurrency,
        budgetBoost: config.review.budgetBoost,
        llmMaxConcurrentCalls: config.llm.maxConcurrentCalls,
        lenses: config.lenses.restrictTo ?? config.lenses.enabled,
        format: overrides.format ?? "markdown",
        postGithubComments: overrides.postGithubComments === true
      }
    }
  });
  const attached = await run.attachRunDirectory(repoRoot);
  overrides.onRunStart?.(attached);
  let currentStage: ReviewStage | 0 = 0;
  const telemetry = observeTelemetry(run.recorder, event => {
    if (event.message === "stage_started" && event.stage !== 0) currentStage = event.stage;
    overrides.onTelemetryEvent?.(event);
  });
  emitConfigWarnings(overrides.configWarnings ?? [], telemetry.runId, run.logger, telemetry);
  emitConcurrencyTuningEvent(config, telemetry);
  const abort = new AbortController();
  const abortForTimeout = () => abort.abort(new CodegenieError("timeout", "review run exceeded hard timeout"));
  let hardKillTimer = scheduleLongTimeout(abortForTimeout, config.review.maxTimeMs * 2);
  const budget = new BudgetLedger(config, telemetry, overrides.configSources, maxTimeMs => {
    if (!run.extendRunLiveness(maxTimeMs)) return false;
    hardKillTimer.cancel();
    hardKillTimer = scheduleLongTimeout(abortForTimeout, Math.max(1, 2 * maxTimeMs - budget.elapsedMs()));
    return true;
  });
  const cleanupTasks: Array<() => Promise<void>> = [];
  let finalized = false;
  return {
    runId: run.recorder.runId,
    get currentStage() { return currentStage; },
    telemetry,
    logger: run.logger,
    budget,
    abort,
    addCleanupTask: (task) => {
      cleanupTasks.push(task);
    },
    setReviewRefs: run.setReviewRefs,
    finalize: async (outcome) => {
      if (!finalized) {
        finalized = true;
        hardKillTimer.cancel();
        await runCleanupTasks(cleanupTasks, run.recorder);
        if (outcome.status === "failed") {
          telemetry.event({
            stage: (outcome.failure?.stage ?? currentStage) as ReviewStage | 0,
            level: "error",
            message: "review_health_failed",
            data: { status: outcome.status, errorCode: outcome.errorCode, ...outcome.failure }
          });
        }
      }
      await run.finalize(outcome);
    }
  };
}

function observeTelemetry(
  recorder: TelemetryRecorder,
  onTelemetryEvent: RunReviewOverrides["onTelemetryEvent"] | undefined
): TelemetryRecorder {
  if (onTelemetryEvent === undefined) {
    return recorder;
  }
  const observed: TelemetryRecorder = {
    get runId() {
      return recorder.runId;
    },
    get runDir() {
      return recorder.runDir;
    },
    event(event) {
      recorder.event(event);
      try {
        onTelemetryEvent(event);
      } catch {
        // Progress/UI observers must never fail the review pipeline.
      }
    },
    recordModelCall: (record) => recorder.recordModelCall(record),
    recordToolCall: (record) => recorder.recordToolCall(record),
    writeArtifact: (relPath, data) => recorder.writeArtifact(relPath, data),
    writeDebug: (kind, id, record) => recorder.writeDebug(kind, id, record),
    flush: () => recorder.flush()
  };
  if (recorder.snapshotContextPressure !== undefined) {
    observed.snapshotContextPressure = recorder.snapshotContextPressure.bind(recorder);
  }
  if (recorder.snapshotStageTimings !== undefined) {
    observed.snapshotStageTimings = recorder.snapshotStageTimings.bind(recorder);
  }
  if (recorder.snapshotModelsUsed !== undefined) {
    observed.snapshotModelsUsed = recorder.snapshotModelsUsed.bind(recorder);
  }
  if (recorder.recordModelCatalogUse !== undefined) {
    observed.recordModelCatalogUse = recorder.recordModelCatalogUse.bind(recorder);
  }
  return observed;
}

function emitConcurrencyTuningEvent(config: CodegenieConfig, telemetry: TelemetryRecorder): void {
  const reviewConcurrency = config.review.concurrency;
  const providerConcurrency = config.llm.maxConcurrentCalls;
  if (reviewConcurrency <= providerConcurrency) {
    return;
  }
  telemetry.event({
    stage: 0,
    level: "info",
    message: "concurrency_mismatch",
    data: {
      reviewConcurrency,
      llmMaxConcurrentCalls: providerConcurrency,
      effect: "review workers may wait for provider call slots; set both values equal for maximum throughput unless throttling provider calls intentionally"
    }
  });
}

function emitConfigWarnings(
  warnings: ConfigWarning[],
  runId: string,
  logger: ReturnType<typeof createRunTelemetry>["logger"],
  telemetry: TelemetryRecorder
): void {
  for (const warning of warnings) {
    const data = { source: warning.source, key: warning.key };
    logger.warn({
      runId,
      stage: 0,
      event: "config_warning",
      message: warning.message,
      data
    });
    telemetry.event({
      stage: 0,
      level: "warn",
      message: "config_warning",
      data: { ...data, message: warning.message }
    });
  }
}

async function registerPullRequestRefCleanup(
  input: ReviewInput | ReviewCommandTarget,
  repoRoot: string,
  run: RunContext
): Promise<void> {
  const prNumber = pullRequestNumber(input);
  if (prNumber === undefined) {
    return;
  }
  const git = createGitClient(repoRoot);
  if (!(await git.isInsideWorktree())) {
    return;
  }
  const actualRepoRoot = await git.repoRoot();
  const lock = await acquirePullRequestRefLock(actualRepoRoot, prNumber, run.telemetry);
  run.addCleanupTask(lock.release);
  run.addCleanupTask(async () => {
    await cleanupPullRequestRefs(createGitClient(actualRepoRoot), prNumber, run.telemetry, "end");
  });
}

function pullRequestNumber(input: ReviewInput | ReviewCommandTarget): number | undefined {
  return input.mode === "github_pr" ? input.prNumber : undefined;
}

async function acquirePullRequestRefLock(
  repoRoot: string,
  prNumber: number,
  telemetry: TelemetryRecorder
): Promise<{ release: () => Promise<void> }> {
  provisionCodegenieGitignore(repoRoot);
  const lockDir = path.join(repoRoot, ".codegenie", "locks", `pr-${prNumber}.refs.lock`);
  await mkdir(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + 300_000;
  for (;;) {
    try {
      await mkdir(lockDir);
      await writeFile(
        path.join(lockDir, "owner.json"),
        `${JSON.stringify({ runId: telemetry.runId, prNumber, pid: process.pid, acquiredAt: new Date().toISOString() })}\n`
      );
      telemetry.event({
        stage: 1,
        level: "info",
        message: "pr_ref_lock_acquired",
        data: { prNumber, lockDir }
      });
      return {
        release: async () => {
          await rm(lockDir, { recursive: true, force: true });
          telemetry.event({
            stage: 1,
            level: "info",
            message: "pr_ref_lock_released",
            data: { prNumber, lockDir }
          });
        }
      };
    } catch (error) {
      if (!isNodeErrorCode(error, "EEXIST") || Date.now() >= deadline) {
        throw new CodegenieError("git_fetch_failed", `timed out waiting for PR #${prNumber} ref lock`, { cause: error });
      }
      if (await removeStalePullRequestRefLock(lockDir, prNumber, telemetry)) {
        continue;
      }
      await sleep(100);
    }
  }
}

async function removeStalePullRequestRefLock(
  lockDir: string,
  prNumber: number,
  telemetry: TelemetryRecorder
): Promise<boolean> {
  const owner = await readPullRequestRefLockOwner(lockDir);
  if (!(await pullRequestRefLockIsStale(lockDir, owner))) {
    return false;
  }
  const currentOwner = await readPullRequestRefLockOwner(lockDir);
  if (!(await pullRequestRefLockIsStale(lockDir, currentOwner))) {
    return false;
  }
  await rm(lockDir, { recursive: true, force: true });
  telemetry.event({
    stage: 1,
    level: "warn",
    message: "stale_pr_ref_lock_removed",
    data: { prNumber, lockDir, owner }
  });
  return true;
}

async function pullRequestRefLockIsStale(lockDir: string, owner: PullRequestRefLockOwner | undefined): Promise<boolean> {
  if (owner !== undefined) {
    return owner.pid === undefined || !processExists(owner.pid);
  }
  return lockDirectoryIsOlderThan(lockDir, MISSING_LOCK_OWNER_STALE_MS);
}

async function lockDirectoryIsOlderThan(lockDir: string, ms: number): Promise<boolean> {
  try {
    const info = await stat(lockDir);
    return Date.now() - info.mtimeMs >= ms;
  } catch {
    return true;
  }
}

async function readPullRequestRefLockOwner(lockDir: string): Promise<PullRequestRefLockOwner | undefined> {
  try {
    const raw = await readFile(path.join(lockDir, "owner.json"), "utf8");
    const parsed = JSON.parse(raw) as PullRequestRefLockOwner;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeErrorCode(error, "EPERM");
  }
}

async function runCleanupTasks(tasks: Array<() => Promise<void>>, telemetry: TelemetryRecorder): Promise<void> {
  for (const task of [...tasks].reverse()) {
    try {
      await task();
    } catch (error) {
      telemetry.event({
        stage: 0,
        level: "warn",
        message: "run_cleanup_failed",
        data: { error: error instanceof Error ? error.message : String(error) }
      });
    }
  }
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === code;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function reviewFailureRecord(error: unknown): Record<string, unknown> {
  if (isCodegenieError(error)) {
    return {
      errorCode: error.code,
      error: error.message,
      recoverable: error.recoverable,
      ...(error.context !== undefined ? { context: error.context } : {}),
      ...(error.stack !== undefined ? { stack: error.stack } : {})
    };
  }
  if (error instanceof Error) {
    return {
      errorName: error.name,
      error: error.message,
      ...(error.stack !== undefined ? { stack: error.stack } : {})
    };
  }
  return { error: String(error) };
}

async function createPipelineServices(
  config: CodegenieConfig,
  repoRoot: string,
  resolved: ResolvedReviewInput,
  run: RunContext,
  overrides: RunReviewOverrides
): Promise<{
  runner: LlmRunner;
  skills: Awaited<ReturnType<typeof loadSkills>>["skills"];
  skillFailures: Awaited<ReturnType<typeof loadSkills>>["failures"];
  lensRegistry: ReturnType<typeof buildLensRegistry>;
  lenses: ReturnType<ReturnType<typeof buildLensRegistry>["enabledLenses"]>;
  promptBuilder: ReturnType<typeof createPromptBuilder>;
}> {
  const skillsResult = await loadSkills({
    repoRoot,
    extraSkillPaths: config.lenses.extraSkillPaths,
    logger: run.logger,
    telemetry: run.telemetry
  });
  const lensRegistry = buildLensRegistry(skillsResult.skills, config.lenses, run.logger, run.telemetry, skillsResult.failures);
  const promptBuilder = createPromptBuilder(lensRegistry, {
    telemetry: run.telemetry,
    toolSurface: config.review.toolSurface ?? "current",
    traceDependents: config.review.traceDependents ?? DEFAULT_TRACE_DEPENDENTS
  });
  const cache = overrides.runner === undefined
    ? await createReviewCache(config, repoRoot, resolved, lensRegistry.registryHash(), run)
    : undefined;
  const runner = overrides.runner ?? await createRunner(config, run, cache, overrides);
  return {
    runner,
    skills: skillsResult.skills,
    skillFailures: skillsResult.failures,
    lensRegistry,
    lenses: lensRegistry.enabledLenses(),
    promptBuilder
  };
}

async function validateExplicitCliLensesForZeroWork(
  config: CodegenieConfig,
  repoRoot: string,
  run: RunContext
): Promise<void> {
  if (config.lenses.restrictTo === undefined || config.lenses.restrictTo.length === 0) {
    return;
  }
  const skillsResult = await loadSkills({
    repoRoot,
    extraSkillPaths: config.lenses.extraSkillPaths,
    logger: run.logger,
    telemetry: run.telemetry
  });
  buildLensRegistry(skillsResult.skills, config.lenses, run.logger, run.telemetry, skillsResult.failures);
}

async function resolveRunRepoRoot(input: string | undefined): Promise<string> {
  const candidate = path.resolve(input ?? process.cwd());
  const git = createGitClient(candidate);
  try {
    if (await git.isInsideWorktree()) {
      return path.resolve(await git.repoRoot());
    }
  } catch {
    return candidate;
  }
  return candidate;
}

async function createReviewCache(
  config: CodegenieConfig,
  repoRoot: string,
  resolved: ResolvedReviewInput,
  lensState: string,
  run: RunContext
): Promise<ModelCallCache | undefined> {
  if (!config.cache.enabled || shouldUseFakeRunner(config.llm)) {
    return undefined;
  }
  return createModelCallCache({
    dir: config.cache.dir,
    repoRoot,
    runFingerprint: reviewCacheFingerprint(config, resolved, lensState),
    logger: run.logger,
    telemetry: run.telemetry
  });
}

export function reviewCacheFingerprint(
  config: CodegenieConfig,
  resolved: ResolvedReviewInput,
  registryHash: string
): string {
  // The resolved target and registry already identify the inputs selected by
  // the base-branch setting and skill paths. The model-call key also hashes
  // the actual prompts and tools, including changes caused by runtime limits.
  const { extraSkillPaths: _skillPaths, ...lenses } = config.lenses;
  const { concurrency: _workers, maxTimeMs: _maxTime, perPassTimeoutMs: _passTimeout,
    toolSurface, traceDependents = DEFAULT_TRACE_DEPENDENTS, ...review } = config.review;
  const { maxConcurrentCalls: _providerSlots, ...llm } = config.llm;
  return buildModelCallCacheKey({
    version: 2,
    mode: resolved.mode,
    baseSha: resolved.baseRef ?? null,
    headSha: resolved.headRef ?? resolved.headSha ?? null,
    startCommit: resolved.startCommit ?? null,
    endCommit: resolved.endCommit ?? null,
    mergeBase: resolved.mergeBase ?? null,
    pr: resolved.pr ? { number: resolved.pr.number, baseSha: resolved.pr.baseSha, headSha: resolved.pr.headSha } : null,
    diffHash: sha256Hex(resolved.rawDiff),
    reviewConfigHash: buildModelCallCacheKey({
      lenses,
      review: {
        ...review,
        ...(toolSurface === "six" ? { toolSurface } : {}),
        ...(traceDependents === "leads" ? { traceDependents } : {})
      },
      classification: config.classification,
      llm
    }),
    registryHash
  });
}

function createRunner(
  config: CodegenieConfig,
  run: RunContext,
  cache: ModelCallCache | undefined,
  { piAdapter, codegenieHome, fetchForCall }: Pick<RunReviewOverrides, "piAdapter" | "codegenieHome" | "fetchForCall">
): LlmRunner | Promise<LlmRunner> {
  if (shouldUseFakeRunner(config.llm)) {
    return createFakeRunner();
  }
  const toolResultCache = cache?.runFingerprint === undefined
    ? createToolResultCache()
    : createToolResultCache({ runFingerprint: cache.runFingerprint });
  return createPiRunner({
    llmConfig: config.llm,
    telemetry: run.telemetry,
    logger: run.logger,
    ...(cache !== undefined ? { cache } : {}),
    toolResultCache,
    runSignal: run.abort.signal,
    ...(piAdapter !== undefined ? { adapter: piAdapter } : {}),
    ...(fetchForCall !== undefined ? { fetchForCall } : {}),
    ...(codegenieHome !== undefined ? { codegenieHome } : {}),
    hooks: {
      checkpoint: (stage) => run.budget.checkpoint(stage),
      reserve: (stage, estimatedTokens) => run.budget.reserve(stage, estimatedTokens),
      releaseReservation: (stage, estimatedTokens) => run.budget.releaseReservation(stage, estimatedTokens),
      onUsage: (usage) => run.budget.recordUsage(usage),
      onProviderUnavailable: error => {
        if (!run.abort.signal.aborted) run.abort.abort(error);
      }
    }
  });
}

function throwIfHardAborted(run: RunContext): void {
  if (!run.abort.signal.aborted) {
    return;
  }
  const reason = run.abort.signal.reason;
  if (isCodegenieError(reason)) {
    throw reason;
  }
  throw new CodegenieError("timeout", "review run exceeded hard timeout");
}

async function resolveInput(
  input: ReviewInput | ReviewCommandTarget,
  config: CodegenieConfig,
  run: RunContext,
  repoRoot: string,
  overrides: RunReviewOverrides
): Promise<{ resolved: ResolvedReviewInput; git?: InternalGitClient }> {
  if (input.mode === "staged" || input.mode === "uncommitted") {
    if (overrides.postGithubComments === true) {
      throw new CodegenieError("invalid_args", "local review targets do not support GitHub posting");
    }
    const runsRoot = overrides.runArtifactDir !== undefined
      ? path.dirname(path.resolve(overrides.runArtifactDir))
      : path.resolve(repoRoot, config.telemetry.runDir);
    const captured = await captureLocalReview(input, { repoRoot, runsRoot, onCleanup: run.addCleanupTask });
    const { baseRefName, headRefName } = captured.resolved;
    run.setReviewRefs(baseRefName, headRefName);
    return captured;
  }
  const resolved = await resolveReviewCommandTarget(input, config, run.telemetry, {
    repoRoot, ...(overrides.github !== undefined ? { github: overrides.github } : {})
  });
  return { resolved };
}

function localUntrackedNotice(resolved: ResolvedReviewInput): string | undefined {
  const count = resolved.untrackedFiles ?? 0;
  if (count === 0) return undefined;
  if (resolved.untrackedIncluded) return `Included ${count} untracked file${count === 1 ? "" : "s"}.`;
  return `Omitted ${count} untracked file${count === 1 ? "" : "s"}. Use \`--include-untracked\` to include them in an uncommitted review.`;
}

function policyExcludedFiles(files: DiffFile[], decisions: FileFilterDecision[], repoSkipSvgReview: boolean): Array<{ name: string; reason: string }> {
  const byPath = new Map(files.map((file) => [file.path, file]));
  return decisions.flatMap((decision) => {
    if (decision.action !== "skip") return [];
    const file = byPath.get(decision.path);
    if (file === undefined) return [];
    const pattern = decision.provenance.find(({ fact, source }) =>
      fact === "isVendored" || (fact === "isGenerated" && source === "filename"));
    if (pattern !== undefined) {
      if (file.status !== "added" && file.status !== "renamed" && file.status !== "copied") return [];
      const kind = pattern.fact === "isVendored" ? "vendored" : "generated";
      return [{ name: file.path, reason: `skipped ${file.status} ${kind} file` }];
    }
    if (file.hunks.length === 0 || decision.provenance.some(({ fact, source }) =>
      fact === "isLockfile" || fact === "isBinary" ||
      (!repoSkipSvgReview && source === "config" && decision.reason.startsWith("SVG review disabled")))) return [];
    const skipReason = decision.reason === "configured skip rule" ? "repository pathRules skip" :
      decision.reason === "generated file" ? "generated content marker" : decision.reason;
    return [{ name: file.path, reason: skipReason }];
  });
}

async function maybeZeroWork(
  allFiles: DiffFile[],
  kept: DiffFile[],
  decisions: FileFilterDecision[],
  resolved: ResolvedReviewInput,
  config: CodegenieConfig,
  run: RunContext,
  overrides: RunReviewOverrides,
  publishOptions: Parameters<typeof maybePublishToGitHub>[4]
): Promise<ReviewResult | undefined> {
  if (!isZeroWork(allFiles, kept)) {
    return undefined;
  }
  const totalHunks = allFiles.reduce((sum, file) => sum + file.hunks.length, 0);
  const reasons = zeroWorkReasons(allFiles, decisions);
  const untrackedNotice = localUntrackedNotice(resolved);
  if (untrackedNotice !== undefined) reasons.push(untrackedNotice);
  const coverage: RunCoverageStatus = {
    totalHunks,
    reviewedHunks: 0,
    skippedHunks: totalHunks,
    excludedHunks: totalHunks,
    failedHunks: 0,
    coverageByLevel: { deep: 0, normal: 0, light: 0, skip: totalHunks },
    degradedPlanning: false,
    budgetStopped: false,
    verificationIncompleteCount: 0,
    // Deliberate exclusions are not incomplete work; the publisher separately refuses to approve when no hunk was reviewed.
    partial: false,
    reasons
  };
  const result: ReviewResult = {
    summary: "Nothing to review.",
    coverage,
    budgetSummary: run.budget.summary(coverage),
    findings: [],
    summaryOnlyFindings: [],
    needsHumanAttention: [],
    noFindings: true,
    ...(overrides.postGithubComments === true && resolved.mode === "github_pr" && (config.github.summaryWhenNoFindings || config.github.reviewMode !== "comment")
      ? { postingPlan: { inline: [], reviewBody: "Nothing to review." } }
      : {})
  };
  await run.telemetry.writeArtifact("coverage.json", {
    status: coverage,
    records: buildCoverageRecords(allFiles, decisions, { diffUnderstanding: { declaredIntent: "zero-work", inferredBehavior: "zero-work" }, coverage: [] }, [], [])
  });
  await run.telemetry.writeArtifact("candidate-findings.json", []);
  await run.telemetry.writeArtifact("verification.json", []);
  await run.telemetry.writeArtifact("final-selection.json", { records: [], groups: [] });
  await run.telemetry.writeArtifact("final-findings.json", []);
  await run.telemetry.writeArtifact("budget-summary.json", result.budgetSummary);
  result.runStats = buildRunStats(resolved, run, overrides.reviewContext);
  await maybePublishToGitHub(result, resolved, config, run.telemetry, publishOptions);
  await renderOutputs(result, overrides, run.telemetry);
  run.telemetry.event({ stage: 2, level: "info", message: "zero_work_short_circuit", data: { totalHunks, reasons } });
  return result;
}

function isZeroWork(allFiles: DiffFile[], kept: DiffFile[]): boolean {
  return allFiles.length === 0 || kept.length === 0;
}

export function aggregateRunCoverage(
  plan: ReviewPlan,
  decisions: FileFilterDecision[],
  packetResults: PacketReviewResult[],
  verified: { incompleteCount: number; verificationSkipped?: boolean; verdicts?: import("../types.js").VerificationVerdict[] },
  _telemetry: TelemetryRecorder,
  opts: CoverageOptions = {}
): RunCoverageStatus {
  const packets = opts.packets ?? [];
  const packetById = new Map(packets.map((packet) => [packet.id, packet]));
  const totalHunks = opts.allFiles?.reduce((sum, file) => sum + file.hunks.length, 0) ?? plan.coverage.length;
  const coverageByLevel: Record<CoverageLevel, number> = { deep: 0, normal: 0, light: 0, skip: 0 };
  const excludedHunks = filterSkippedHunkCount(opts.allFiles ?? [], decisions);
  coverageByLevel.skip = excludedHunks;

  let reviewedHunks = 0;
  let skippedHunks = excludedHunks;
  let failedHunks = 0;
  const reasons: string[] = [];
  const unreviewedHunksByPath = unreviewedCoverageGaps(decisions, packetResults, packets, opts.allFiles ?? []);
  for (const result of packetResults) {
    const packet = packetById.get(result.packetId);
    const packetHunks = packet?.hunks.length ?? 0;
    if (packet) {
      coverageByLevel[packet.coverage] += packetHunks;
      for (const reason of plannerFallbackCoverageReasons(packet)) {
        reasons.push(reason);
      }
    }
    if (result.status === "completed") {
      reviewedHunks += packetHunks;
    } else if (result.status === "skipped") {
      skippedHunks += packetHunks;
    } else if (result.status === "failed" || result.status === "incomplete") {
      failedHunks += packetHunks;
    }
  }
  // Planned hunks that never became packets still count toward their planned
  // coverage level (plan 89 A3) — otherwise coverageByLevel under-counts and
  // no longer sums to totalHunks on runs with packet-less hunks.
  const packetHunkIds = new Set(packets.flatMap((packet) => packet.hunks.map((hunk) => hunk.hunkId)));
  for (const decision of plan.coverage) {
    if (!packetHunkIds.has(decision.hunkId)) {
      coverageByLevel[decision.coverage === "skip" ? "normal" : decision.coverage] += 1;
    }
  }
  const unaccountedHunks = Math.max(0, totalHunks - reviewedHunks - failedHunks - skippedHunks);
  failedHunks += unaccountedHunks;
  if (failedHunks > 0) {
    reasons.push(`${failedHunks} hunk(s) could not be reviewed`);
  }
  if (verified.incompleteCount > 0) {
    reasons.push(`${verified.incompleteCount} candidate verification(s) were incomplete`);
  }
  if (verified.verificationSkipped === true) {
    reasons.push("verification disabled by config; candidates were not independently verified");
  }
  if (opts.degradedPlanning) {
    reasons.push(PLANNER_DEGRADED_REASON);
  }
  if (opts.budgetStopped) {
    reasons.push("budget exhausted before all review work completed");
  }
  // Deduplicate filter exclusions before the disclosure limit.
  const skipped = [...new Set(decisions.filter((decision) => decision.action === "skip")
    .map((decision) => `${decision.path}: ${decision.reason}`))];
  for (const reason of skipped.slice(0, 10)) {
    reasons.push(reason);
  }

  return {
    totalHunks,
    diagnostics: [...packetResults.flatMap(result => result.diagnostics ?? (result.status === "failed" ? [reviewDiagnostic(7, undefined, result.packetId)] : [])),
      ...(verified.verdicts ?? []).flatMap(verdict => verdict.diagnostic ? [verdict.diagnostic] : [])],
    reviewedHunks,
    skippedHunks,
    excludedHunks,
    failedHunks,
    coverageByLevel,
    degradedPlanning: opts.degradedPlanning === true,
    budgetStopped: opts.budgetStopped === true,
    ...(opts.budgetStop !== undefined ? { budgetStop: opts.budgetStop } : {}),
    ...(unreviewedHunksByPath.length > 0 ? { unreviewedHunksByPath } : {}),
    verificationIncompleteCount: verified.incompleteCount,
    verificationSkipped: verified.verificationSkipped === true,
    partial: skippedHunks > excludedHunks || failedHunks > 0 || verified.incompleteCount > 0 || opts.budgetStopped === true,
    reasons: uniqueDisclosableCoverageReasons(reasons)
  };
}

function unreviewedCoverageGaps(
  decisions: FileFilterDecision[],
  packetResults: PacketReviewResult[],
  packets: ReviewPacket[],
  allFiles: DiffFile[]
): Array<{ path: string; hunks: number; reason: string }> {
  const gaps = new Map<string, { path: string; hunks: number; reasons: Set<string> }>();
  const packetByHunk = new Map<string, ReviewPacket>();
  for (const packet of packets) {
    for (const hunk of packet.hunks) {
      packetByHunk.set(hunk.hunkId, packet);
    }
  }
  const resultByPacket = new Map(packetResults.map((result) => [result.packetId, result]));
  const filterSkippedPaths = new Set(decisions.filter((decision) => decision.action === "skip").map((decision) => decision.path));

  for (const file of allFiles) {
    if (filterSkippedPaths.has(file.path)) {
      continue;
    }
    for (const hunk of file.hunks) {
      const packet = packetByHunk.get(hunk.id);
      if (!packet) {
        addCoverageGap(gaps, file.path, "no review packet was built");
        continue;
      }
      const result = resultByPacket.get(packet.id);
      if (result?.status === "completed") {
        continue;
      }
      addCoverageGap(gaps, file.path, packetResultFailureReason(result));
    }
  }

  return [...gaps.values()]
    .map((gap) => ({
      path: gap.path,
      hunks: gap.hunks,
      reason: summarizeCoverageGapReasons([...gap.reasons].sort())
    }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason));
}

function addCoverageGap(
  gaps: Map<string, { path: string; hunks: number; reasons: Set<string> }>,
  path: string,
  reason: string
): void {
  const current = gaps.get(path);
  if (current) {
    current.hunks += 1;
    current.reasons.add(reason);
    return;
  }
  gaps.set(path, { path, hunks: 1, reasons: new Set([reason]) });
}

function summarizeCoverageGapReasons(reasons: string[]): string {
  if (reasons.length === 0) {
    return "not reviewed";
  }
  if (reasons.length === 1) {
    return reasons[0] ?? "not reviewed";
  }
  return `multiple reasons: ${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? "; ..." : ""}`;
}

function plannerFallbackCoverageReasons(packet: ReviewPacket): string[] {
  return [...new Set(
    packet.hunks.flatMap((hunk) =>
      hunk.plannerFallbackReason !== undefined && isDisclosableCoverageReason(hunk.plannerFallbackReason)
        ? [`${packet.path}: ${hunk.plannerFallbackReason}`]
        : []
    )
  )];
}

function markCoverageBudgetStopped(coverage: RunCoverageStatus, budgetStop: BudgetStop | undefined): void {
  coverage.budgetStopped = true;
  coverage.partial = true;
  if (budgetStop !== undefined) {
    coverage.budgetStop = budgetStop;
  }
  if (!coverage.reasons.includes("budget exhausted before all review work completed")) {
    coverage.reasons.push("budget exhausted before all review work completed");
  }
}

function emitBudgetStop(run: RunContext, budgetStop: BudgetStop | undefined): void {
  if (budgetStop === undefined) {
    return;
  }
  run.telemetry.event({
    stage: budgetStop.stage,
    level: "warn",
    message: "budget_stopped",
    data: budgetStop
  });
}

function discloseSkillLoadFailures(
  coverage: RunCoverageStatus,
  skills: Awaited<ReturnType<typeof loadSkills>>["skills"],
  failures: Awaited<ReturnType<typeof loadSkills>>["failures"]
): void {
  for (const failure of failures.slice(0, 10)) {
    coverage.reasons.push(`skill guidance skipped: ${failure.filePath}: ${failure.reason}`);
  }
  if (failures.length > 10) {
    coverage.reasons.push(`skill guidance skipped: ${failures.length - 10} additional skill load failure(s) omitted`);
  }
  for (const lensId of droppedLensesFromFailures(skills, failures)) {
    coverage.reasons.push(`lens ${lensId} disabled: all skills declaring it failed to load`);
  }
}

function diffHunkCount(files: DiffFile[]): number {
  return files.reduce((sum, file) => sum + file.hunks.length, 0);
}

function lensCounts(packets: ReviewPacket[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const lens of packets.flatMap((packet) => packet.lenses)) {
    counts[lens] = (counts[lens] ?? 0) + 1;
  }
  return counts;
}

type CoverageRecord = {
  hunkId: string;
  path: string;
  coverage: CoverageLevel;
  source: "planner" | "deterministic_default" | "config";
  status: "reviewed" | "skipped" | "review_failed" | "degraded";
  reason?: string;
};

function buildCoverageRecords(
  files: DiffFile[],
  decisions: FileFilterDecision[],
  plan: ReviewPlan,
  packetResults: PacketReviewResult[],
  packets: ReviewPacket[]
): CoverageRecord[] {
  const decisionByPath = new Map(decisions.map((decision) => [decision.path, decision]));
  const planByHunk = new Map(plan.coverage.map((decision) => [decision.hunkId, decision]));
  const packetByHunk = new Map<string, ReviewPacket>();
  const packetHunkByHunk = new Map<string, ReviewPacket["hunks"][number]>();
  for (const packet of packets) {
    for (const hunk of packet.hunks) {
      packetByHunk.set(hunk.hunkId, packet);
      packetHunkByHunk.set(hunk.hunkId, hunk);
    }
  }
  const resultByPacket = new Map(packetResults.map((result) => [result.packetId, result]));
  const records: CoverageRecord[] = [];

  for (const file of files) {
    const filterDecision = decisionByPath.get(file.path);
    for (const hunk of file.hunks) {
      if (filterDecision?.action === "skip") {
        records.push({ hunkId: hunk.id, path: file.path, coverage: "skip", source: "config", status: "skipped", reason: filterDecision.reason });
        continue;
      }
      const planDecision = planByHunk.get(hunk.id);
      const coverageSource = coverageSourceFor(planDecision);
      const packet = packetByHunk.get(hunk.id);
      const result = packet ? resultByPacket.get(packet.id) : undefined;
      if (!packet) {
        const coverage = !planDecision || planDecision.coverage === "skip" ? "normal" : planDecision.coverage;
        records.push({ hunkId: hunk.id, path: file.path, coverage, source: coverageSource, status: "degraded", reason: "no review packet was built" });
        continue;
      }
      if (result?.status === "completed") {
        const reason = reviewedCoverageReason(packet, packetHunkByHunk.get(hunk.id));
        records.push({
          hunkId: hunk.id,
          path: file.path,
          coverage: packet.coverage,
          source: coverageSource,
          status: "reviewed",
          ...(reason !== undefined ? { reason } : {})
        });
      } else {
        records.push({
          hunkId: hunk.id,
          path: file.path,
          coverage: packet.coverage,
          source: coverageSource,
          status: result?.status === "skipped" ? "skipped" : "review_failed",
          reason: packetResultFailureReason(result)
        });
      }
    }
  }

  return records;
}

function coverageSourceFor(planDecision: ReviewPlan["coverage"][number] | undefined): CoverageRecord["source"] {
  // Deterministic upgrades (default plans and planner-recovery safety
  // coverage) must not be attributed to the planner model (plan 89 A3) —
  // eval coverage-source analysis keys off this field.
  if (
    planDecision === undefined ||
    planDecision.reason.startsWith("degraded planning:") ||
    planDecision.reason.startsWith("planner recovery safety coverage")
  ) {
    return "deterministic_default";
  }
  return "planner";
}

function reviewedCoverageReason(packet: ReviewPacket, hunk: ReviewPacket["hunks"][number] | undefined): string | undefined {
  const reasons = [packet.contextLoss?.join("; "), hunk?.plannerFallbackReason].filter(
    (reason): reason is string => reason !== undefined && isDisclosableCoverageReason(reason)
  );
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

function packetResultFailureReason(result: PacketReviewResult | undefined): string {
  if (!result) {
    return "not reviewed";
  }
  if (result.status === "skipped") {
    return BUDGET_SKIPPED_REASON;
  }
  return result.status;
}

async function renderOutputs(
  result: ReviewResult,
  overrides: RunReviewOverrides,
  telemetry: TelemetryRecorder
): Promise<void> {
  const markdown = scrubGitHubSecrets(renderMarkdownReview(result));
  await telemetry.writeArtifact("final-review.md", markdown);
  await telemetry.writeArtifact("final-review.json", scrubGitHubSecrets(result));
  const rendered = overrides.postGithubComments
    ? renderPostingSummaryForStdout(result, overrides.format ?? "markdown", { postRequested: true })
    : renderReviewForStdout(result, overrides.format ?? "markdown");
  overrides.writeOutput?.(scrubGitHubSecrets(rendered));
}

function buildContextPressureSummary(
  telemetry: TelemetryRecorder,
  packets: ReviewPacket[],
  result: ReviewResult
): ContextPressureSummary | undefined {
  const toolPressure = telemetry.snapshotContextPressure?.();
  const summary: ContextPressureSummary = {
    toolBudgetRejections: toolPressure?.toolBudgetRejections ?? 0,
    toolBudgetRejectionsByStage: toolPressure?.toolBudgetRejectionsByStage ?? {},
    ...(toolPressure?.toolBudgetExtensions !== undefined && hasToolBudgetExtensionPressure(toolPressure.toolBudgetExtensions)
      ? { toolBudgetExtensions: toolPressure.toolBudgetExtensions }
      : {}),
    degradedToolResults: toolPressure?.degradedToolResults ?? 0,
    degradedToolResultsByStage: toolPressure?.degradedToolResultsByStage ?? {},
    degradedHunks: packets
      .filter((packet) => packet.contextLoss !== undefined)
      .reduce((sum, packet) => sum + packet.hunks.length, 0),
    rejectionReasons: toolPressure?.rejectionReasons ?? [],
    unresolvedNotes: {
      emitted: result.needsHumanAttention.length,
      omitted: result.needsHumanAttentionOmittedCount ?? 0
    }
  };
  return hasContextPressure(summary) ? summary : undefined;
}

function hasContextPressure(summary: ContextPressureSummary): boolean {
  return summary.toolBudgetRejections > 0 ||
    (summary.toolBudgetExtensions !== undefined && hasToolBudgetExtensionPressure(summary.toolBudgetExtensions)) ||
    summary.degradedToolResults > 0 ||
    summary.degradedHunks > 0 ||
    summary.unresolvedNotes.omitted > 0;
}

function hasToolBudgetExtensionPressure(extension: NonNullable<ContextPressureSummary["toolBudgetExtensions"]>): boolean {
  return extension.granted > 0 || extension.denied > 0 || extension.resultChars > 0;
}

function summarizeResolvedInput(resolved: ResolvedReviewInput): Omit<ResolvedReviewInput, "rawDiff"> & { rawDiffChars: number } {
  return {
    mode: resolved.mode,
    repoRoot: resolved.repoRoot,
    ...(resolved.baseRef !== undefined ? { baseRef: resolved.baseRef } : {}),
    ...(resolved.baseRefName !== undefined ? { baseRefName: resolved.baseRefName } : {}),
    ...(resolved.headRef !== undefined ? { headRef: resolved.headRef } : {}),
    ...(resolved.headRefName !== undefined ? { headRefName: resolved.headRefName } : {}),
    ...(resolved.startCommit !== undefined ? { startCommit: resolved.startCommit } : {}),
    ...(resolved.endCommit !== undefined ? { endCommit: resolved.endCommit } : {}),
    ...(resolved.mergeBase !== undefined ? { mergeBase: resolved.mergeBase } : {}),
    ...(resolved.headSha !== undefined ? { headSha: resolved.headSha } : {}),
    ...(resolved.untrackedFiles !== undefined ? { untrackedFiles: resolved.untrackedFiles } : {}),
    ...(resolved.pr !== undefined ? { pr: resolved.pr } : {}),
    commits: resolved.commits,
    rawDiffChars: resolved.rawDiff.length
  };
}

function buildRunStats(
  resolved: ResolvedReviewInput,
  run: RunContext,
  reviewContext?: ReviewContext,
  plannerCoverage?: ReviewRunStats["plannerCoverage"],
  stageModels?: ReviewRunStats["stageModels"]
): ReviewRunStats {
  const used = run.telemetry.snapshotModelsUsed?.() ?? [];
  const ordered = [...used].sort((a, b) => a.stage - b.stage || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
  const reviewModel = ordered.find((entry) => entry.stage === 7) ?? ordered[0];
  const model = reviewModel !== undefined ? { provider: reviewModel.provider, id: reviewModel.id,
    ...(reviewModel.reasoningApplicable !== false && reviewModel.reasoningConfigured !== undefined && isReasoningLevel(reviewModel.reasoningConfigured)
      ? { reasoning: reviewModel.reasoningConfigured } : {}) } : undefined;
  const usedModels = [...new Map(used.map(({ provider, id }) => [`${provider}/${id}`, { provider, id }])).values()];
  const stageTimings = (run.telemetry.snapshotStageTimings?.() ?? [])
    .map((timing) => ({ ...timing, label: (STAGE_LABELS as Record<number, string | undefined>)[timing.stage] ?? `stage ${timing.stage}` }));
  return {
    ...(model !== undefined ? { model } : {}),
    ...(usedModels.length > 0 ? { usedModels } : {}),
    ...(stageModels !== undefined ? { stageModels } : {}),
    elapsedMs: run.budget.elapsedMs(),
    codegenie: codegenieVersionInfo(),
    ...(stageTimings.length > 0 ? { stageTimings } : {}),
    ...(plannerCoverage !== undefined ? { plannerCoverage } : {}),
    ...(reviewContext !== undefined ? { reviewContext: reviewContextCounts(reviewContext) } : {}),
    git: {
      repo: resolved.pr ? `${resolved.pr.owner}/${resolved.pr.repo}` : path.basename(resolved.repoRoot),
      base: resolved.baseRefName ?? shortRef(resolved.baseRef ?? resolved.mergeBase ?? "unknown"),
      head: resolved.headRefName ?? shortRef(resolved.headRef ?? resolved.headSha ?? "unknown"),
      ...(resolved.headSha !== undefined ? { headSha: resolved.headSha } : {})
    }
  };
}

function reviewContextCounts(context: ReviewContext): NonNullable<ReviewRunStats["reviewContext"]> {
  return {
    ...(context.description !== undefined ? { descriptionChars: context.description.length } : {}),
    ...(context.hints !== undefined ? { hintsChars: context.hints.length } : {})
  };
}

function shortRef(ref: string): string {
  return /^[a-f0-9]{40}$/i.test(ref) ? ref.slice(0, 12) : ref;
}

function filterSkippedHunkCount(allFiles: DiffFile[], decisions: FileFilterDecision[]): number {
  const skipped = new Set(decisions.filter((decision) => decision.action === "skip").map((decision) => decision.path));
  return allFiles.filter((file) => skipped.has(file.path)).reduce((sum, file) => sum + file.hunks.length, 0);
}

function zeroWorkReasons(allFiles: DiffFile[], decisions: FileFilterDecision[]): string[] {
  if (allFiles.length === 0) {
    return ["diff contains no changed files"];
  }
  return decisions.filter((decision) => decision.action === "skip").map((decision) => `${decision.path}: ${decision.reason}`);
}

function isToolsHost(tools: unknown): tools is RepositoryToolsHost {
  return typeof (tools as RepositoryToolsHost).bindPackets === "function";
}

export class BudgetLedger {
  private startedAt = Date.now();
  private modelCalls = 0;
  private totalTokens = 0;
  private costUSD = 0;
  private unknownCostCalls = 0;
  private hasEstimatedCost = false;
  private displayCostUSD = 0;
  private displayUnknownCalls = 0;
  private hasDisplayEstimate = false;
  private inFlightModelCalls = 0;
  private inFlightTokens = 0;
  private effectiveMaxModelCalls: number | undefined;
  private effectiveMaxBudgetTokens: number | undefined;
  private effectiveMaxTimeMs: number;
  private plannedStage7Packets = 0;
  private completedStage7Packets = 0;
  private consideredStage7Extension = false;
  private extension: BudgetExtension | undefined;
  private readonly usageByStage = new Map<ReviewStage, BudgetUsageByStage>();
  private readonly overrunRecords: BudgetLimitEvent[] = [];
  private readonly dispatchBlockRecords: BudgetLimitEvent[] = [];
  private readonly overrunKeys = new Set<string>();
  private stop: BudgetStop | undefined;
  stopped = false;

  constructor(
    private readonly config: CodegenieConfig,
    private readonly telemetry?: TelemetryRecorder,
    private readonly configSources?: Record<string, ConfigSource>,
    private readonly extendTime?: (maxTimeMs: number) => boolean
  ) {
    this.effectiveMaxModelCalls = scaleOptionalBudgetValue(config.review.maxModelCalls, config.review.budgetBoost);
    this.effectiveMaxBudgetTokens = scaleOptionalBudgetValue(config.review.maxBudgetTokens, config.review.budgetBoost);
    this.effectiveMaxTimeMs = config.review.maxTimeMs;
  }

  setPlannedStage7Packets(count: number): void {
    this.plannedStage7Packets = count;
  }

  recordStage7PacketCompletion(): void {
    this.completedStage7Packets += 1;
  }

  extensionSnapshot(): BudgetExtension | undefined {
    return this.extension;
  }

  checkpoint(stage: number): "ok" | "exhausted" {
    const elapsed = Date.now() - this.startedAt;
    if (elapsed >= this.effectiveMaxTimeMs * 2) {
      this.markDispatchBlocked("hard_timeout", stage, elapsed);
      throw new CodegenieError("timeout", "review run exceeded hard timeout");
    }

    const reason = this.exhaustionReason(stage, elapsed);
    if (reason !== undefined) {
      this.markDispatchBlocked(reason, stage, elapsed);
      return "exhausted";
    }
    return "ok";
  }

  recordUsage(usage: LlmCallUsage): void {
    const previousModelCalls = this.modelCalls;
    const previousTotalTokens = this.totalTokens;
    this.modelCalls += usage.providerCalls;
    this.totalTokens += usage.totalTokens ?? 0;
    if (usage.costUSD === undefined) {
      this.unknownCostCalls += usage.providerCalls;
    } else {
      this.costUSD += usage.costUSD;
      if (usage.costSource !== "billed") this.hasEstimatedCost = true;
    }
    const displayCost = usage.costUSD ?? usage.estimatedCostUSD;
    if (displayCost === undefined || !Number.isFinite(displayCost) || displayCost < 0) this.displayUnknownCalls += usage.providerCalls;
    else { this.displayCostUSD += displayCost; if (usage.costUSD === undefined) this.hasDisplayEstimate = true; }
    this.recordStageUsage(usage);
    this.recordPostCallOverruns(usage, previousModelCalls, previousTotalTokens);
  }

  reserve(stage: number, estimatedTokens = 0, estimatedModelCalls = 1): "ok" | "exhausted" {
    const elapsed = Date.now() - this.startedAt;
    const reservedCalls = Math.max(0, Math.ceil(estimatedModelCalls));
    if (elapsed >= this.effectiveMaxTimeMs * 2) {
      this.markDispatchBlocked("hard_timeout", stage, elapsed, estimatedTokens, reservedCalls);
      throw new CodegenieError("timeout", "review run exceeded hard timeout");
    }

    const reservedTokens = Math.max(0, estimatedTokens);
    const reason = this.exhaustionReason(stage, elapsed, reservedTokens, reservedCalls);
    if (reason !== undefined) {
      this.markDispatchBlocked(reason, stage, elapsed, reservedTokens, reservedCalls);
      return "exhausted";
    }
    this.inFlightModelCalls += reservedCalls;
    this.inFlightTokens += reservedTokens;
    return "ok";
  }

  releaseReservation(_stage: number, estimatedTokens = 0, estimatedModelCalls = 1): void {
    this.inFlightModelCalls = Math.max(0, this.inFlightModelCalls - Math.max(0, Math.ceil(estimatedModelCalls)));
    this.inFlightTokens = Math.max(0, this.inFlightTokens - Math.max(0, estimatedTokens));
  }

  stopSnapshot(): BudgetStop | undefined {
    return this.stop;
  }

  elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  hasDispatchBlocks(): boolean {
    return this.dispatchBlockRecords.length > 0;
  }

  summary(coverage?: RunCoverageStatus, contextPressure?: ContextPressureSummary): BudgetSummary {
    return {
      completeness: coverage?.partial === true ? "partial" : "complete",
      partialReasons: coverage?.partial === true ? [
        ...(coverage.diagnostics ?? []).map(diagnostic => `Stage ${diagnostic.stage}: ${diagnostic.reason}`),
        ...(coverage.failedHunks ? [`${coverage.failedHunks} hunks failed review`] : []),
        ...(coverage.verificationIncompleteCount ? [`${coverage.verificationIncompleteCount} verifications incomplete`] : []),
        ...(coverage.budgetStopped ? ["Review budget exhausted"] : [])
      ] : [],
      multiplier: this.config.review.budgetBoost,
      ...(this.extension ? { extension: this.extension } : {}),
      configured: {
        timeoutMs: this.config.review.maxTimeMs,
        ...(this.config.review.maxModelCalls !== undefined ? { maxModelCalls: this.config.review.maxModelCalls } : {}),
        ...(this.config.review.maxBudgetTokens !== undefined ? { maxBudgetTokens: this.config.review.maxBudgetTokens } : {})
      },
      effective: {
        timeoutMs: this.effectiveMaxTimeMs,
        ...(this.effectiveMaxModelCalls !== undefined ? { maxModelCalls: this.effectiveMaxModelCalls } : {}),
        ...(this.effectiveMaxBudgetTokens !== undefined ? { maxBudgetTokens: this.effectiveMaxBudgetTokens } : {})
      },
      usage: {
        modelCalls: this.modelCalls,
        totalTokens: this.totalTokens,
        ...(this.unknownCostCalls > 0 ? { unknownCostCalls: this.unknownCostCalls }
          : this.modelCalls > 0 ? { costUSD: this.costUSD, costSource: this.hasEstimatedCost ? "estimate" as const : "billed" as const } : {}),
        ...(this.hasDisplayEstimate && this.displayUnknownCalls === 0 ? { displayCostUSD: this.displayCostUSD } : {}),
        byStage: [...this.usageByStage.values()].sort((a, b) => a.stage - b.stage)
      },
      overruns: [...this.overrunRecords],
      dispatchBlocks: [...this.dispatchBlockRecords],
      ...(contextPressure !== undefined ? { contextPressure } : {})
    };
  }

  private exhaustionReason(
    stage: number,
    elapsed: number,
    additionalReservedTokens = 0,
    additionalReservedCalls = 0
  ): BudgetStopReason | undefined {
    const reserveStage = stage >= 9;
    const reason = this.dispatchLimit(elapsed, reserveStage, additionalReservedTokens, additionalReservedCalls);
    if (stage === 7 && (reason === "max_budget_tokens" || reason === "runtime_reserved_tail")
      && this.extendForPlan(reason, elapsed, additionalReservedTokens, additionalReservedCalls)) {
      return undefined;
    }
    return reason;
  }

  private dispatchLimit(
    elapsed: number,
    reserveStage: boolean,
    additionalReservedTokens: number,
    additionalReservedCalls: number,
    limits = {
      maxTimeMs: this.effectiveMaxTimeMs,
      maxBudgetTokens: this.effectiveMaxBudgetTokens,
      maxModelCalls: this.effectiveMaxModelCalls
    }
  ): BudgetStopReason | undefined {
    if (this.runtimeExhausted(limits.maxTimeMs, elapsed, reserveStage)) {
      return "runtime_reserved_tail";
    }
    if (this.tokensExhausted(limits.maxBudgetTokens, reserveStage, additionalReservedTokens)) {
      return "max_budget_tokens";
    }
    if (this.modelCallsExhausted(limits.maxModelCalls, reserveStage, additionalReservedCalls)) {
      return "max_model_calls";
    }
    return undefined;
  }

  private extendForPlan(reason: BudgetExtension["reason"], elapsed: number, additionalReservedTokens: number, additionalReservedCalls: number): boolean {
    if (this.consideredStage7Extension) return false;
    this.consideredStage7Extension = true;
    const plannedPackets = this.plannedStage7Packets;
    const completedPackets = this.completedStage7Packets;
    // Extend only when at least one packet has finished and some planned work
    // is still unfinished. In-flight packets do not enter the denominator.
    if (completedPackets === 0 || completedPackets >= plannedPackets) return false;
    const tokenDefault = this.configSources?.["review.maxBudgetTokens"] === "defaults";
    const timeDefault = this.configSources?.["review.maxTime"] === "defaults";
    if (reason === "max_budget_tokens" ? !tokenDefault : !timeDefault) return false;

    const factor = plannedPackets / completedPackets;
    const limits = {
      maxTimeMs: timeDefault ? scaleBudgetValue(this.effectiveMaxTimeMs, factor) : this.effectiveMaxTimeMs,
      maxBudgetTokens: tokenDefault ? scaleOptionalBudgetValue(this.effectiveMaxBudgetTokens, factor) : this.effectiveMaxBudgetTokens,
      maxModelCalls: this.configSources?.["review.maxModelCalls"] === "defaults"
        ? scaleOptionalBudgetValue(this.effectiveMaxModelCalls, factor) : this.effectiveMaxModelCalls
    };
    if (this.dispatchLimit(elapsed, false, additionalReservedTokens, additionalReservedCalls, limits) !== undefined) return false;
    if (timeDefault && this.extendTime?.(limits.maxTimeMs) === false) {
      if (reason === "runtime_reserved_tail") return false;
      limits.maxTimeMs = this.effectiveMaxTimeMs;
    }
    this.effectiveMaxTimeMs = limits.maxTimeMs;
    this.effectiveMaxBudgetTokens = limits.maxBudgetTokens;
    this.effectiveMaxModelCalls = limits.maxModelCalls;
    this.extension = {
      reason, factor, plannedPackets, completedPackets,
      maxTimeMs: limits.maxTimeMs,
      ...(limits.maxBudgetTokens !== undefined ? { maxBudgetTokens: limits.maxBudgetTokens } : {}),
      ...(limits.maxModelCalls !== undefined ? { maxModelCalls: limits.maxModelCalls } : {})
    };
    // An overrun remains in the history. A later dispatch stop uses the extended limits.
    if (!this.hasDispatchBlocks()) this.stop = undefined;
    this.telemetry?.event({ stage: 7, level: "info", message: "budget_extended_for_plan", data: this.extension });
    return true;
  }

  private markDispatchBlocked(
    reason: BudgetStopReason,
    stage: number,
    elapsed: number,
    additionalReservedTokens = 0,
    additionalReservedCalls = 0
  ): void {
    this.stopped = true;
    const event = this.limitEvent(reason, stage, elapsed, additionalReservedTokens, additionalReservedCalls, false);
    this.dispatchBlockRecords.push(event);
    this.telemetry?.event({
      stage: event.stage,
      level: "warn",
      message: "budget_dispatch_blocked",
      data: event
    });
    if (this.stop !== undefined) {
      return;
    }
    this.stop = this.stopFor(reason, stage, elapsed, additionalReservedTokens, additionalReservedCalls);
  }

  private markPostCallOverrun(event: BudgetLimitEvent): void {
    this.stopped = true;
    const key = `${event.reason}:${event.stage}`;
    if (this.overrunKeys.has(key)) {
      return;
    }
    this.overrunKeys.add(key);
    this.overrunRecords.push(event);
    this.telemetry?.event({
      stage: event.stage,
      level: "warn",
      message: "budget_overrun",
      data: event
    });
    if (this.stop === undefined) {
      this.stop = this.stopFor(event.reason, event.stage, event.elapsedMs, 0, 0, false);
    }
  }

  private stopFor(
    reason: BudgetStopReason,
    stage: number,
    elapsed: number,
    additionalReservedTokens = 0,
    additionalReservedCalls = 0,
    includeInFlight = true
  ): BudgetStop {
    const timeoutMs = this.effectiveMaxTimeMs;
    const hardTimeoutMs = timeoutMs * 2;
    const snapshotInFlightModelCalls = includeInFlight ? this.inFlightModelCalls : 0;
    const snapshotInFlightTokens = includeInFlight ? this.inFlightTokens : 0;
    const projectedModelCalls = this.modelCalls + snapshotInFlightModelCalls + additionalReservedCalls;
    const projectedTokens = this.totalTokens + snapshotInFlightTokens + additionalReservedTokens;
    return {
      reason,
      stage: isReviewStage(stage) ? stage : 0,
      elapsedMs: elapsed,
      timeoutMs,
      hardTimeoutMs,
      remainingRuntimeMs: Math.max(0, timeoutMs - elapsed),
      reservedTailRuntimeMs: runtimeReserveMs(timeoutMs),
      modelCalls: this.modelCalls,
      inFlightModelCalls: snapshotInFlightModelCalls,
      projectedModelCalls,
      ...(this.effectiveMaxModelCalls !== undefined
        ? {
            maxModelCalls: this.effectiveMaxModelCalls,
            remainingModelCalls: Math.max(0, this.effectiveMaxModelCalls - projectedModelCalls),
            reservedModelCalls: reservedBudgetAmount(this.effectiveMaxModelCalls)
          }
        : {}),
      totalTokens: this.totalTokens,
      inFlightTokens: snapshotInFlightTokens,
      projectedTokens,
      ...(this.effectiveMaxBudgetTokens !== undefined
        ? {
            maxBudgetTokens: this.effectiveMaxBudgetTokens,
            remainingTokens: Math.max(0, this.effectiveMaxBudgetTokens - projectedTokens),
            reservedTokens: reservedBudgetAmount(this.effectiveMaxBudgetTokens)
          }
        : {})
    };
  }

  private recordStageUsage(usage: LlmCallUsage): void {
    const current = this.usageByStage.get(usage.stage) ?? { stage: usage.stage, modelCalls: 0, totalTokens: 0 };
    current.modelCalls += usage.providerCalls;
    current.totalTokens += usage.totalTokens ?? 0;
    this.usageByStage.set(usage.stage, current);
  }

  private recordPostCallOverruns(
    usage: LlmCallUsage,
    previousModelCalls: number,
    previousTotalTokens: number
  ): void {
    const elapsed = Date.now() - this.startedAt;
    if (
      this.effectiveMaxModelCalls !== undefined &&
      previousModelCalls <= this.effectiveMaxModelCalls &&
      this.modelCalls > this.effectiveMaxModelCalls
    ) {
      this.markPostCallOverrun(this.limitEvent("max_model_calls", usage.stage, elapsed, 0, 0, true));
    }
    if (
      this.effectiveMaxBudgetTokens !== undefined &&
      previousTotalTokens <= this.effectiveMaxBudgetTokens &&
      this.totalTokens > this.effectiveMaxBudgetTokens
    ) {
      this.markPostCallOverrun(this.limitEvent("max_budget_tokens", usage.stage, elapsed, 0, 0, true));
    }
  }

  private limitEvent(
    reason: BudgetStopReason,
    stage: number,
    elapsed: number,
    additionalReservedTokens: number,
    additionalReservedCalls: number,
    afterDispatchedCall: boolean
  ): BudgetLimitEvent {
    const projectedModelCalls = this.modelCalls + (afterDispatchedCall ? 0 : this.inFlightModelCalls) + additionalReservedCalls;
    const projectedTokens = this.totalTokens + (afterDispatchedCall ? 0 : this.inFlightTokens) + additionalReservedTokens;
    const limit = reason === "max_model_calls"
      ? this.effectiveMaxModelCalls ?? 0
      : reason === "max_budget_tokens"
        ? this.effectiveMaxBudgetTokens ?? 0
        : this.effectiveMaxTimeMs;
    const actual = reason === "max_model_calls"
      ? projectedModelCalls
      : reason === "max_budget_tokens"
        ? projectedTokens
        : elapsed;
    return {
      stage: isReviewStage(stage) ? stage : 0,
      reason,
      elapsedMs: elapsed,
      kind: reason === "max_model_calls" ? "model_calls" : reason === "max_budget_tokens" ? "tokens" : "runtime",
      actual,
      limit,
      totalTokens: this.totalTokens,
      modelCalls: this.modelCalls,
      afterDispatchedCall
    };
  }

  private runtimeExhausted(maxTimeMs: number, elapsed: number, reserveStage: boolean): boolean {
    const limit = reserveStage ? maxTimeMs : maxTimeMs - runtimeReserveMs(maxTimeMs);
    return elapsed > Math.max(0, limit);
  }

  private tokensExhausted(max: number | undefined, reserveStage: boolean, additionalReservedTokens: number): boolean {
    if (max === undefined) {
      return false;
    }
    const limit = reserveStage ? max : unreservedBudget(max);
    const projected = this.totalTokens + this.inFlightTokens + additionalReservedTokens;
    return additionalReservedTokens > 0 ? projected > limit : projected >= limit;
  }

  private modelCallsExhausted(max: number | undefined, reserveStage: boolean, additionalReservedCalls: number): boolean {
    if (max === undefined) {
      return false;
    }
    const limit = reserveStage ? max : unreservedBudget(max);
    const projected = this.modelCalls + this.inFlightModelCalls + additionalReservedCalls;
    return additionalReservedCalls > 0 ? projected > limit : projected >= limit;
  }
}

function runtimeReserveMs(timeoutMs: number): number {
  const desiredReserve = Math.max(60_000, Math.ceil(timeoutMs * 0.1));
  const minimumPreVerificationRuntime = Math.max(1, Math.ceil(timeoutMs * 0.1));
  return Math.min(desiredReserve, Math.max(0, timeoutMs - minimumPreVerificationRuntime));
}

function unreservedBudget(max: number): number {
  return Math.max(0, max - Math.max(1, Math.ceil(max * 0.15)));
}

function reservedBudgetAmount(max: number): number {
  return max - unreservedBudget(max);
}
