import { parseRuleCitations, type ProjectRules } from "../repo/project-rules.js";
import { reviewDiagnostic, unresolvedToolDiagnostic } from "../util/review-health.js";
import { assessFinalSuggestions, suggestionAssessment } from "./suggestion-assessment.js";
import { selectVerifierSourceEvidence } from "./source-evidence.js";
import { SCHEMA_REPAIR_TIMEOUT_MS } from "../util/budget.js";
import { normalizeVerifierSubmission, expandVerifierRevision, promotedCompletionIssues } from "../llm/verifier-revision.js";
import { createFieldRepair } from "../llm/field-repair.js";
import { cleanupSubmitShape } from "../llm/submit-preservation.js";
import { buildRepositoryToolDefinitions } from "../llm/tool-definitions.js";
import { recoverStringWrappedVerifierFinding, VERIFIER_SUBMIT_SHAPE_GUIDANCE } from "../llm/verifier-submit-repair.js";
import type { LlmRunner, LlmSchemaRepairInput, LlmSubmitFailureClassification } from "../llm/llm-runner.js";
import {
  SCHEMA_VERSIONS,
  SubmitVerificationVerdictSchema,
  VERIFIER_REASON_HARD_MAX_CHARS,
  VERIFIER_REASON_TARGET_CHARS,
  type SubmitVerificationVerdict
} from "../llm/schemas.js";
import { skillsCompatibleWithLanguage, type LensRegistry } from "../skills/lens-registry.js";
import { fenceUntrusted, stableJson, type PromptBuilder } from "../skills/prompt-builder.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import type {
  CandidateFinding,
  CodegenieConfig,
  PacketReviewResult,
  RepositoryTools,
  ReviewPacket,
  ReviewStage,
  Severity,
  UnifiedDiff,
  VerificationVerdict
} from "../types.js";
import { createWorkerRunner, type WorkerTask } from "./worker-runner.js";
import {
  isRunFatalLlmError,
  isRecoverableWorkerError,
  findingDiffContext,
  validateAnchorForDiff
} from "./pipeline-utils.js";
import { applySeverityPolicy } from "./severity-policy.js";
import { CodegenieError, isCodegenieError } from "../util/errors.js";
import { scaleBudgetValue, scaleToolBudget } from "../util/budget.js";

const VERIFIER_TOOL_BUDGET = {
  maxInvestigationRounds: 3,
  maxResultChars: 96_000,
  maxSingleToolResultChars: 6_000,
  maxDiscoveryResultChars: 4_000
};
const VERIFIER_EXPECTED_CALLS_PER_CANDIDATE = 2;
const VERIFIER_BASE_TOKEN_ESTIMATE = 1_000;
const EVIDENCE_RESOLUTION_LANE_MAX = 4;

type VerifyOptions = {
  onToolResults?: import("../llm/llm-runner.js").LlmStructuredRequest<unknown>["onToolResults"];
  runner: Pick<LlmRunner, "runStructured">;
  promptBuilder: PromptBuilder;
  lensRegistry: LensRegistry;
  signal?: AbortSignal;
  checkpoint?: (stage: ReviewStage) => "ok" | "exhausted";
  reserve?: (stage: ReviewStage, estimatedTokens: number, estimatedModelCalls?: number) => "ok" | "exhausted";
  releaseReservation?: (stage: ReviewStage, estimatedTokens: number, estimatedModelCalls?: number) => void;
  diff?: UnifiedDiff;
  projectRules?: ProjectRules;
};

type VerificationLane = "standard" | "evidence_resolution";
type VerificationGateDecisionLabel = "suppressed" | "scheduled" | "scheduled_for_evidence_resolution";

type VerificationGateFacts = {
  severity: CandidateFinding["severity"];
  confidence: CandidateFinding["confidence"];
  category: CandidateFinding["category"];
  changedLine: boolean;
  hasChangedCode: boolean;
  hasFailureMode: boolean;
  failureModeConcrete: boolean;
  relatedEvidenceCount: number;
  // Anchor provenance facts (plan 76): after reconstruction, a bare
  // "anchor present" is unreadable — these three separate what Stage 7
  // submitted from what is now usable.
  modelAnchorSubmitted: boolean;
  modelAnchorValid: boolean;
  validAnchorPresent: boolean;
  anchorSource?: CandidateFinding["anchorSource"];
};

type VerificationRecord =
  | {
      candidateId: string;
      gate: "suppressed";
      gateDecision: VerificationGateDecisionLabel;
      gateReason: string;
      verificationLane?: VerificationLane;
      gateFacts?: VerificationGateFacts;
      candidateProvenance?: CandidateFinding["provenance"];
      duplicateOf?: string;
      clusterId?: string;
    }
  | {
      candidateId: string;
      gate: "gate_anchor_stripped";
      gateDecision: VerificationGateDecisionLabel;
      gateReason: string;
      verificationLane?: VerificationLane;
      gateFacts?: VerificationGateFacts;
    }
  | {
      candidateId: string;
      gate: "passed" | "gate_anchor_stripped";
      verdict: VerificationVerdict;
      gateDecision?: VerificationGateDecisionLabel;
      gateReason?: string;
      verificationLane?: VerificationLane;
      gateFacts?: VerificationGateFacts;
      candidateProvenance?: CandidateFinding["provenance"];
      duplicateOf?: string;
      clusterId?: string;
      verificationStatus?: "completed" | "incomplete";
      incompleteReason?: string;
      errorCode?: string;
    };

type VerificationRuntimeStats = {
  schemaInvalid: number;
  repairAttempted: number;
  repairSucceeded: number;
  repairFailed: number;
};

type FinalArgumentFailureClassification = Extract<
  LlmSubmitFailureClassification,
  | "length_stopped"
  | "final_arguments_partial"
  | "final_arguments_invalid"
  | "event_capture_missing"
  | "event_final_mismatch"
>;

type VerifierSchemaInvalidKind =
  | "xml_parameter_bleed"
  | "empty_submit_object"
  | "revise_without_revision_payload"
  | "missing_submit_tool"
  | "invalid_tool_arguments"
  | "extra_tool_calls"
  | FinalArgumentFailureClassification
  | "unknown";

type VerifierRepairAttempt = {
  classification: VerifierSchemaInvalidKind;
  errorSummary: string;
};

type VerifierReservation = {
  candidateId: string;
  estimatedTokens: number;
  estimatedModelCalls: number;
  released: boolean;
};

type RelatedCodeEvidence = NonNullable<CandidateFinding["evidence"]["relatedCode"]>[number];

type CandidateGateDecision =
  | { outcome: "suppress"; reason: string; facts: VerificationGateFacts }
  | { outcome: "schedule"; reason: string; lane: VerificationLane; facts: VerificationGateFacts };

export async function verifyFindings(
  input: { packetResults: PacketReviewResult[]; packets: ReviewPacket[] },
  tools: RepositoryTools,
  config: CodegenieConfig,
  telemetry: TelemetryRecorder,
  opts: VerifyOptions
): Promise<{
  verified: CandidateFinding[];
  verdicts: VerificationVerdict[];
  incompleteCount: number;
  verificationCandidateCount: number;
  gateRejections: number;
  verificationSkipped: boolean;
}> {
  telemetry.event({ stage: 9, level: "info", message: "stage_started", data: { candidates: candidateCount(input.packetResults) } });
  const packetsById = new Map(input.packets.map((packet) => [packet.id, packet]));
  const inputCandidates = input.packetResults.flatMap((result) => result.findings);
  const candidateProvenanceById = new Map(
    inputCandidates
      .filter((candidate) => candidate.provenance !== undefined)
      .map((candidate) => [candidate.id, candidate.provenance])
  );
  const records: VerificationRecord[] = [];
  const gatePassed: CandidateFinding[] = [];
  const anchorStripped = new Set<string>();
  const verificationLaneByCandidateId = new Map<string, VerificationLane>();
  const gateReasonByCandidateId = new Map<string, string>();
  const gateFactsByCandidateId = new Map<string, VerificationGateFacts>();
  let gateRejections = 0;
  let lowConfidenceSuppressed = 0;
  let lowConfidenceEvidenceEligible = 0;

  for (const candidate of inputCandidates) {
    const preGated = preGateAnchor(candidate, opts.diff, telemetry);
    if (preGated.anchorStripped) {
      anchorStripped.add(candidate.id);
    }
    const gateDecision = gateCandidate(preGated.candidate, config);
    if (gateDecision.outcome === "suppress") {
      gateRejections += 1;
      if (preGated.candidate.confidence === "low" && gateDecision.reason.startsWith("low_confidence")) {
        lowConfidenceSuppressed += 1;
      }
      records.push(
        preGated.anchorStripped
          ? {
              candidateId: candidate.id,
              gate: "gate_anchor_stripped",
              gateDecision: "suppressed",
              gateReason: `invalid_anchor; ${gateDecision.reason}`,
              gateFacts: gateDecision.facts
            }
          : {
              candidateId: candidate.id,
              gate: "suppressed",
              gateDecision: "suppressed",
              gateReason: gateDecision.reason,
              gateFacts: gateDecision.facts
            }
      );
      telemetry.event({
        stage: 9,
        level: "info",
        message: "verification_gate_suppressed",
        data: {
          candidateId: candidate.id,
          gateReason: gateDecision.reason,
          gateFacts: gateDecision.facts,
          ...(preGated.candidate.provenance !== undefined ? { candidateProvenance: preGated.candidate.provenance } : {})
        }
      });
      continue;
    }
    if (gateDecision.lane === "evidence_resolution") {
      lowConfidenceEvidenceEligible += 1;
    }
    verificationLaneByCandidateId.set(preGated.candidate.id, gateDecision.lane);
    gateReasonByCandidateId.set(preGated.candidate.id, gateDecision.reason);
    gateFactsByCandidateId.set(preGated.candidate.id, gateDecision.facts);
    telemetry.event({
      stage: 9,
      level: "info",
      message: "verification_gate_scheduled",
      data: {
        candidateId: candidate.id,
        gateReason: gateDecision.reason,
        verificationLane: gateDecision.lane,
        gateFacts: gateDecision.facts
      }
    });
    gatePassed.push(preGated.candidate);
  }
  const clustered = clusterCandidates(gatePassed, telemetry);

  if (!config.review.verify) {
    const verdicts = clustered.all.map((candidate): VerificationVerdict => ({
      candidateId: candidate.id,
      verdict: "keep",
      reason: "verification disabled by config",
      // Nothing was checked: a synthetic keep must not count as verified
      // evidence (e.g. for the composer's low-confidence exception).
      requiredEvidencePresent: false,
      falsePositiveRisk: "low"
    }));
    records.push(...verdicts.map((verdict) => verificationRecord(verdict, anchorStripped, candidateRecordMeta(
      verdict.candidateId,
      verificationLaneByCandidateId,
      gateReasonByCandidateId,
      gateFactsByCandidateId
    ))));
    const recordsWithProvenance = attachCandidateProvenance(records, candidateProvenanceById);
    await telemetry.writeArtifact("verification.json", recordsWithProvenance);
    const promotedCounts = promotedVerificationCounts(inputCandidates, recordsWithProvenance, verdicts);
    telemetry.event({
      stage: 9,
      level: "info",
      message: "pipeline_metrics",
      data: {
        totals: { verified: clustered.all.length },
        candidates: {
          gateRejected: gateRejections,
          verificationScheduled: 0,
          clusteredDuplicates: clustered.duplicateCount,
          verificationRepresentatives: clustered.representatives.length,
          lowConfidenceSuppressed,
          lowConfidenceEvidenceEligible,
          lowConfidenceEvidenceScheduled: 0,
          lowConfidenceEvidenceLaneLimited: 0,
          lowConfidenceEvidenceKept: clustered.all.filter((candidate) => verificationLaneByCandidateId.get(candidate.id) === "evidence_resolution").length,
          lowConfidenceEvidenceRejected: 0,
          lowConfidenceEvidenceIncomplete: 0,
          ...promotedCounts
        },
        verdicts: verdictCounts(verdicts)
      }
    });
    return { verified: clustered.all, verdicts, incompleteCount: 0, verificationCandidateCount: 0, gateRejections, verificationSkipped: true };
  }

  const orderedRepresentatives = orderVerifierRepresentatives(clustered.representatives);
  const scheduling = scheduleVerifierRepresentatives(orderedRepresentatives, packetsById, opts, telemetry, verificationLaneByCandidateId, config.review);
  const runtimeStats: VerificationRuntimeStats = {
    schemaInvalid: 0,
    repairAttempted: 0,
    repairSucceeded: 0,
    repairFailed: 0
  };
  const workerRunner = createWorkerRunner({
    telemetry,
    concurrency: config.review.concurrency,
    signal: opts.signal,
    isRetriableError: isRecoverableWorkerError,
    ...(scheduling.usesHeldReservations ? {} : opts.checkpoint !== undefined ? { checkpoint: opts.checkpoint } : {})
  });
  const tasks = scheduling.scheduled.map((candidate): WorkerTask<VerificationVerdict> => ({
    stage: 9,
    priority: candidate.severity === "critical" ? "critical" : candidate.severity === "high" ? "high" : "normal",
    candidateId: candidate.id,
    timeoutMs: config.review.perPassTimeoutMs,
    repairAllowanceMs: SCHEMA_REPAIR_TIMEOUT_MS,
    awaitCancellation: true,
    retryOnTransient: false,
    run: async (signal, task) => {
      releaseVerifierReservation(scheduling.reservations.get(candidate.id), opts);
      return verifyCandidate(candidate, packetsById.get(candidate.producedBy.packetId), tools, config, { ...opts, signal }, task.workerId, telemetry, runtimeStats, input.packetResults);
    }
  }));
  const outcomes = await workerRunner.schedule(tasks);
  releaseVerifierReservations(scheduling.reservations, opts);
  const hasCompletedVerification = outcomes.some(({ outcome, value }) =>
    outcome === "completed" && value !== undefined && value.verdict !== "incomplete" && !value.verificationIncomplete);
  const verdicts: VerificationVerdict[] = [];
  let incompleteCount = 0;
  let verificationCandidateCount = 0;
  for (const candidate of scheduling.laneLimited) {
    records.push(...laneLimitedVerificationRecords(
      candidate,
      clustered.duplicatesByRepresentative,
      verificationLaneByCandidateId,
      gateFactsByCandidateId
    ));
  }
  for (const candidate of scheduling.budgetLimited) {
    const verdict = incompleteVerificationVerdict(candidate.id, "budget_limited before dispatch");
    verdicts.push(verdict);
    records.push(verificationRecord(verdict, anchorStripped, {
      ...candidateRecordMeta(candidate.id, verificationLaneByCandidateId, gateReasonByCandidateId, gateFactsByCandidateId),
      verificationStatus: "incomplete",
      incompleteReason: "budget_limited"
    }));
    const duplicates = clustered.duplicatesByRepresentative.get(candidate.id) ?? [];
    const represented = 1 + duplicates.length;
    incompleteCount += represented;
    verificationCandidateCount += represented;
    records.push(
      ...duplicateVerificationRecords(verdict, clustered.duplicatesByRepresentative, anchorStripped, {
        ...candidateRecordMeta(candidate.id, verificationLaneByCandidateId, gateReasonByCandidateId, gateFactsByCandidateId),
        verificationStatus: "incomplete",
        incompleteReason: "budget_limited"
      })
    );
  }
  for (const outcome of outcomes) {
    if (outcome.outcome === "completed" && outcome.value) {
      verdicts.push(outcome.value);
      const meta = {
        ...candidateRecordMeta(outcome.value.candidateId, verificationLaneByCandidateId, gateReasonByCandidateId, gateFactsByCandidateId),
        ...verificationRecordMeta(outcome.value)
      };
      records.push(verificationRecord(outcome.value, anchorStripped, meta));
      records.push(...duplicateVerificationRecords(outcome.value, clustered.duplicatesByRepresentative, anchorStripped, meta));
      const represented = 1 + (clustered.duplicatesByRepresentative.get(outcome.value.candidateId)?.length ?? 0);
      verificationCandidateCount += represented;
      if (outcome.value.verificationIncomplete) {
        incompleteCount += represented;
      }
      continue;
    }
    if (isRunFatalLlmError(outcome.error)) {
      throw outcome.error;
    }
    const candidateId = outcome.task.candidateId ?? "unknown";
    const error = outcome.error;
    const verdict = incompleteVerificationVerdict(candidateId, verifierOutcomeReason(outcome));
    const budgetLimited = isBudgetExhaustedWorkerError(error);
    const diagnostic = reviewDiagnostic(9, error, candidateId, budgetLimited ? "not_dispatched" : outcome.outcome);
    if (budgetLimited) diagnostic.code = "budget_exhausted";
    const retryReason = isCodegenieError(error) && error.code === "llm_call_failed" ? error.context?.retryReason : undefined;
    // Without a completed verdict we cannot distinguish a local transport
    // failure from an unavailable verifier.
    if (hasCompletedVerification && (retryReason === "network_error" || retryReason === "stream_error")) {
      diagnostic.kind = "incomplete";
    }
    verdict.diagnostic = diagnostic;
    verdicts.push(verdict);
    const meta = {
      ...candidateRecordMeta(candidateId, verificationLaneByCandidateId, gateReasonByCandidateId, gateFactsByCandidateId),
      ...verificationRecordMeta(verdict, error)
    };
    records.push(verificationRecord(verdict, anchorStripped, meta));
    const duplicates = clustered.duplicatesByRepresentative.get(candidateId) ?? [];
    const represented = 1 + duplicates.length;
    incompleteCount += represented;
    verificationCandidateCount += represented;
    records.push(...duplicateVerificationRecords(verdict, clustered.duplicatesByRepresentative, anchorStripped, meta));
  }

  const byId = new Map(clustered.representatives.map((candidate) => [candidate.id, candidate]));
  const verified = verdicts.flatMap((verdict) => {
    if (verdict.verificationIncomplete || verdict.verdict === "reject") {
      return [];
    }
    const candidate = byId.get(verdict.candidateId);
    if (!candidate) {
      return [];
    }
    const duplicates = clustered.duplicatesByRepresentative.get(verdict.candidateId) ?? [];
    return [candidate, ...duplicates].map((clusterCandidate) => applyVerificationVerdict(clusterCandidate, verdict));
  });

  const evidenceResolutionCounts = evidenceResolutionVerdictCounts(verdicts, verificationLaneByCandidateId);
  const recordsWithProvenance = attachCandidateProvenance(records, candidateProvenanceById);
  await telemetry.writeArtifact("verification.json", recordsWithProvenance);
  const promotedCounts = promotedVerificationCounts(inputCandidates, recordsWithProvenance, verdicts);
  telemetry.event({
    stage: 9,
    level: "info",
    message: "pipeline_metrics",
    data: {
      totals: { verified: verified.length },
      workers: summarizeWorkerOutcomes(outcomes, {
        budgetLimited: scheduling.budgetLimited.length,
        runtimeStats
      }),
      candidates: {
        gateRejected: gateRejections,
        verificationScheduled: scheduling.scheduled.length,
        verificationBudgetLimited: scheduling.budgetLimited.length,
        lowConfidenceSuppressed,
        lowConfidenceEvidenceEligible,
        lowConfidenceEvidenceScheduled: scheduling.evidenceResolutionScheduled,
        lowConfidenceEvidenceLaneLimited: scheduling.laneLimited.length,
        lowConfidenceEvidenceKept: evidenceResolutionCounts.kept,
        lowConfidenceEvidenceRejected: evidenceResolutionCounts.rejected,
        lowConfidenceEvidenceIncomplete: evidenceResolutionCounts.incomplete,
        clusteredDuplicates: clustered.duplicateCount,
        verificationRepresentatives: clustered.representatives.length,
        ...promotedCounts
      },
      verdicts: verdictCounts(verdicts)
    }
  });
  telemetry.event({ stage: 9, level: "info", message: "stage_completed", data: { verified: verified.length, incompleteCount, verificationCandidateCount, gateRejections } });
  return { verified, verdicts, incompleteCount, verificationCandidateCount, gateRejections, verificationSkipped: false };
}

function preGateAnchor(
  candidate: CandidateFinding,
  diff: UnifiedDiff | undefined,
  telemetry: TelemetryRecorder
): { candidate: CandidateFinding; anchorStripped: boolean } {
  if (!candidate.anchor) {
    return { candidate: candidate, anchorStripped: false };
  }
  const anchor = validateAnchorForDiff(candidate.anchor, diff);
  if (!anchor) {
    const { anchor: _invalidAnchor, anchorSource: _invalidSource, ...withoutAnchor } = candidate;
    telemetry.event({
      stage: 9,
      level: "warn",
      message: "gate_anchor_stripped",
      file: candidate.path,
      data: { candidateId: candidate.id, anchor: candidate.anchor }
    });
    const stripped: CandidateFinding = { ...withoutAnchor, changedLine: false };
    return { candidate: stripped, anchorStripped: true };
  }
  return {
    candidate: {
      ...candidate,
      anchor,
      path: anchor.path,
      changedLine: true
    },
    anchorStripped: false
  };
}

function applyVerdictAnchor(candidate: CandidateFinding, verdict: VerificationVerdict): CandidateFinding {
  if (verdict.revisedAnchor === undefined) {
    return candidate;
  }
  return {
    ...candidate,
    anchor: verdict.revisedAnchor,
    anchorSource: "verifier_revised",
    path: verdict.revisedAnchor.path,
    changedLine: true
  };
}

function applyVerificationVerdict(candidate: CandidateFinding, verdict: VerificationVerdict): CandidateFinding {
  const revised = verdict.finalFinding !== undefined
    ? applyFindingRevision(candidate, verdict.finalFinding)
    : candidate;
  const originalSuggestions = { ...candidate.originalSuggestions };
  for (const field of ["suggestedFix", "suggestedTest"] as const) {
    if (candidate[field] && candidate[field] !== revised[field] && !originalSuggestions[field]) {
      const supplied = candidate.suggestionAssessments?.[field];
      originalSuggestions[field] = supplied?.suggestionText === candidate[field]
        ? supplied : suggestionAssessment(candidate, field)!;
    }
  }
  const assessed = {
    ...revised,
    ...(Object.keys(originalSuggestions).length ? { originalSuggestions } : {}),
    ...((revised.suggestedFix || revised.suggestedTest) ? { suggestionAssessments: assessFinalSuggestions(revised, verdict.suggestionAssessments) } : {}),
    ...(verdict.proofAssessment ? { proofAssessment: verdict.proofAssessment } : {})
  };
  return applyVerdictIntentAssessment(applyVerdictAnchor(assessed, verdict), verdict);
}

function applyFindingRevision(candidate: CandidateFinding, revision: CandidateFinding): CandidateFinding {
  const { clusterId: _revisionClusterId, duplicateOf: _revisionDuplicateOf, ...revisionFields } = revision;
  return {
    ...revisionFields,
    id: candidate.id,
    producedBy: candidate.producedBy,
    ...(candidate.clusterId !== undefined ? { clusterId: candidate.clusterId } : {}),
    ...(candidate.duplicateOf !== undefined ? { duplicateOf: candidate.duplicateOf } : {})
  };
}

function applyVerdictIntentAssessment(candidate: CandidateFinding, verdict: VerificationVerdict): CandidateFinding {
  const behaviorChange = verdict.behaviorChange ?? candidate.behaviorChange;
  // ...candidate first so a severityBeforeCap recorded at Stage 7 survives
  // when the verdict-time policy does not cap again.
  return {
    ...candidate,
    ...applySeverityPolicy(candidate.severity, behaviorChange),
    ...(verdict.behaviorChange !== undefined ? { behaviorChange: verdict.behaviorChange } : {}),
    ...(verdict.intentEvidence !== undefined ? { intentEvidence: verdict.intentEvidence } : {})
  };
}

function duplicateVerificationRecords(
  verdict: VerificationVerdict,
  duplicatesByRepresentative: Map<string, CandidateFinding[]>,
  anchorStripped: Set<string>,
  meta: Partial<Extract<VerificationRecord, { verdict: VerificationVerdict }>> = {}
): VerificationRecord[] {
  return (duplicatesByRepresentative.get(verdict.candidateId) ?? []).map((duplicate) => {
    const duplicateVerdict: VerificationVerdict = {
      ...verdict,
      candidateId: duplicate.id,
      ...(verdict.finalFinding !== undefined ? { finalFinding: applyVerificationVerdict(duplicate, verdict) } : {})
    };
    return {
      candidateId: duplicate.id,
      gate: anchorStripped.has(duplicate.id) ? "gate_anchor_stripped" as const : "passed" as const,
      duplicateOf: verdict.candidateId,
      clusterId: duplicate.clusterId ?? verdict.candidateId,
      verdict: duplicateVerdict,
      ...meta
    };
  });
}

function verificationRecord(
  verdict: VerificationVerdict,
  anchorStripped: Set<string>,
  meta: Partial<Extract<VerificationRecord, { verdict: VerificationVerdict }>> = {}
): VerificationRecord {
  return {
    candidateId: verdict.candidateId,
    gate: anchorStripped.has(verdict.candidateId) ? "gate_anchor_stripped" : "passed",
    verdict,
    ...meta
  };
}

async function verifyCandidate(
  candidate: CandidateFinding,
  packet: ReviewPacket | undefined,
  tools: RepositoryTools,
  config: CodegenieConfig,
  opts: VerifyOptions,
  workerId: string,
  telemetry: TelemetryRecorder,
  runtimeStats: VerificationRuntimeStats,
  packetResults: PacketReviewResult[]
): Promise<VerificationVerdict> {
  // Plan 150 (owner-approved option (a) + no-packet tweak): Stage 9 resolves
  // its own falsePositives/safePatterns skills from the originating packet's
  // lenses and language. When the packet is missing, no guidance is supplied.
  // candidate.producedBy.skillIds remains provenance only.
  const requestedSkillIds = Array.isArray(candidate.producedBy.skillIds) ? candidate.producedBy.skillIds : [];
  const requestedLensIds = packet ? [...packet.lenses] : [];
  const seenSkillIds = new Set<string>();
  const originSkills = packet === undefined
    ? []
    : packet.lenses.flatMap((lensId) => opts.lensRegistry.skillsForLens(lensId)).filter((skill) => {
      if (seenSkillIds.has(skill.id)) return false;
      seenSkillIds.add(skill.id);
      return true;
    });
  const language = packet?.language;
  const skills = packet === undefined ? [] : skillsCompatibleWithLanguage(originSkills, language);
  const applicableIds = new Set(skills.map((skill) => skill.id));
  const languageIncompatibleSkillIds = originSkills
    .map((skill) => skill.id)
    .filter((id) => !applicableIds.has(id));
  const unknownLensIds = requestedLensIds.filter((lensId) => opts.lensRegistry.skillsForLens(lensId).length === 0);
  telemetry.event({
    stage: 9,
    level: languageIncompatibleSkillIds.length > 0 || unknownLensIds.length > 0 ? "warn" : "debug",
    message: "verifier_skill_provenance",
    packetId: candidate.producedBy.packetId,
    workerId,
    data: {
      candidateId: candidate.id,
      requestedLensIds,
      requestedSkillIds: [...requestedSkillIds],
      resolvedSkillIds: skills.map((skill) => skill.id),
      droppedSkillIds: languageIncompatibleSkillIds,
      unknownLensIds,
      languageIncompatibleSkillIds,
      ...(language !== undefined ? { language } : {})
    }
  });
  const citations = parseRuleCitations(projectRuleClaims(candidate));
  const ruleBlock = citations.length > 0 ? opts.projectRules?.blockFor(candidate.anchor?.path ?? candidate.path) : undefined;
  const includeRules = citations.some(citation => ruleBlock?.paths.includes(citation.path));
  const hasOutOfScopeCitation = citations.some(citation => !ruleBlock?.paths.includes(citation.path));
  const prompt = opts.promptBuilder.buildVerifierPrompt({
    candidate,
    originContext: verificationOriginContext(packet),
    collectedSourceEvidence: selectVerifierSourceEvidence(candidate, packetResults),
    hunksText: findingDiffContext(opts.diff, [candidate.anchor?.path ?? candidate.path], candidate.anchor?.hunkId) || packet?.hunks.map((hunk) => hunk.contentWithLineNumbers).join("\n\n") || "",
    ...(packet?.intentSignals !== undefined ? { intentSignals: packet.intentSignals } : {}),
    skills,
    ...(includeRules && ruleBlock ? { projectRules: ruleBlock.text } : {}),
    ...(hasOutOfScopeCitation ? { ruleCitationDoesNotApply: true } : {})
  });
  let toolResults: import("../llm/llm-runner.js").LlmToolResultSummary[] = [];
  const submitted = await runVerifierStructured(candidate, packet, prompt, tools, config, { ...opts, onToolResults: results => { toolResults = results; } }, workerId, telemetry, runtimeStats);
  const normalized = normalizeSubmittedVerdict(candidate, submitted, telemetry);
  const submittedFinalFinding = normalized.finalFinding;
  const revised = submittedFinalFinding !== undefined
    ? revisedFinding(candidate, submittedFinalFinding, opts.diff)
    : undefined;
  const revisedAnchor = validateAnchorForDiff(normalized.revisedAnchor, opts.diff);
  const verificationIncomplete = normalized.reason.startsWith("verification incomplete:");
  const verdict: VerificationVerdict = {
    candidateId: candidate.id,
    suggestionAssessments: assessFinalSuggestions(revised ?? candidate, bindSubmittedAssessments(revised ?? candidate, normalized.suggestionAssessments)),
    ...(normalized.proofAssessment ? { proofAssessment: normalized.proofAssessment } : {}),
    ...(normalized.proofAssessment && (normalized.proofAssessment.status === "unresolved" || normalized.proofAssessment.assumptions.some(a => a.essential))
      ? { unresolvedConcern: { question: normalized.proofAssessment.assumptions.filter(a => a.essential).map(a => a.question).join("; ") || normalized.proofAssessment.evidence,
          files: [candidate.path], symbols: [], reason: "The defect depends on evidence that verification could not establish.", confidence: "medium" as const,
          sourcePacketIds: [candidate.producedBy.packetId] } } : {}),
    verdict: verificationIncomplete ? "incomplete" : normalized.verdict,
    reason: normalized.reason,
    requiredEvidencePresent: normalized.requiredEvidencePresent,
    falsePositiveRisk: normalized.falsePositiveRisk,
    ...(revised !== undefined ? { finalFinding: revised } : {}),
    ...(revisedAnchor !== undefined ? { revisedAnchor } : {}),
    ...(verificationIncomplete ? { verificationIncomplete: true,
      diagnostic: reviewDiagnostic(9, new CodegenieError(normalized.reason.includes("budget") ? "budget_exhausted" : "llm_schema_invalid", normalized.reason), candidate.id) } : {}),
    ...(normalized.behaviorChange !== undefined ? { behaviorChange: normalized.behaviorChange } : {}),
    ...(normalized.intentEvidence !== undefined ? { intentEvidence: normalized.intentEvidence } : {})
  };
  if (verdict.verdict === "keep" || verdict.verdict === "revise") {
    const finalCitations = parseRuleCitations(projectRuleClaims(verdict.finalFinding ?? candidate));
    if (finalCitations.length > 0) {
      const final = applyVerificationVerdict(candidate, verdict);
      const path = final.anchor?.path ?? final.path;
      const applies = opts.projectRules?.blockFor(path)?.paths;
      const rejected = finalCitations.find(citation => !applies?.includes(citation.path));
      if (rejected !== undefined) {
        telemetry.event({
          stage: 9, level: "info", message: "project_rule_scope_rejected", file: path, workerId,
          data: { candidateId: candidate.id, rulePath: rejected.path }
        });
        return {
          candidateId: candidate.id, verdict: "reject", reason: "project rule does not apply to the final location",
          requiredEvidencePresent: false, falsePositiveRisk: "high"
        };
      }
    }
  }
  if (verdict.unresolvedConcern && !verdict.diagnostic) {
    const diagnostic = unresolvedToolDiagnostic(9, toolResults, candidate.id);
    if (diagnostic) verdict.diagnostic = diagnostic;
  }
  telemetry.event({ stage: 9, level: "info", message: "verification_suggestion_assessments",
    data: { candidateId: candidate.id, suppliedAssessments: normalized.suggestionAssessments ?? {}, assessments: verdict.suggestionAssessments } });
  for (const field of ["suggestedFix", "suggestedTest"] as const) {
    const supplied = normalized.suggestionAssessments?.[field];
    const effective = verdict.suggestionAssessments?.[field];
    if (supplied?.status === "supported" && effective?.status === "unverified") {
      telemetry.event({ stage: 9, level: "info", message: "verification_suggestion_support_downgraded",
        data: { candidateId: candidate.id, field, reason: effective.rationale, submitted: supplied, effective } });
    }
  }
  if (verdict.verdict === "revise" && revised !== undefined && submittedFinalFinding !== undefined) {
    // Derive the audit from the same fully policy-applied candidate that enters
    // the verified set, including any verdict-level behavior assessment.
    const policyAppliedRevision = applyVerificationVerdict(candidate, verdict);
    const severityRevision = buildSeverityRevision(
      candidate.severity,
      submittedFinalFinding.severity,
      policyAppliedRevision.severity
    );
    telemetry.event({
      stage: 9,
      level: severityRevision.deltaLevels >= 2 ? "info" : "debug",
      message: "verification_severity_revision",
      file: candidate.path,
      data: {
        candidateId: candidate.id,
        category: policyAppliedRevision.category,
        behaviorChange: policyAppliedRevision.behaviorChange,
        ...severityRevision
      }
    });
    return { ...verdict, severityRevision };
  }
  return verdict;
}

function projectRuleClaims(candidate: CandidateFinding): string {
  return [candidate.title, candidate.failureMode, candidate.whyThisMatters, candidate.verification].join("\n");
}

const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

function buildSeverityRevision(
  original: Severity,
  submitted: Severity,
  applied: Severity
): NonNullable<VerificationVerdict["severityRevision"]> {
  return {
    original,
    submitted,
    applied,
    deltaLevels: SEVERITY_RANK[submitted] - SEVERITY_RANK[original]
  };
}

function verificationOriginContext(packet: ReviewPacket | undefined): string {
  if (!packet) {
    return "";
  }
  return `${packet.contextText}\n\nDiscovery packet ${packet.id} (${packet.path}); this is origin evidence, not a finding location.\n${packet.hunks.map((hunk) => hunk.contentWithLineNumbers).join("\n\n")}`;
}

// Bind only newly submitted assessments, after applying this verdict's updates.
// Persisted assessments keep exact text identity; explicit mismatches remain
// mismatches. This removes the need for the model to retype an unchanged value.
function bindSubmittedAssessments(
  finding: CandidateFinding,
  submitted: SubmitVerificationVerdict["suggestionAssessments"]
): CandidateFinding["suggestionAssessments"] {
  if (!submitted) return undefined;
  const bound: NonNullable<CandidateFinding["suggestionAssessments"]> = {};
  for (const field of ["suggestedFix", "suggestedTest"] as const) {
    const assessment = submitted[field];
    const text = finding[field];
    if (assessment && text) bound[field] = { ...assessment, suggestionText: assessment.suggestionText ?? text };
  }
  return bound;
}

function normalizeSubmittedVerdict(
  candidate: CandidateFinding,
  submitted: SubmitVerificationVerdict,
  telemetry: TelemetryRecorder
): SubmitVerificationVerdict {
  try {
    const canonicalization = normalizeVerifierSubmission(candidate, submitted);
    if (canonicalization) {
      telemetry.event({ stage: 9, level: "info", message: "submit_semantic_canonicalization_accepted",
        data: { candidateId: candidate.id, removedFields: canonicalization.removedFields,
          ...("addedFields" in canonicalization ? { addedFields: canonicalization.addedFields } : {}),
          reason: canonicalization.reason, originalArguments: submitted } });
      submitted = canonicalization.value as SubmitVerificationVerdict;
    }
    const updates = submitted.findingUpdates;
    submitted = expandVerifierRevision(candidate, submitted);
    if (updates !== undefined) {
      telemetry.event({ stage: 9, level: "info", message: "verification_finding_updates_applied",
        data: { candidateId: candidate.id, changedFields: Object.keys(updates) } });
    }
  } catch {
    telemetry.event({ stage: 9, level: "warn", message: "verification_semantic_invalid",
      data: { candidateId: candidate.id, reason: "invalid_finding_updates" } });
    return incompleteSubmittedVerdict("invalid_finding_updates");
  }
  // Schema-valid adapters never return null payloads, but normalize them away
  // defensively before applying the same semantic checks to every verdict.
  const {
    finalFinding: rawFinalFinding,
    revisedAnchor: rawRevisedAnchor,
    ...submittedWithoutPayloads
  } = submitted;
  const finalFinding = rawFinalFinding ?? undefined;
  const revisedAnchor = rawRevisedAnchor ?? undefined;
  let normalized = {
    ...submittedWithoutPayloads,
    ...(finalFinding !== undefined ? { finalFinding } : {}),
    ...(revisedAnchor !== undefined ? { revisedAnchor } : {})
  } as SubmitVerificationVerdict;

  if (normalized.verdict === "keep" && (finalFinding !== undefined || revisedAnchor !== undefined)) {
    const payloadKinds = [
      ...(finalFinding !== undefined ? ["finalFinding"] : []),
      ...(revisedAnchor !== undefined ? ["revisedAnchor"] : [])
    ];
    telemetry.event({
      stage: 9,
      level: "warn",
      message: "verification_keep_payload_canonicalized",
      file: candidate.path,
      data: { candidateId: candidate.id, payloadKinds }
    });
    normalized = { ...normalized, verdict: "revise" } as SubmitVerificationVerdict;
  }
  if (normalized.verdict === "revise" && finalFinding === undefined && revisedAnchor === undefined) {
    const reason = "revise_without_revision_payload";
    telemetry.event({
      stage: 9,
      level: "warn",
      message: "verification_semantic_invalid",
      file: candidate.path,
      data: { candidateId: candidate.id, reason }
    });
    return incompleteSubmittedVerdict(reason);
  }
  if (normalized.proofAssessment && (normalized.proofAssessment.status !== "established" ||
      normalized.proofAssessment.assumptions.some(assumption => assumption.essential))) {
    telemetry.event({ stage: 9, level: "info", message: "verification_proof_not_established",
      data: { candidateId: candidate.id, proofAssessment: normalized.proofAssessment } });
    return { ...normalized, verdict: "reject", requiredEvidencePresent: false };
  }
  // A kept finding requires false-positive risk that is not high
  // (specs/project/architecture.md keep criteria), so a keep or revise that
  // reports high risk is a reject. Missing evidence keeps its own reason below.
  if (normalized.verdict !== "reject" && normalized.requiredEvidencePresent === true && normalized.falsePositiveRisk === "high") {
    telemetry.event({
      stage: 9,
      level: "warn",
      message: "verification_high_false_positive_risk_normalized_to_reject",
      file: candidate.path,
      data: { candidateId: candidate.id, originalVerdict: submitted.verdict }
    });
    return {
      verdict: "reject",
      reason: `high false-positive risk; original ${submitted.verdict} verdict rejected: ${normalized.reason}`,
      requiredEvidencePresent: true,
      falsePositiveRisk: "high"
    };
  }
  if (normalized.verdict === "reject" || normalized.requiredEvidencePresent === true) {
    return normalized;
  }
  telemetry.event({
    stage: 9,
    level: "warn",
    message: "verification_missing_evidence_normalized_to_reject",
    file: candidate.path,
    data: {
      candidateId: candidate.id,
      originalVerdict: submitted.verdict,
      falsePositiveRisk: normalized.falsePositiveRisk
    }
  });
  return {
    verdict: "reject",
    reason: `required evidence missing; original ${submitted.verdict} verdict rejected: ${normalized.reason}`,
    requiredEvidencePresent: false,
    falsePositiveRisk: "high"
  };
}

async function runVerifierStructured(
  candidate: CandidateFinding,
  packet: ReviewPacket | undefined,
  prompt: { prompt: string; templateVersion: string },
  tools: RepositoryTools,
  config: CodegenieConfig,
  opts: VerifyOptions,
  workerId: string,
  telemetry: TelemetryRecorder,
  runtimeStats: VerificationRuntimeStats
): Promise<SubmitVerificationVerdict> {
  let repairAttempt: VerifierRepairAttempt | undefined;
  let deterministicRecovered = false;
  try {
    const result = await opts.runner.runStructured<SubmitVerificationVerdict>({
      stage: 9,
      ...(opts.onToolResults ? { onToolResults: opts.onToolResults } : {}),
      prompt: prompt.prompt,
      schema: { ...SubmitVerificationVerdictSchema,
        required: [...SubmitVerificationVerdictSchema.required, "proofAssessment"] },
      ...(opts.signal ? { signal: opts.signal } : {}),
      templateVersion: prompt.templateVersion,
      tools: buildRepositoryToolDefinitions(tools, { includeLikelyTests: candidate.category === "testing",
        searchScopePaths: { head: [candidate.path, ...(packet ? [packet.path] : [])],
          base: packet ? [packet.oldPath ?? packet.path, candidate.path] : [candidate.path] },
        ...(packet ? { currentHunks: packet.hunks.map(hunk => hunk.hunkId) } : {}) }),
      toolBudget: scaleToolBudget(VERIFIER_TOOL_BUDGET, config.review.budgetBoost),
      timeoutMs: config.review.perPassTimeoutMs,
      telemetryContext: { workerId, candidateId: candidate.id, packetId: candidate.producedBy.packetId },
      normalizeSubmit: value => normalizeVerifierSubmission(candidate, value),
      validateSubmit: (value) => {
        try {
          const proof = value.proofAssessment;
          if (!proof) return { ok: false, classification: "schema_invalid", details: "Supply proofAssessment: status, concrete evidence, and unresolved assumptions with essential flags." };
          if ((value.verdict === "keep" || value.verdict === "revise") &&
              (proof.status !== "established" || proof.assumptions.some(assumption => assumption.essential) || !value.requiredEvidencePresent)) {
            return { ok: false, classification: "schema_invalid", details: "A publishable verdict requires established proof and no unresolved essential assumption. If the defect's existence remains conditional, return reject with proofAssessment.status=unresolved and retain the open questions. Secondary uncertainty about magnitude alone does not require rejection." };
          }
          const expanded = expandVerifierRevision(candidate, value);
          return expanded.verdict === "revise" && expanded.finalFinding === undefined && expanded.revisedAnchor === undefined
            ? { ok: false, classification: "revise_without_revision_payload" }
            : { ok: true };
        } catch (error) {
          return { ok: false, classification: "invalid_tool_arguments", details: error instanceof Error ? error.message : String(error) };
        }
      },
      schemaRepair: {
        replacementGroups: [["finalFinding", "findingUpdates"]],
        createFieldRepair: (schema, retained) => createFieldRepair(schema, retained, true,
          [["finalFinding", "findingUpdates"]], promotedCompletionIssues(candidate, cleanupSubmitShape(schema, retained).arguments)),
        // Retain the investigation and any readable verdict. Unreadable
        // arguments are diagnosed separately and never treated as evidence.
        replaceConversation: false,
        failAfterRepair: false,
        recoverInvalidSubmit: (input) => {
          const recovered = recoverStringWrappedVerifierFinding(input);
          if (recovered === undefined) return undefined;
          return {
            kind: "recovery",
            arguments: recovered,
            onRecovered: () => {
              deterministicRecovered = true;
              if (repairAttempt === undefined) runtimeStats.schemaInvalid += 1;
              telemetry.event({
                stage: 9,
                level: "info",
                message: "schema_invalid_submit_recovered",
                workerId,
                packetId: candidate.producedBy.packetId,
                data: {
                  candidateId: candidate.id,
                  submitTool: "submit_verdict",
                  invalidSubmitCallCount: input.submitCalls.length,
                  schemaRepairUsed: input.schemaRepairUsed,
                  recovery: "decoded_final_finding_object"
                }
              });
            }
          };
        },
        buildPrompt: (input) => {
          repairAttempt = recordVerifierSchemaRepairAttempt(candidate, input, telemetry, runtimeStats);
          return buildVerifierSchemaRepairPrompt(candidate, input, repairAttempt);
        }
      }
    });
    if (result.reason.length > VERIFIER_REASON_TARGET_CHARS) {
      telemetry.event({
        stage: 9,
        level: "info",
        message: "verification_reason_target_exceeded",
        file: candidate.path,
        data: {
          candidateId: candidate.id,
          actualLength: result.reason.length,
          target: VERIFIER_REASON_TARGET_CHARS,
          hardMaximum: VERIFIER_REASON_HARD_MAX_CHARS,
          followedModelRepair: repairAttempt !== undefined
        }
      });
    }
    if (repairAttempt !== undefined) {
      runtimeStats.repairSucceeded += 1;
      if (repairAttempt.classification === "empty_submit_object") {
        telemetry.event({
          stage: 9,
          level: "warn",
          message: "verification_empty_submit_repair_discarded",
          file: candidate.path,
          data: {
            candidateId: candidate.id,
            classification: repairAttempt.classification,
            repairedVerdict: result.verdict
          }
        });
        return incompleteSubmittedVerdict("schema_invalid_after_repair: empty_submit_object");
      }
    } else if (!deterministicRecovered && isPrimaryVerifierSubmitAccepted(result, candidate)) {
      telemetry.event({
        stage: 9,
        level: "info",
        message: "verification_primary_submit_accepted",
        file: candidate.path,
        data: {
          candidateId: candidate.id,
          submitTool: "submit_verdict",
          schemaVersion: SCHEMA_VERSIONS.submit_verdict,
          argumentsNonEmpty: true,
          schemaRepairUsed: false
        }
      });
    } else if (isEmptySubmitObject(result)) {
      recordVerifierSchemaInvalid(
        candidate,
        "submit_verdict returned an empty object",
        "empty_submit_object",
        telemetry,
        runtimeStats
      );
      return incompleteSubmittedVerdict("schema_invalid: empty_submit_object");
    }
    return result;
  } catch (error) {
    if (repairAttempt !== undefined && isBudgetExhaustedWorkerError(error)) {
      runtimeStats.repairFailed += 1;
      telemetry.event({
        stage: 9,
        level: "warn",
        message: "verification_schema_repair_failed",
        file: candidate.path,
        data: {
          candidateId: candidate.id,
          classification: repairAttempt.classification,
          error: "budget exhausted before repair dispatch"
        }
      });
      return incompleteSubmittedVerdict(`schema_invalid; repair not dispatched because budget was exhausted: ${repairAttempt.classification}`);
    }
    if (!isSchemaInvalidError(error)) {
      throw error;
    }
    const errorSummary = sanitizeVerifierSchemaError(verifierErrorSummary(error));
    const fallbackAttempt = repairAttempt ?? recordVerifierSchemaInvalid(candidate, errorSummary, classifyVerifierSchemaInvalid(errorSummary), telemetry, runtimeStats);
    if (opts.checkpoint?.(9) === "exhausted") {
      runtimeStats.repairFailed += 1;
      return incompleteSubmittedVerdict(`schema_invalid; repair not dispatched because budget was exhausted: ${fallbackAttempt.classification}`);
    }
    const repairedFailed = repairAttempt !== undefined;
    if (repairedFailed) {
      runtimeStats.schemaInvalid += 1;
    }
    runtimeStats.repairFailed += 1;
    telemetry.event({
      stage: 9,
      level: "warn",
      message: "verification_schema_repair_failed",
      file: candidate.path,
      data: {
        candidateId: candidate.id,
        classification: fallbackAttempt.classification,
        error: errorSummary
      }
    });
    return incompleteSubmittedVerdict(`${repairedFailed ? "schema_invalid_after_repair" : "schema_invalid"}: ${fallbackAttempt.classification}`);
  }
}

function recordVerifierSchemaRepairAttempt(
  candidate: CandidateFinding,
  input: LlmSchemaRepairInput,
  telemetry: TelemetryRecorder,
  runtimeStats: VerificationRuntimeStats
): VerifierRepairAttempt {
  const classification = classifyVerifierSchemaInvalid(input);
  const attempt = recordVerifierSchemaInvalid(candidate, sanitizeVerifierSchemaError(input.error), classification, telemetry, runtimeStats);
  runtimeStats.repairAttempted += 1;
  telemetry.event({
    stage: 9,
    level: "info",
    message: "verification_schema_repair_attempted",
    file: candidate.path,
    data: {
      candidateId: candidate.id,
      classification
    }
  });
  return attempt;
}

function recordVerifierSchemaInvalid(
  candidate: CandidateFinding,
  errorSummary: string,
  classification: VerifierSchemaInvalidKind,
  telemetry: TelemetryRecorder,
  runtimeStats: VerificationRuntimeStats
): VerifierRepairAttempt {
  runtimeStats.schemaInvalid += 1;
  telemetry.event({
    stage: 9,
    level: "warn",
    message: "verification_schema_invalid",
    file: candidate.path,
    data: {
      candidateId: candidate.id,
      classification,
      error: errorSummary
    }
  });
  return { classification, errorSummary };
}

function buildVerifierSchemaRepairPrompt(
  candidate: CandidateFinding,
  input: LlmSchemaRepairInput,
  attempt: VerifierRepairAttempt
): string {
  const candidateSummary = fenceUntrusted(stableJson(verifierRepairCandidateProjection(candidate)), "verifier-repair-candidate-summary");
  const unreadable = !input.submitCalls.length || Boolean(input.untrustedSubmitCalls?.length);
  return [
    unreadable
      ? "Generate a new complete Stage 9 verifier submission from the retained investigation evidence. The previous verdict was unreadable or absent."
      : "Repair only the structured shape of the Stage 9 verifier response for codegenie.",
    "",
    candidateSummary,
    "",
    "Validation problem:",
    `- class: ${attempt.classification}`,
    `- summary: ${attempt.errorSummary}`,
    `- submit tool: ${input.submitTool}`,
    "",
    "Required action:",
    `- Call \`${input.submitTool}\` exactly once with schema-valid arguments.`,
    "- Do not output XML.",
    "- Do not write `<parameter>` tags.",
    "- Do not describe the schema.",
    "- Do not answer in plain text.",
    "- Do not call repository tools or ask for more context.",
    "",
    "Repair constraints:",
    "- The earlier verifier conversation and repository-tool evidence are retained. The candidate summary above is a reference, not a replacement for that evidence.",
    ...(unreadable ? [
      "- The unreadable submission is not available as a trusted verdict. Do not claim to preserve its decisions or reconstruct them from fragments. Produce a complete verdict justified by the retained evidence; this is a new submission whose fidelity to the unreadable draft cannot be established.",
      "- Do not invent evidence, locations, or conclusions to obtain a valid result. Make required decisions only when supported by the retained investigation."
    ] : [
      "- Preserve the verdict and substantive conclusions of the retained readable submission. Do not reopen the investigation or downgrade a confirmed result because evidence is absent from the candidate summary.",
      "- Correct serialization and schema shape only. Never invent missing evidence, severity, confidence, locations, or conclusions. Recover unfinished fields only when their content is explicitly present in the retained conversation."
    ]),
    "- Prefer a small findingUpdates object with only changed fields; use revisedAnchor for placement. Never encode an object as a JSON string. Do not repeat unchanged evidence. Do not combine findingUpdates and finalFinding.",
    `- Keep reason concise and at most ${VERIFIER_REASON_TARGET_CHARS.toLocaleString("en-US")} characters.`,
    "- If missing substantive content cannot be recovered from the retained evidence, do not manufacture a valid verdict; report that repair is impossible. The harness will mark verification incomplete.",
    VERIFIER_SUBMIT_SHAPE_GUIDANCE
  ].join("\n");
}

function classifyVerifierSchemaInvalid(input: LlmSchemaRepairInput | string): VerifierSchemaInvalidKind {
  if (typeof input !== "string") {
    const explicit = explicitVerifierFailureClassification(input.classification);
    if (explicit !== undefined) {
      return explicit;
    }
  }
  if (typeof input !== "string" && isEmptySubmitObject(input.submitCalls[0]?.arguments)) {
    return "empty_submit_object";
  }
  const errorText = typeof input === "string" ? input : input.error;
  const serializedSubmitArgs = typeof input === "string"
    ? ""
    : input.submitCalls.map((call) => safeStringify(call.arguments)).join("\n");
  const text = `${errorText}\n${serializedSubmitArgs}`.toLowerCase();
  if (/<\/?\s*parameter\b/u.test(text) || /&lt;\/?\s*parameter\b/u.test(text)) {
    return "xml_parameter_bleed";
  }
  if (typeof input !== "string" && input.submitCalls.some((call) => {
    const argumentsValue = call.arguments;
    return typeof argumentsValue === "object" && argumentsValue !== null &&
      "verdict" in argumentsValue && argumentsValue.verdict === "revise" &&
      (!("finalFinding" in argumentsValue) || argumentsValue.finalFinding == null) &&
      // FindingUpdatesSchema requires at least one field, so {} or [] is no revision.
      !isNonEmptyPlainObject("findingUpdates" in argumentsValue ? argumentsValue.findingUpdates : undefined) &&
      (!("revisedAnchor" in argumentsValue) || argumentsValue.revisedAnchor == null);
  })) {
    return "revise_without_revision_payload";
  }
  if (typeof input !== "string" && input.extraToolNames.length > 0) {
    return "extra_tool_calls";
  }
  if (/did not call|missing submit|no submit|plain text/u.test(text)) {
    return "missing_submit_tool";
  }
  if (typeof input !== "string" && input.submitCalls.length === 0) {
    return "missing_submit_tool";
  }
  if (/schema|validation|required property|additional propert|invalid|arguments/u.test(text)) {
    return "invalid_tool_arguments";
  }
  if (typeof input !== "string" && input.submitCalls.length > 0) {
    return "invalid_tool_arguments";
  }
  return "unknown";
}

function explicitVerifierFailureClassification(
  classification: LlmSubmitFailureClassification | undefined
): FinalArgumentFailureClassification | "revise_without_revision_payload" | undefined {
  switch (classification) {
    case "length_stopped":
    case "final_arguments_partial":
    case "final_arguments_invalid":
    case "event_capture_missing":
    case "event_final_mismatch":
    case "revise_without_revision_payload":
      return classification;
    default:
      return undefined;
  }
}

function verifierRepairCandidateProjection(candidate: CandidateFinding): Record<string, unknown> {
  const relatedCode = (candidate.evidence.relatedCode ?? []).slice(0, 3).map((entry) => ({
    path: boundedVerifierRepairText(entry.path, 500),
    lines: boundedVerifierRepairText(entry.lines, 1200),
    whyRelevant: boundedVerifierRepairText(entry.whyRelevant, 500)
  }));
  return {
    id: boundedVerifierRepairText(candidate.id, 200),
    title: boundedVerifierRepairText(candidate.title, 240),
    severity: candidate.severity,
    confidence: candidate.confidence,
    category: candidate.category,
    path: boundedVerifierRepairText(candidate.path, 500),
    changedLine: candidate.changedLine,
    ...(candidate.anchor !== undefined
      ? {
          anchor: {
            path: boundedVerifierRepairText(candidate.anchor.path, 500),
            line: candidate.anchor.line,
            side: candidate.anchor.side,
            hunkId: boundedVerifierRepairText(candidate.anchor.hunkId, 200),
            ...(candidate.anchor.startLine !== undefined ? { startLine: candidate.anchor.startLine } : {}),
            ...(candidate.anchor.startSide !== undefined ? { startSide: candidate.anchor.startSide } : {}),
            ...(candidate.anchor.commitSha !== undefined
              ? { commitSha: boundedVerifierRepairText(candidate.anchor.commitSha, 80) }
              : {})
          }
        }
      : {}),
    evidence: {
      changedCode: boundedVerifierRepairText(candidate.evidence.changedCode, 2400),
      relatedCode,
      relatedCodeOmitted: Math.max(0, (candidate.evidence.relatedCode?.length ?? 0) - relatedCode.length)
    },
    failureMode: boundedVerifierRepairText(candidate.failureMode, 1400),
    whyThisMatters: boundedVerifierRepairText(candidate.whyThisMatters, 1000),
    verification: boundedVerifierRepairText(candidate.verification, 1200),
    ...(candidate.suggestedFix !== undefined ? { suggestedFix: boundedVerifierRepairText(candidate.suggestedFix, 1200) } : {}),
    ...(candidate.suggestedTest !== undefined ? { suggestedTest: boundedVerifierRepairText(candidate.suggestedTest, 800) } : {}),
    ...(candidate.behaviorChange !== undefined ? { behaviorChange: candidate.behaviorChange } : {}),
    ...(candidate.intentEvidence !== undefined
      ? { intentEvidence: candidate.intentEvidence.slice(0, 8).map((entry) => boundedVerifierRepairText(entry, 500)) }
      : {}),
    ...(candidate.provenance !== undefined
      ? {
          provenance: {
            source: candidate.provenance.source,
            sourceKind: candidate.provenance.sourceKind,
            question: boundedVerifierRepairText(candidate.provenance.question, 700),
            reason: boundedVerifierRepairText(candidate.provenance.reason, 700),
            files: candidate.provenance.files.slice(0, 8).map((entry) => boundedVerifierRepairText(entry, 500)),
            symbols: candidate.provenance.symbols.slice(0, 8).map((entry) => boundedVerifierRepairText(entry, 200))
          }
        }
      : {})
  };
}

function boundedVerifierRepairText(input: string, maxChars: number): string {
  const escaped = input.trim().replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return escaped.length <= maxChars ? escaped : `${escaped.slice(0, maxChars - 3).trimEnd()}...`;
}

function isEmptySubmitObject(input: unknown): boolean {
  return typeof input === "object" && input !== null && !Array.isArray(input) && Object.keys(input).length === 0;
}

function isPrimaryVerifierSubmitAccepted(input: unknown, candidate: CandidateFinding): input is SubmitVerificationVerdict {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return false;
  }
  const verdict = input as Partial<SubmitVerificationVerdict>;
  try {
    expandVerifierRevision(candidate, input as SubmitVerificationVerdict);
  } catch {
    return false;
  }
  const sharedFieldsValid = typeof verdict.reason === "string" && verdict.reason.length > 0 &&
    typeof verdict.requiredEvidencePresent === "boolean" &&
    (verdict.falsePositiveRisk === "low" || verdict.falsePositiveRisk === "medium" || verdict.falsePositiveRisk === "high");
  if (!sharedFieldsValid) {
    return false;
  }
  if (verdict.verdict === "keep" || verdict.verdict === "reject") {
    return true;
  }
  return verdict.verdict === "revise" && (verdict.finalFinding != null || verdict.findingUpdates != null || verdict.revisedAnchor != null);
}

function sanitizeVerifierSchemaError(error: string): string {
  return clampVerifierDiagnostic(
    error
      .replace(/<\s*parameter\b[^>]*>[\s\S]*?<\s*\/\s*parameter\s*>/giu, "[xml-parameter-block]")
      .replace(/&lt;\s*parameter\b[\s\S]*?&lt;\s*\/\s*parameter\s*&gt;/giu, "[xml-parameter-block]")
      .replace(/<[^>]{1,200}>/gu, "[xml-like-tag]")
  );
}

function clampVerifierDiagnostic(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
}

function safeStringify(input: unknown): string {
  try {
    return JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
}

function revisedFinding(
  original: CandidateFinding,
  submitted: SubmitVerificationVerdict["finalFinding"],
  diff: UnifiedDiff | undefined
): CandidateFinding | undefined {
  if (!submitted) {
    return undefined;
  }
  const submittedAnchor = validateAnchorForDiff(submitted.anchor, diff);
  const originalAnchor = validateAnchorForDiff(original.anchor, diff);
  const anchor = submittedAnchor ?? originalAnchor;
  // Anchor provenance survives revision: a verifier-supplied anchor is
  // "verifier_revised"; a retained original anchor keeps its source so a
  // gate-only representative anchor cannot slip past the composition
  // withhold by being laundered through a wording revision (plan 76).
  const anchorSource: CandidateFinding["anchorSource"] = submittedAnchor !== undefined
    ? "verifier_revised"
    : anchor !== undefined
      ? original.anchorSource
      : undefined;
  const severity = applySeverityPolicy(submitted.severity, submitted.behaviorChange);
  // A revise that leaves the already-capped severity unchanged keeps the
  // Stage 7 pre-cap guarantee; a severity the verifier changes replaces it.
  const retainedCap = severity.severityBeforeCap === undefined && severity.severity === original.severity
    ? original.severityBeforeCap
    : undefined;
  const revised: CandidateFinding = {
    id: original.id,
    title: submitted.title,
    ...severity,
    ...(retainedCap !== undefined ? { severityBeforeCap: retainedCap } : {}),
    confidence: submitted.confidence,
    path: anchor !== undefined ? pathFromAnchor(anchor, original.path) : original.path,
    changedLine: anchor !== undefined,
    category: submitted.category,
    evidence: submitted.evidence,
    failureMode: submitted.failureMode,
    whyThisMatters: submitted.whyThisMatters,
    verification: submitted.verification,
    ...(submitted.behaviorChange !== undefined ? { behaviorChange: submitted.behaviorChange } : {}),
    ...(submitted.intentEvidence !== undefined ? { intentEvidence: submitted.intentEvidence } : {}),
    producedBy: original.producedBy,
    // Host-owned provenance is trusted metadata, not a revisable field.
    ...(original.provenance !== undefined ? { provenance: original.provenance } : {}),
    ...(original.clusterId !== undefined ? { clusterId: original.clusterId } : {}),
    ...(original.duplicateOf !== undefined ? { duplicateOf: original.duplicateOf } : {})
  };
  if (anchor !== undefined) {
    revised.anchor = anchor;
  }
  if (anchorSource !== undefined) {
    revised.anchorSource = anchorSource;
  }
  if (original.locationResolution !== undefined) {
    revised.locationResolution = original.locationResolution;
  }
  if (original.modelAnchorSubmitted !== undefined) {
    revised.modelAnchorSubmitted = original.modelAnchorSubmitted;
  }
  if (submitted.suggestedFix !== undefined) {
    revised.suggestedFix = submitted.suggestedFix;
  }
  if (submitted.suggestedTest !== undefined) {
    revised.suggestedTest = submitted.suggestedTest;
  }
  return revised;
}

function pathFromAnchor(anchor: CandidateFinding["anchor"], fallbackPath: string): string {
  if (!anchor) {
    return fallbackPath;
  }
  return anchor.path;
}

function gateCandidate(candidate: CandidateFinding, config: CodegenieConfig): CandidateGateDecision {
  const facts = candidateGateFacts(candidate);
  if (!facts.hasChangedCode) {
    return { outcome: "suppress", reason: "missing_evidence", facts };
  }
  if (!facts.hasFailureMode) {
    return { outcome: "suppress", reason: "missing_failure_mode", facts };
  }
  if (!belowConfidence(candidate.confidence, config.review.minConfidence)) {
    return { outcome: "schedule", reason: "meets_confidence_threshold", lane: "standard", facts };
  }
  if (candidate.severity === "critical" || candidate.severity === "high") {
    return { outcome: "schedule", reason: "high_impact_below_confidence_threshold", lane: "standard", facts };
  }
  if (candidate.confidence === "low" && isEvidenceBackedLowConfidenceCandidate(facts)) {
    return { outcome: "schedule", reason: "low_confidence_evidence_backed", lane: "evidence_resolution", facts };
  }
  return { outcome: "suppress", reason: lowConfidenceGateReason(facts), facts };
}

function candidateGateFacts(candidate: CandidateFinding): VerificationGateFacts {
  const relatedEvidenceCount = (candidate.evidence.relatedCode ?? []).filter((entry) =>
    entry.path.trim().length > 0 &&
    entry.lines.trim().length > 0 &&
    entry.whyRelevant.trim().length > 0
  ).length;
  const failureMode = candidate.failureMode.trim();
  const validAnchorPresent = candidate.changedLine === true && candidate.anchor !== undefined;
  return {
    severity: candidate.severity,
    confidence: candidate.confidence,
    category: candidate.category,
    changedLine: validAnchorPresent,
    hasChangedCode: candidate.evidence.changedCode.trim().length > 0,
    hasFailureMode: failureMode.length > 0,
    failureModeConcrete: failureMode.length >= 24,
    relatedEvidenceCount,
    modelAnchorSubmitted: candidate.modelAnchorSubmitted === true,
    modelAnchorValid: candidate.anchorSource === "model" && candidate.locationResolution?.status !== "clarified",
    validAnchorPresent,
    ...(candidate.anchorSource !== undefined ? { anchorSource: candidate.anchorSource } : {})
  };
}

function isEvidenceBackedLowConfidenceCandidate(facts: VerificationGateFacts): boolean {
  return facts.hasChangedCode &&
    facts.hasFailureMode &&
    facts.failureModeConcrete &&
    facts.relatedEvidenceCount > 0 &&
    (facts.category === "logic_bug" || facts.category === "correctness" || facts.category === "security");
}

function lowConfidenceGateReason(facts: VerificationGateFacts): string {
  if (facts.confidence !== "low") {
    return "below_min_confidence";
  }
  if (!(facts.category === "logic_bug" || facts.category === "correctness" || facts.category === "security")) {
    return "low_confidence_unsupported_category";
  }
  if (facts.relatedEvidenceCount === 0) {
    return "low_confidence_no_related_evidence";
  }
  if (!facts.failureModeConcrete) {
    return "low_confidence_weak_failure_mode";
  }
  return "low_confidence";
}

function belowConfidence(actual: CandidateFinding["confidence"], minimum: CandidateFinding["confidence"]): boolean {
  return confidenceRank(actual) > confidenceRank(minimum);
}

function candidateCount(results: PacketReviewResult[]): number {
  return results.reduce((sum, result) => sum + result.findings.length, 0);
}

function orderVerifierRepresentatives(candidates: CandidateFinding[]): CandidateFinding[] {
  return [...candidates].sort((a, b) =>
    severityRank(a.severity) - severityRank(b.severity) ||
    changedLineRank(a) - changedLineRank(b) ||
    confidenceRank(a.confidence) - confidenceRank(b.confidence) ||
    a.id.localeCompare(b.id)
  );
}

function changedLineRank(candidate: CandidateFinding): number {
  return candidate.changedLine && candidate.anchor !== undefined ? 0 : 1;
}

function scheduleVerifierRepresentatives(
  candidates: CandidateFinding[],
  packetsById: Map<string, ReviewPacket>,
  opts: VerifyOptions,
  telemetry: TelemetryRecorder,
  verificationLaneByCandidateId: Map<string, VerificationLane>,
  reviewConfig: Pick<CodegenieConfig["review"], "budgetBoost" | "concurrency">
): {
  scheduled: CandidateFinding[];
  budgetLimited: CandidateFinding[];
  laneLimited: CandidateFinding[];
  reservations: Map<string, VerifierReservation>;
  usesHeldReservations: boolean;
  evidenceResolutionScheduled: number;
} {
  const reservations = new Map<string, VerifierReservation>();
  const scheduled: CandidateFinding[] = [];
  const budgetLimited: CandidateFinding[] = [];
  const laneLimited: CandidateFinding[] = [];
  const canHoldReservations = opts.reserve !== undefined && opts.releaseReservation !== undefined;
  const standardCandidates = candidates.filter((candidate) => verificationLaneByCandidateId.get(candidate.id) !== "evidence_resolution");
  const evidenceResolutionCandidates = candidates.filter((candidate) => verificationLaneByCandidateId.get(candidate.id) === "evidence_resolution");
  const evidenceResolutionLaneMax = scaleBudgetValue(EVIDENCE_RESOLUTION_LANE_MAX, reviewConfig.budgetBoost);
  const evidenceResolutionScheduledCandidates = evidenceResolutionCandidates.slice(0, evidenceResolutionLaneMax);
  laneLimited.push(...evidenceResolutionCandidates.slice(evidenceResolutionLaneMax));

  for (const candidate of [...standardCandidates, ...evidenceResolutionScheduledCandidates]) {
    if (budgetLimited.length > 0) {
      budgetLimited.push(candidate);
      continue;
    }
    if (canHoldReservations) {
      const reservation: VerifierReservation = {
        candidateId: candidate.id,
        estimatedTokens: estimateVerifierReservationTokens(candidate, packetsById.get(candidate.producedBy.packetId)),
        estimatedModelCalls: VERIFIER_EXPECTED_CALLS_PER_CANDIDATE,
        released: false
      };
      if (opts.reserve?.(9, reservation.estimatedTokens, reservation.estimatedModelCalls) === "exhausted") {
        budgetLimited.push(candidate);
        continue;
      }
      reservations.set(candidate.id, reservation);
    }
    scheduled.push(candidate);
  }

  const usesHeldReservations = canHoldReservations && reservations.size > 0;
  telemetry.event({
    stage: 9,
    level: budgetLimited.length > 0 ? "warn" : "info",
    message: "verification_scheduling",
    data: {
      concurrency: reviewConfig.concurrency,
      usesHeldReservations,
      expectedCallsPerCandidate: VERIFIER_EXPECTED_CALLS_PER_CANDIDATE,
      evidenceResolutionLaneMax,
      orderedCandidateIds: candidates.map((candidate) => candidate.id),
      scheduledCandidateIds: scheduled.map((candidate) => candidate.id),
      budgetLimitedCandidateIds: budgetLimited.map((candidate) => candidate.id),
      evidenceResolutionCandidateIds: evidenceResolutionCandidates.map((candidate) => candidate.id),
      evidenceResolutionScheduledCandidateIds: scheduled
        .filter((candidate) => verificationLaneByCandidateId.get(candidate.id) === "evidence_resolution")
        .map((candidate) => candidate.id),
      evidenceResolutionLaneLimitedCandidateIds: laneLimited.map((candidate) => candidate.id),
      priorities: candidates.map((candidate) => ({
        candidateId: candidate.id,
        severity: candidate.severity,
        confidence: candidate.confidence,
        changedLine: candidate.changedLine === true && candidate.anchor !== undefined,
        verificationLane: verificationLaneByCandidateId.get(candidate.id) ?? "standard"
      }))
    }
  });

  return {
    scheduled,
    budgetLimited,
    laneLimited,
    reservations,
    usesHeldReservations,
    evidenceResolutionScheduled: scheduled.filter((candidate) => verificationLaneByCandidateId.get(candidate.id) === "evidence_resolution").length
  };
}

function releaseVerifierReservations(reservations: Map<string, VerifierReservation>, opts: VerifyOptions): void {
  for (const reservation of reservations.values()) {
    releaseVerifierReservation(reservation, opts);
  }
}

function releaseVerifierReservation(reservation: VerifierReservation | undefined, opts: VerifyOptions): void {
  if (!reservation || reservation.released) {
    return;
  }
  reservation.released = true;
  opts.releaseReservation?.(9, reservation.estimatedTokens, reservation.estimatedModelCalls);
}

function estimateVerifierReservationTokens(candidate: CandidateFinding, packet: ReviewPacket | undefined): number {
  const hunkText = packet?.hunks.map((hunk) => hunk.contentWithLineNumbers).join("\n\n") ?? "";
  const rawChars = JSON.stringify(candidate).length + (packet?.contextText.length ?? 0) + hunkText.length;
  return VERIFIER_BASE_TOKEN_ESTIMATE + Math.ceil(rawChars / 4);
}

function verdictCounts(verdicts: VerificationVerdict[]): { accept: number; revise: number; reject: number; incomplete: number } {
  return {
    accept: verdicts.filter((verdict) => verdict.verdict === "keep").length,
    revise: verdicts.filter((verdict) => verdict.verdict === "revise").length,
    reject: verdicts.filter((verdict) => verdict.verdict === "reject" && verdict.verificationIncomplete !== true).length,
    incomplete: verdicts.filter((verdict) => verdict.verificationIncomplete === true).length
  };
}

function evidenceResolutionVerdictCounts(
  verdicts: VerificationVerdict[],
  verificationLaneByCandidateId: Map<string, VerificationLane>
): { kept: number; rejected: number; incomplete: number } {
  const evidenceVerdicts = verdicts.filter((verdict) => verificationLaneByCandidateId.get(verdict.candidateId) === "evidence_resolution");
  return {
    kept: evidenceVerdicts.filter((verdict) => verdict.verificationIncomplete !== true && verdict.verdict !== "reject").length,
    rejected: evidenceVerdicts.filter((verdict) => verdict.verificationIncomplete !== true && verdict.verdict === "reject").length,
    incomplete: evidenceVerdicts.filter((verdict) => verdict.verificationIncomplete === true).length
  };
}

function candidateRecordMeta(
  candidateId: string,
  verificationLaneByCandidateId: Map<string, VerificationLane>,
  gateReasonByCandidateId: Map<string, string>,
  gateFactsByCandidateId: Map<string, VerificationGateFacts>
): Partial<Extract<VerificationRecord, { verdict: VerificationVerdict }>> {
  const verificationLane = verificationLaneByCandidateId.get(candidateId);
  const gateReason = gateReasonByCandidateId.get(candidateId);
  const gateFacts = gateFactsByCandidateId.get(candidateId);
  return {
    ...(verificationLane !== undefined ? { verificationLane } : {}),
    ...(verificationLane !== undefined ? { gateDecision: verificationLane === "evidence_resolution" ? "scheduled_for_evidence_resolution" : "scheduled" } : {}),
    ...(gateReason !== undefined ? { gateReason } : {}),
    ...(gateFacts !== undefined ? { gateFacts } : {})
  };
}

function attachCandidateProvenance(
  records: VerificationRecord[],
  candidateProvenanceById: Map<string, CandidateFinding["provenance"]>
): VerificationRecord[] {
  return records.map((record) => {
    const provenance = candidateProvenanceById.get(record.candidateId);
    return provenance !== undefined ? { ...record, candidateProvenance: provenance } : record;
  });
}

function promotedVerificationCounts(
  candidates: CandidateFinding[],
  records: VerificationRecord[],
  verdicts: VerificationVerdict[]
): {
  promotedCandidates: number;
  promotedGateRejected: number;
  promotedVerificationScheduled: number;
  promotedVerificationKept: number;
  promotedVerificationRejected: number;
  promotedVerificationIncomplete: number;
  promotedVerificationLaneLimited: number;
} {
  const promotedIds = new Set(
    candidates
      .filter((candidate) => candidate.provenance?.source === "uncertainty_promotion")
      .map((candidate) => candidate.id)
  );
  const promotedVerdicts = verdicts.filter((verdict) => promotedIds.has(verdict.candidateId));
  const promotedRecords = records.filter((record) => promotedIds.has(record.candidateId));
  return {
    promotedCandidates: promotedIds.size,
    promotedGateRejected: promotedRecords.filter((record) =>
      record.gate === "suppressed" &&
      record.gateDecision === "suppressed"
    ).length,
    promotedVerificationScheduled: promotedVerdicts.length,
    promotedVerificationKept: promotedVerdicts.filter((verdict) => verdict.verificationIncomplete !== true && verdict.verdict !== "reject").length,
    promotedVerificationRejected: promotedVerdicts.filter((verdict) => verdict.verificationIncomplete !== true && verdict.verdict === "reject").length,
    promotedVerificationIncomplete: promotedVerdicts.filter((verdict) => verdict.verificationIncomplete === true).length,
    promotedVerificationLaneLimited: promotedRecords.filter((record) =>
      record.gateReason === "low_confidence_evidence_resolution_lane_limit"
    ).length
  };
}

function laneLimitedVerificationRecords(
  representative: CandidateFinding,
  duplicatesByRepresentative: Map<string, CandidateFinding[]>,
  verificationLaneByCandidateId: Map<string, VerificationLane>,
  gateFactsByCandidateId: Map<string, VerificationGateFacts>
): VerificationRecord[] {
  const records: VerificationRecord[] = [laneLimitedVerificationRecord(representative, verificationLaneByCandidateId, gateFactsByCandidateId)];
  records.push(...(duplicatesByRepresentative.get(representative.id) ?? []).map((duplicate) => ({
    ...laneLimitedVerificationRecord(duplicate, verificationLaneByCandidateId, gateFactsByCandidateId),
    duplicateOf: representative.id,
    clusterId: duplicate.clusterId ?? representative.id
  })));
  return records;
}

function laneLimitedVerificationRecord(
  candidate: CandidateFinding,
  verificationLaneByCandidateId: Map<string, VerificationLane>,
  gateFactsByCandidateId: Map<string, VerificationGateFacts>
): VerificationRecord {
  const gateFacts = gateFactsByCandidateId.get(candidate.id);
  return {
    candidateId: candidate.id,
    gate: "suppressed",
    gateDecision: "scheduled_for_evidence_resolution",
    gateReason: "low_confidence_evidence_resolution_lane_limit",
    verificationLane: verificationLaneByCandidateId.get(candidate.id) ?? "evidence_resolution",
    ...(gateFacts !== undefined ? { gateFacts } : {})
  };
}

function summarizeWorkerOutcomes(
  outcomes: Array<{ outcome: string; attempts: number; error?: unknown; value?: VerificationVerdict }>,
  opts: {
    budgetLimited: number;
    runtimeStats: VerificationRuntimeStats;
  }
): {
  scheduled: number;
  started: number;
  completed: number;
  failed: number;
  retried: number;
  timedOut: number;
  schemaInvalid: number;
  repairAttempted: number;
  repairSucceeded: number;
  repairFailed: number;
  notDispatched: number;
  budgetLimited: number;
} {
  return {
    scheduled: outcomes.length + opts.budgetLimited,
    started: outcomes.filter((outcome) => outcome.attempts > 0).length,
    completed: outcomes.filter((outcome) => outcome.outcome === "completed").length,
    failed: outcomes.filter((outcome) => outcome.outcome === "failed" || outcome.outcome === "cancelled" || outcome.outcome === "not_dispatched").length,
    retried: outcomes.filter((outcome) => outcome.attempts > 1).length,
    timedOut: outcomes.filter((outcome) => outcome.outcome === "timed_out").length,
    schemaInvalid: opts.runtimeStats.schemaInvalid + outcomes.filter((outcome) => isSchemaInvalidError(outcome.error)).length,
    repairAttempted: opts.runtimeStats.repairAttempted,
    repairSucceeded: opts.runtimeStats.repairSucceeded,
    repairFailed: opts.runtimeStats.repairFailed,
    notDispatched: outcomes.filter((outcome) => outcome.outcome === "not_dispatched").length,
    budgetLimited: opts.budgetLimited
  };
}

function incompleteVerificationVerdict(candidateId: string, reason: string): VerificationVerdict {
  return {
    candidateId,
    verdict: "incomplete",
    reason: `verification incomplete: ${reason}`,
    requiredEvidencePresent: false,
    falsePositiveRisk: "high",
    verificationIncomplete: true
  };
}

function incompleteSubmittedVerdict(reason: string): SubmitVerificationVerdict {
  return {
    verdict: "reject",
    reason: `verification incomplete: ${reason}`,
    requiredEvidencePresent: false,
    falsePositiveRisk: "high"
  };
}

function verificationRecordMeta(
  verdict: VerificationVerdict,
  error?: unknown
): Partial<Extract<VerificationRecord, { verdict: VerificationVerdict }>> {
  if (verdict.verificationIncomplete !== true) {
    return { verificationStatus: "completed" };
  }
  // errorCode must state why verification is incomplete, not the transport
  // error class the loss surfaced through (plan 85): a budget-starved or
  // timed-out verification is not an "llm_call_failed".
  const reasonLabel = incompleteReasonLabel(verdict.reason);
  const code = reasonLabel === "budget_limited" || reasonLabel === "worker_timed_out" || reasonLabel === "not_dispatched"
    ? reasonLabel
    : errorCode(error);
  return {
    verificationStatus: "incomplete",
    incompleteReason: reasonLabel,
    ...(code !== undefined ? { errorCode: code } : {})
  };
}

function verifierOutcomeReason(outcome: { outcome: string; error?: unknown }): string {
  if (isSchemaInvalidError(outcome.error)) {
    return `schema_invalid: ${verifierErrorSummary(outcome.error)}`;
  }
  if (isBudgetExhaustedWorkerError(outcome.error) || outcome.outcome === "not_dispatched") {
    return `${outcome.outcome} due to budget limit`;
  }
  if (outcome.error !== undefined) {
    return `${outcome.outcome}: ${verifierErrorSummary(outcome.error)}`;
  }
  return outcome.outcome;
}

function incompleteReasonLabel(reason: string): string {
  if (reason.includes("budget_limited") || reason.includes("budget limit")) {
    return "budget_limited";
  }
  if (reason.includes("timed_out") || reason.includes("timed out")) {
    return "worker_timed_out";
  }
  if (reason.includes("schema_invalid")) {
    return "schema_invalid";
  }
  if (reason.includes("not_dispatched")) {
    return "not_dispatched";
  }
  return "verifier_incomplete";
}

function isSchemaInvalidError(error: unknown): boolean {
  return isCodegenieError(error) && error.code === "llm_schema_invalid";
}

function isNonEmptyPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0;
}

function isBudgetExhaustedWorkerError(error: unknown): boolean {
  return isCodegenieError(error) && (error.code === "budget_exhausted" || error.context?.reason === "budget_exhausted");
}

function errorCode(error: unknown): string | undefined {
  return isCodegenieError(error) ? error.code : undefined;
}

function verifierErrorSummary(error: unknown): string {
  if (isCodegenieError(error)) {
    return error.context?.error !== undefined ? String(error.context.error) : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function clusterCandidates(
  candidates: CandidateFinding[],
  telemetry: TelemetryRecorder
): {
  all: CandidateFinding[];
  representatives: CandidateFinding[];
  duplicatesByRepresentative: Map<string, CandidateFinding[]>;
  duplicateCount: number;
} {
  const clusters: CandidateFinding[][] = [];
  for (const candidate of candidates) {
    const cluster = clusters.find((members) => isExactDuplicateCandidate(candidate, members[0]));
    if (cluster) {
      cluster.push(candidate);
    } else {
      clusters.push([candidate]);
    }
  }

  const all: CandidateFinding[] = [];
  const representatives: CandidateFinding[] = [];
  const duplicatesByRepresentative = new Map<string, CandidateFinding[]>();

  for (const cluster of clusters) {
    const representative = verifierRepresentative(cluster);
    const duplicates = cluster
      .filter((candidate) => candidate.id !== representative.id)
      .map((candidate) => ({
        ...candidate,
        clusterId: representative.id,
        duplicateOf: representative.id
      }));
    const clusteredRepresentative = cluster.length > 1
      ? withSiblingEvidence({ ...representative, clusterId: representative.id }, duplicates)
      : representative;
    representatives.push(clusteredRepresentative);
    all.push(clusteredRepresentative, ...duplicates);
    if (duplicates.length > 0) {
      duplicatesByRepresentative.set(representative.id, duplicates);
      telemetry.event({
        stage: 9,
        level: "info",
        message: "verification_candidates_clustered",
        data: {
          representativeId: representative.id,
          duplicateIds: duplicates.map((candidate) => candidate.id),
          clusterSize: cluster.length,
          rule: "exact_text",
          skippedVerificationCandidates: duplicates.length,
          paths: [...new Set(cluster.map((candidate) => candidate.path))].sort()
        }
      });
    }
  }

  const duplicateCount = all.length - representatives.length;
  telemetry.event({
    stage: 9,
    level: "info",
    message: "verification_candidate_clustering",
    data: {
      candidates: candidates.length,
      representatives: representatives.length,
      clusters: clusters.length,
      duplicateCandidates: duplicateCount,
      clusteredGroups: [...duplicatesByRepresentative.entries()].map(([representativeId, duplicates]) => ({
        representativeId,
        duplicateIds: duplicates.map((candidate) => candidate.id),
        clusterSize: duplicates.length + 1
      }))
    }
  });

  return { all, representatives, duplicatesByRepresentative, duplicateCount };
}

// Pre-clustering is a scheduling optimization for identical copies only
// (plan 87, functional_spec:563): two candidates share a verdict iff they
// are exact duplicates. No text similarity, no scope/symbol inference, no
// cross-category bridging — a shared verdict a candidate did not earn is a
// silent correlated kill (fable bug 2).
function isExactDuplicateCandidate(a: CandidateFinding, b: CandidateFinding | undefined): boolean {
  if (!b) {
    return false;
  }
  if (a.category !== b.category || a.path !== b.path) {
    return false;
  }
  const aAnchor = locationTrustedAnchor(a);
  const bAnchor = locationTrustedAnchor(b);
  if (aAnchor !== undefined && bAnchor !== undefined) {
    if (aAnchor.hunkId !== bAnchor.hunkId) {
      return false;
    }
  } else if (aAnchor === undefined && bAnchor === undefined) {
    const aCode = normalizeCode(a.evidence.changedCode);
    if (aCode.length === 0 || aCode !== normalizeCode(b.evidence.changedCode)) {
      return false;
    }
  } else {
    return false;
  }
  return exactTextKey(a.title) === exactTextKey(b.title) &&
    exactTextKey(a.failureMode) === exactTextKey(b.failureMode);
}

// Lowercase, strip punctuation, collapse whitespace — equality only, by
// design. Fingerprint equality (plan 83) was considered and rejected as the
// primary rule: fingerprints are deliberately wording-free (path + location
// + category + lens), so two DIFFERENT findings on the same hunk would
// collide — the exact failure mode this plan removes.
function exactTextKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function withSiblingEvidence(representative: CandidateFinding, duplicates: CandidateFinding[]): CandidateFinding {
  const relatedCode = dedupeRelatedCode([
    ...(representative.evidence.relatedCode ?? []),
    ...duplicates.flatMap((duplicate): RelatedCodeEvidence[] => [
      {
        path: duplicate.path,
        lines: truncateEvidenceLines(duplicate.evidence.changedCode),
        whyRelevant: `Duplicate candidate ${duplicate.id} reported the same root issue: ${truncateReason(duplicate.failureMode)}`
      },
      ...(duplicate.evidence.relatedCode ?? [])
    ])
  ]).slice(0, 10);
  return {
    ...representative,
    evidence: {
      ...representative.evidence,
      ...(relatedCode.length > 0 ? { relatedCode } : {})
    }
  };
}

function dedupeRelatedCode(entries: RelatedCodeEvidence[]): RelatedCodeEvidence[] {
  const seen = new Set<string>();
  const deduped: RelatedCodeEvidence[] = [];
  for (const entry of entries) {
    const key = `${entry.path}\n${normalizeCode(entry.lines)}\n${normalize(entry.whyRelevant)}`;
    if (seen.has(key) || entry.lines.trim().length === 0) {
      continue;
    }
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}


// A representative gate anchor is not a location claim (plan 76): distinct
// findings from the same packet all receive its first changed line, so
// treating it as identity would merge them as duplicates.
function locationTrustedAnchor(candidate: CandidateFinding): CandidateFinding["anchor"] {
  return candidate.anchorSource === "backfill_packet_representative" ? undefined : candidate.anchor;
}














function truncateEvidenceLines(lines: string): string {
  const trimmed = lines.trim();
  return trimmed.length <= 4000 ? trimmed : `${trimmed.slice(0, 3997)}...`;
}

function truncateReason(reason: string): string {
  const trimmed = reason.trim().replace(/\s+/gu, " ");
  return trimmed.length <= 240 ? trimmed : `${trimmed.slice(0, 237)}...`;
}

function verifierRepresentative(candidates: CandidateFinding[]): CandidateFinding {
  const first = [...candidates].sort((a, b) =>
    severityRank(a.severity) - severityRank(b.severity) ||
    confidenceRank(a.confidence) - confidenceRank(b.confidence) ||
    a.id.localeCompare(b.id)
  )[0];
  if (!first) {
    throw new Error("cannot choose representative from empty verification cluster");
  }
  return first;
}

function severityRank(severity: CandidateFinding["severity"]): number {
  return { critical: 0, high: 1, medium: 2, low: 3 }[severity];
}

function confidenceRank(confidence: CandidateFinding["confidence"]): number {
  return { high: 0, medium: 1, low: 2 }[confidence];
}

function normalize(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9_./:-]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function normalizeCode(input: string): string {
  return input.trim().replace(/\s+/gu, " ");
}
