import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { validateToolCall } from "./helpers/pi-validation.js";
import { authorizationComposition } from "./fixtures/composition/authorization-review.js";
import type { Tool } from "@earendil-works/pi-ai";
function validateWithSchema(schema: Tool["parameters"], value: unknown) {
  return validateToolCall([{ name: "submit", description: "fixture", parameters: schema }], { type: "toolCall", id: "fixture", name: "submit", arguments: value as Record<string, unknown> });
}
import { contractReview, contractComposition as proposal } from "./fixtures/composition/contract-review.js";
import { composePresentation, compositionAttributionDiagnostics, compositionSources, renderRetainedComposition, validateCompositionSubmission, type CompositionSection } from "../src/pipeline/composition-content.js";
import { composerSubmissionSchema, dedupeRankAndComposeReview } from "../src/pipeline/composer.js";
import { verifyFindings } from "../src/pipeline/verifier.js";
import { parseDiff } from "../src/git/diff-parser.js";
import { defaultConfig } from "../src/config/schema.js";
import { nullTelemetry } from "./helpers/git.js";
import type { LlmRunner, LlmStructuredRequest } from "../src/llm/llm-runner.js";
import type { CandidateFinding, PacketReviewResult, RepositoryTools, RepositoryToolsHost, ReviewPacket, ReviewPlan } from "../src/types.js";
import { assessFinalSuggestions } from "../src/pipeline/suggestion-assessment.js";
import { SubmitCompositionSchema, SubmitVerificationVerdictSchema } from "../src/llm/schemas.js";
import { cleanupSubmitShape, submissionIssues } from "../src/llm/submit-preservation.js";
import { createPromptBuilder } from "../src/skills/prompt-builder.js";
import type { LensRegistry } from "../src/skills/lens-registry.js";
import type { RunCoverageStatus } from "../src/types.js";


describe("contract-aware concise composition", () => {
  it("accepts a supported test-file fix in Test without changing its source kind", () => {
    const finding = contractReview()[1]!;
    finding.path = "internal/example_test.go";
    const sources = compositionSources([finding]);
    const fix = sources.find(source => source.id === finding.id + "/suggestedFix")!;
    const sections: CompositionSection[] = [
      { kind: "impact", text: finding.failureMode, sourceRefs: sources.filter(source => source.kind === "impact").map(source => source.id) },
      { kind: "verification", text: finding.verification, sourceRefs: sources.filter(source => source.kind === "verification").map(source => source.id) },
      { kind: "test", text: finding.suggestedFix!, sourceRefs: [fix.id] }
    ];
    const evidence = sources.filter(source => source.kind === "evidence").map(source => source.id);
    const presentation = { retainedSourceRefs: sources.filter(source => source.kind === "test").map(source => source.id) };
    expect(fix.kind).toBe("fix");
    expect(JSON.stringify(fix)).not.toContain("testFileFix");
    expect(() => validateCompositionSubmission({ composedFindings: [{ findingIds: [finding.id], sections, evidenceRefs: evidence, ...presentation }] }, [finding])).not.toThrow();
    expect(composePresentation([finding], sections, evidence, undefined, presentation).body).toContain("**Suggested test:** " + finding.suggestedFix);

    for (const [category, path] of [["correctness", "internal/example_test.go"], ["testing", "docs/gate.py"]] as const) {
      const other = { ...finding, category, path };
      expect(() => validateCompositionSubmission({ composedFindings: [{ findingIds: [other.id], sections, evidenceRefs: evidence, ...presentation }] }, [other])).toThrow(/wrong_section/);
    }
    const inverted = structuredClone(sections);
    inverted[2] = { kind: "fix", text: finding.suggestedTest!, sourceRefs: [finding.id + "/suggestedTest"] };
    expect(compositionAttributionDiagnostics(sources, inverted, evidence, { retainedSourceRefs: [fix.id] }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: "wrong_section", reference: finding.id + "/suggestedTest" })]));
    finding.suggestionAssessments!.suggestedFix!.status = "unverified";
    const diagnostics = compositionAttributionDiagnostics(compositionSources([finding]), sections, evidence, presentation);
    expect(diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "unsupported_suggestion", reference: fix.id })]));
    expect(diagnostics).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "wrong_section", reference: fix.id })]));
  });

  it("preserves the pre-change fallback bytes for a testing finding in a test file", () => {
    const finding = authorizationComposition().findings[0]!;
    finding.category = "testing";
    finding.path = "documents_test.go";
    const before = readFileSync(new URL("./fixtures/composition/test-file-fallback.txt", import.meta.url), "utf8");
    expect(renderRetainedComposition([finding])).toBe(before);
  });

  it("pins the p10.29 composer prompt bytes for a test-file finding", () => {
    const finding = authorizationComposition().findings[0]!;
    finding.category = "testing";
    finding.path = "documents_test.go";
    const { id, title, severity, confidence, category, path, anchor, behaviorChange, intentEvidence } = finding;
    const groupedFindingsJson = JSON.stringify([{ fingerprint: "test", representativeId: id,
      findings: [{ id, title, severity, confidence, category, path, anchor, behaviorChange, intentEvidence }],
      sourceComponents: compositionSources([finding]) }], null, 2);
    const coverage = { totalHunks: 1, reviewedHunks: 1, skippedHunks: 0, failedHunks: 0, partial: false, reasons: [] } as unknown as RunCoverageStatus;
    const prompt = createPromptBuilder({} as LensRegistry).buildComposerPrompt({ groupedFindingsJson, intent: "Review", coverage });
    expect(prompt.templateVersion).toBe("p10.29");
    expect(prompt.prompt).toContain("Each finding must directly share a supplied group with the destination, or have a valid inline anchor overlapping its valid inline anchor in the same file and on the same diff side. Verified duplicate IDs are restored automatically.");
    expect(prompt.prompt).toContain("Without direct membership, separate missing anchors, different files or sides and disjoint ranges.");
    expect(prompt.prompt).toContain("Separate different contracts and independent corrections.");
    expect(prompt.prompt).not.toContain("even at different helper/caller lines or inline/summary-only locations");
    expect(createHash("sha256").update(prompt.prompt).digest("hex")).toMatchInlineSnapshot(`"ea2b0e9be25b8828874ca02d05a8c88df48cd0fbeba6aa83a1786a7dcb26ab50"`);
  });

  it("uses each source owner's category and path in a mixed finding group", () => {
    const findings = contractReview();
    findings[1]!.path = "tests/example.test.ts";
    const sources = compositionSources(findings);
    const sections: CompositionSection[] = [{ kind: "test", text: "Exercise the condition.", sourceRefs: ["rounding/suggestedFix", "boundary-tests/suggestedFix"] }];
    const diagnostics = compositionAttributionDiagnostics(sources, sections, [], {});
    expect(diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "wrong_section", reference: "rounding/suggestedFix" })]));
    expect(diagnostics).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "wrong_section", reference: "boundary-tests/suggestedFix" })]));
  });
  it("publishes the corrected conclusion and supported remedy without the original assessments appendix", () => {
    const { findings, sections, evidenceRefs, presentation } = proposal();
    findings[1]!.severity = "medium";
    const { body, metrics } = composePresentation(findings, sections, evidenceRefs, undefined, presentation);
    expect(body).toContain(findings[1]!.verification);
    expect(body).not.toContain(findings[0]!.verification);
    expect(body).not.toContain(findings[0]!.suggestedFix);
    expect(body).not.toContain(findings[0]!.suggestedTest);
    expect(body).toContain("**Suggested fix:** Round");
    expect(body).toContain("Regression-test guidance remains unverified");
    expect(body).not.toContain(findings[1]!.suggestedTest);
    expect(body).toContain("size of the loss depends");
    expect(body).not.toContain("Original assessments and supporting evidence");
    expect(body).not.toContain("**superseded:**");
    for (const source of compositionSources(findings)) expect(body).not.toContain(source.id);
    expect(metrics.accountedSourceComponents).toBe(compositionSources(findings).length);
    expect(metrics.primaryEvidenceComponents).toBe(1);
    expect(metrics.provenanceWords).toBe(0);
    expect(metrics.semanticPreservation).toBe("not_machine_proven");
  });

  it("requires full accounting independently of evidence prominence and reconciliation", () => {
    const { findings, sections, evidenceRefs, presentation } = proposal();
    const render = () => composePresentation(findings, sections, evidenceRefs, undefined, presentation);
    evidenceRefs.pop();
    expect(render).toThrow(/missing_source/);
    presentation.retainedSourceRefs!.push("boundary-tests/evidence/relatedCode/1");
    expect(render).not.toThrow();
    presentation.primaryEvidenceRefs = ["boundary-tests/evidence/relatedCode/1"];
    expect(render).toThrow(/accounted evidence/);
  });

  it("rejects incompatible endorsements, duplicate sections and unsupported supersessions", () => {
    const { findings, sections, evidenceRefs, presentation } = proposal();
    const render = () => composePresentation(findings, sections, evidenceRefs, undefined, presentation);
    sections.push({ kind: "fix", text: "Lower the guarantee", sourceRefs: ["rounding/suggestedFix"] });
    expect(render).toThrow(/unsupported_suggestion/);
    expect(render).toThrow(/Duplicate section/);
    sections.pop();
    presentation.reconciliations![0]!.supportingRefs = [];
    expect(render).toThrow(/requires supporting/);
    presentation.reconciliations![0]!.supportingRefs = ["invented"];
    expect(render).toThrow(/Invalid independent/);
  });

  it("keeps unresolved essential conditions visible and cannot supersede them", () => {
    const { findings, sections, evidenceRefs, presentation } = proposal();
    findings[0]!.proofAssessment = { status: "unresolved", evidence: "Caller reachability remains unknown.", assumptions: [{ question: "Can public callers reach this branch?", essential: true }] };
    const body = composePresentation(findings, sections, evidenceRefs, undefined, presentation).body;
    expect(body).toContain("Essential assumption: Can public callers reach this branch?");
    expect(body).toContain("Caller reachability remains unknown.");
    presentation.reconciliations![0]!.sourceRefs = ["rounding/proofAssessment"];
    expect(() => composePresentation(findings, sections, evidenceRefs, undefined, presentation)).toThrow(/cannot supersede/);
  });

  it("retains a defect when its remedy is incompatible in deterministic fallback", () => {
    const findings = contractReview();
    let accounted = 0;
    const body = renderRetainedComposition(findings, undefined, text => text, metrics => { accounted = metrics.accountedSourceComponents; });
    expect(accounted).toBe(compositionSources(findings).length);
    expect(body).toContain(findings[0]!.failureMode);
    expect(body).not.toContain(findings[0]!.suggestedFix);
    expect(body).toContain(findings[1]!.suggestedFix);
    expect(body).not.toContain("synthesis was unavailable");
  });

  it("contains model HTML and unclosed fences while preserving immutable originals", () => {
    const { findings, sections, evidenceRefs, presentation } = proposal();
    sections[0]!.text = "</details>\n<details><summary>Injected</summary>\n```go\nunclosed";
    findings[0]!.evidence.changedCode = "</details>\n```\n<details>raw source";
    presentation.primaryEvidenceRefs = ["rounding/evidence/changedCode"];
    const body = composePresentation(findings, sections, evidenceRefs, undefined, presentation).body;
    expect(body).not.toContain("<details><summary>Injected");
    expect(body).toContain("&lt;/details>");
    expect(body).toContain("unclosed\n```");
    expect(body).toContain("````go\n" + findings[0]!.evidence.changedCode + "\n````");
  });

  it("keeps independent production and testing findings when composed separately", () => {
    const findings = contractReview();
    const groups = findings.map(f => {
      const sources = compositionSources([f]);
      return { findingIds: [f.id], sections: [
        { kind: "impact" as const, text: f.failureMode, sourceRefs: [f.id + "/failureMode", f.id + "/whyThisMatters"] },
        { kind: "verification" as const, text: f.verification, sourceRefs: [f.id + "/verification", f.id + "/proofAssessment"] }
      ], evidenceRefs: sources.filter(s => s.kind === "evidence").map(s => s.id), retainedSourceRefs: [f.id + "/suggestedFix", f.id + "/suggestedTest"] };
    });
    expect(() => validateCompositionSubmission({ composedFindings: groups }, findings)).not.toThrow();
    expect(() => validateCompositionSubmission({ composedFindings: groups.slice(1) }, findings)).toThrow(/omitted findings/);
  });

  it("exposes sections-only live writing with deliberate legacy artifact compatibility", () => {
    const { findings, sections, evidenceRefs, presentation } = proposal();
    const schema = composerSubmissionSchema([{ fingerprint: "fixture", representative: findings[0]!, findings }]);
    expect(schema.properties.composedFindings.items.properties).not.toHaveProperty("finalBody");
    const live = { summary: "Two boundaries require attention.", composedFindings: [{ findingIds: findings.map(f => f.id), sections, evidenceRefs, ...presentation, publication: "inline" }] };
    expect(() => validateWithSchema(schema, live)).not.toThrow();
    const legacy = { summary: "Historical", composedFindings: [{ findingIds: ["rounding"], finalBody: "Historical body", publication: "inline" }] };
    expect(() => validateWithSchema(SubmitCompositionSchema, legacy)).not.toThrow();
    expect(() => validateWithSchema(schema, legacy)).toThrow();
  });

  it("asks for publication on every composedFindings item, not once at the root (#98)", () => {
    const registry = {} as LensRegistry;
    const coverage = { totalHunks: 1, reviewedHunks: 1, skippedHunks: 0, failedHunks: 0 } as RunCoverageStatus;
    const { prompt } = createPromptBuilder(registry).buildComposerPrompt({ groupedFindingsJson: "[]", intent: "Review", coverage });
    expect(prompt).toContain("For each composedFindings item give findingIds, publication as inline or summary-only");

    const findings = contractReview();
    const schema = composerSubmissionSchema([{ fingerprint: "fixture", representative: findings[0]!, findings }]);
    const items = findings.map(f => {
      const sources = compositionSources([f]);
      return { findingIds: [f.id], sections: [
        { kind: "impact" as const, text: f.failureMode, sourceRefs: [f.id + "/failureMode", f.id + "/whyThisMatters"] },
        { kind: "verification" as const, text: f.verification, sourceRefs: [f.id + "/verification", f.id + "/proofAssessment"] }
      ], evidenceRefs: sources.filter(s => s.kind === "evidence").map(s => s.id), retainedSourceRefs: [f.id + "/suggestedFix", f.id + "/suggestedTest"] };
    });
    const valid = { summary: "Two boundaries require attention.", composedFindings: [{ ...items[0]!, publication: "inline" }, { ...items[1]!, publication: "summary-only" }] };
    expect(() => validateWithSchema(schema, valid)).not.toThrow();
    expect(() => validateCompositionSubmission(valid, findings)).not.toThrow();

    // The observed failure: one root-level publication instead of one per item.
    const misplaced = { summary: valid.summary, publication: "inline", composedFindings: items };
    expect(() => validateWithSchema(schema, misplaced)).toThrow();
    const cleaned = cleanupSubmitShape(schema, misplaced).arguments;
    expect(submissionIssues(schema, cleaned)).toEqual(expect.arrayContaining([
      { path: "composedFindings.0.publication", kind: "missing" },
      { path: "composedFindings.1.publication", kind: "missing" }
    ]));
  });

  it("does not require optional suggestion assessments or share support between fix and test", () => {
    expect(() => validateWithSchema(SubmitVerificationVerdictSchema, { verdict: "keep", reason: "Proven defect", requiredEvidencePresent: true, falsePositiveRisk: "low" })).not.toThrow();
    const finding = contractReview()[1]!;
    expect(assessFinalSuggestions(finding, finding.suggestionAssessments)).toMatchObject({ suggestedFix: { status: "supported" }, suggestedTest: { status: "unverified" } });
    const changed = { ...finding, suggestedFix: "Lower the minimum instead." };
    expect(assessFinalSuggestions(changed, finding.suggestionAssessments).suggestedFix?.status).toBe("unverified");
    finding.suggestionAssessments!.suggestedFix!.evidence = [];
    expect(assessFinalSuggestions(finding, finding.suggestionAssessments).suggestedFix?.status).toBe("unverified");
    expect(assessFinalSuggestions({})).toEqual({});
  });

  it("handles a verifier duplicate cluster split across two composer groups for both merged and separate model submissions", async () => {
    const rawDiff = [
      "diff --git a/src/counter.ts b/src/counter.ts",
      "index 1111111..2222222 100644",
      "--- a/src/counter.ts",
      "+++ b/src/counter.ts",
      "@@ -1,17 +1,17 @@",
      " export function countA(x: number) {",
      "   const start = x;",
      "-  return start + 1;",
      "+  return start;",
      " }",
      " const pad1 = 1;",
      " const pad2 = 2;",
      " const pad3 = 3;",
      " const pad4 = 4;",
      " const pad5 = 5;",
      " const pad6 = 6;",
      " const pad7 = 7;",
      " const pad8 = 8;",
      " const pad9 = 9;",
      " const pad10 = 10;",
      " export function countB(x: number) {",
      "-  return x + 1;",
      "+  return x;",
      " }"
    ].join("\n") + "\n";
    const diff = parseDiff(rawDiff);
    const hunk = diff.files[0]!.hunks[0]!;
    const packet: ReviewPacket = {
      id: "packet-counter",
      dispatchRank: [0, -1],
      kind: "hunk",
      prSummary: "Adjust counter boundary",
      path: "src/counter.ts",
      fileStatus: "modified",
      isDeletedContent: false,
      language: "typescript",
      reviewPriority: "normal",
      coverage: "normal",
      reviewProfile: "standard",
      lenses: ["core/code-review"],
      hunks: [{
        hunkId: hunk.id,
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        contentWithLineNumbers: hunk.lines.map((line, idx) => `${idx + 1} ${line.content}`).join("\n"),
        lines: hunk.lines,
        changedNewLineNumbers: [3, 16],
        changedOldLineNumbers: [3, 16]
      }],
      symbolFacts: [],
      context: { path: "src/counter.ts" },
      contextText: "",
      relevantTests: [],
      surroundingContextHints: [],
      labels: [],
      attentionNotes: [],
      relatedChangedContext: [],
      toolBudget: { maxInvestigationRounds: 2, maxResultChars: 12000 }
    };
    const makeDupCandidate = (id: string, line: number, failureMode: string, verification: string): CandidateFinding => ({
      id,
      category: "correctness",
      severity: "medium",
      confidence: "high",
      path: "src/counter.ts",
      changedLine: true,
      anchor: { path: "src/counter.ts", side: "RIGHT", line, hunkId: hunk.id },
      title: "Off by one",
      failureMode,
      whyThisMatters: "Callers receive a zero count instead of one.",
      verification,
      evidence: {
        changedCode: line === 3 ? "+ return start;" : "+ return x;",
        relatedCode: [{ path: "src/counter.ts", lines: `line ${line}`, whyRelevant: `Boundary check at line ${line}.` }]
      },
      producedBy: { stage: 7, packetId: packet.id, lensId: "core/code-review", skillIds: [], kind: "packet" }
    });
    const first = makeDupCandidate("dup-1", 3, "x is 0", "Confirmed line 3 returns 0; retry bound caveated by caller config.");
    const second = makeDupCandidate("dup-2", 16, "x is 0.", "Confirmed line 16 returns 0; secondary caller wraparound remains unverified.");
    const packetResults: PacketReviewResult[] = [{
      packetId: packet.id,
      lenses: ["core/code-review"],
      findings: [first, second],
      followUpHints: [],
      uncertainties: [],
      status: "completed"
    }];
    const meta = { backend: "text" as const, precision: "exact" as const, degraded: false };
    const tools: RepositoryTools & Pick<RepositoryToolsHost, "bindPackets" | "buildPacketContext" | "withToolCallContext"> = {
      readRange: async () => ({ text: "", meta }),
      readFileOutline: async (p) => ({ outline: { path: p, language: "typescript", imports: [], topLevelSymbols: [], testSymbols: [], notes: [] }, meta }),
      readSymbol: async () => ({ meta }),
      readDiffBlocks: async () => ({ blocks: [], meta }),
      findDefinition: async () => ({ definitions: [], meta }),
      searchFiles: async () => ({ results: [], meta }),
      findSymbolMentions: async () => ({ results: [], meta }),
      findLikelyTests: async () => ({ tests: [], meta }),
      listFiles: async () => ({ paths: [], meta }),
      bindPackets: () => undefined,
      buildPacketContext: async (file) => ({ context: { path: file.path }, relevantTests: [] }),
      withToolCallContext: async <T>(_context: Parameters<RepositoryToolsHost["withToolCallContext"]>[0], run: () => Promise<T>) => run()
    };
    const registry = {
      allLenses: () => [],
      enabledLenses: () => [],
      lens: () => undefined,
      skillsForLens: () => [],
      skillsById: () => [],
      registryHash: () => "fake"
    } as unknown as LensRegistry;
    let verifyCalls = 0;
    const verifyRunner: LlmRunner = {
      runStructured: async <T>() => {
        verifyCalls += 1;
        return {
          verdict: "keep",
          reason: "Confirmed off-by-one when x is 0.",
          requiredEvidencePresent: true,
          falsePositiveRisk: "low",
          proofAssessment: {
            status: "established",
            evidence: "Both returns drop the + 1 offset.",
            assumptions: [{ question: "Does the downstream scheduler clamp zero counts?", essential: false }]
          }
        } as T;
      }
    };
    const verifiedResult = await verifyFindings(
      { packetResults, packets: [packet] },
      tools,
      structuredClone(defaultConfig),
      nullTelemetry(),
      { runner: verifyRunner, promptBuilder: createPromptBuilder(registry), lensRegistry: registry, diff }
    );
    expect(verifyCalls).toBe(1);
    expect(verifiedResult.verified).toHaveLength(2);
    const verifiedFirst = verifiedResult.verified.find(f => f.id === "dup-1")!;
    const verifiedSecond = verifiedResult.verified.find(f => f.id === "dup-2")!;
    expect(verifiedFirst.clusterId).toBe("dup-1");
    expect(verifiedSecond.clusterId).toBe("dup-1");
    expect(verifiedSecond.duplicateOf).toBe("dup-1");

    const plan: ReviewPlan = {
      diffUnderstanding: { declaredIntent: "Adjust counter", inferredBehavior: "Removes +1 offset" },
      coverage: [{ path: "src/counter.ts", hunkId: hunk.id, coverage: "normal", lenses: ["core/code-review"], reason: "changed", surroundingContextHints: [] }]
    };
    const coverage = {
      totalHunks: 1,
      reviewedHunks: 1,
      skippedHunks: 0,
      failedHunks: 0,
      coverageByLevel: { deep: 0, normal: 1, light: 0, skip: 0 },
      degradedPlanning: false,
      budgetStopped: false,
      verificationIncompleteCount: 0,
      partial: false,
      reasons: []
    };
    const resolved = { mode: "branch" as const, repoRoot: "/repo", commits: [], rawDiff, headSha: "head" };

    // Case 1: Model merges both IDs -> direct membership guard accepts the pair without rejection.
    const mergedEvents: Array<{ message: string; data?: Record<string, unknown> | undefined }> = [];
    let observedSuppliedGroups = 0;
    let capturedPrompt = "";
    const mergedResult = await dedupeRankAndComposeReview(
      verifiedResult,
      plan,
      resolved,
      coverage,
      structuredClone(defaultConfig),
      { ...nullTelemetry(), event: (e) => { mergedEvents.push({ message: e.message, data: e.data }); } },
      {
        diff,
        packets: [packet],
        packetResults,
        promptBuilder: {
          ...createPromptBuilder(registry),
          buildComposerPrompt: (input) => {
            const parsedGroups = JSON.parse(input.groupedFindingsJson) as Array<{ findings: Array<Record<string, unknown>> }>;
            observedSuppliedGroups = parsedGroups.length;
            // Neither duplicateOf nor clusterId is projected into the model input.
            for (const g of parsedGroups) {
              for (const f of g.findings) {
                expect(f.duplicateOf).toBeUndefined();
                expect(f.clusterId).toBeUndefined();
              }
            }
            const built = createPromptBuilder(registry).buildComposerPrompt(input);
            capturedPrompt = built.prompt;
            return built;
          }
        },
        runner: {
          runStructured: async <T>() => {
            const allSources = compositionSources(verifiedResult.verified);
            return {
              summary: "Removing the +1 offset returns 0 for x=0.",
              composedFindings: [{
                findingIds: ["dup-1", "dup-2"],
                publication: "inline",
                sections: [
                  { kind: "impact", text: "Returns 0 instead of 1 when x is 0.", sourceRefs: allSources.filter(s => s.kind === "impact").map(s => s.id) },
                  { kind: "verification", text: "Both paths drop +1; scheduler clamping and secondary wraparound remain unconfirmed.", sourceRefs: allSources.filter(s => s.kind === "verification").map(s => s.id) }
                ],
                evidenceRefs: allSources.filter(s => s.kind === "evidence").map(s => s.id)
              }]
            } as T;
          }
        }
      }
    );
    expect(observedSuppliedGroups).toBe(2);
    expect(capturedPrompt).toContain("Verified duplicate IDs are restored automatically.");
    expect(mergedEvents.filter(e => e.message === "composer_merge_rejected")).toHaveLength(0);
    expect(mergedEvents.filter(e => e.message === "composer_overlapping_finding_group")).toHaveLength(0);
    expect(mergedResult.composition?.mode).toBe("llm");
    const mergedPublished = [...mergedResult.findings, ...mergedResult.summaryOnlyFindings];
    expect(mergedPublished).toHaveLength(1);
    expect(mergedPublished[0]!.mergedCandidateIds).toEqual(expect.arrayContaining(["dup-1", "dup-2"]));

    // Case 2: Model follows the two visible groups and returns both IDs separately ->
    // expandClusterFindingIds restores dup-2 into item 1 (triggering deterministic fallback),
    // item 2 emits composer_overlapping_finding_group, and both findings' visible caveats survive.
    const splitEvents: Array<{ message: string; data?: Record<string, unknown> | undefined }> = [];
    const splitArtifacts = new Map<string, unknown>();
    const splitResult = await dedupeRankAndComposeReview(
      verifiedResult,
      plan,
      resolved,
      coverage,
      structuredClone(defaultConfig),
      {
        ...nullTelemetry(),
        event: (e) => { splitEvents.push({ message: e.message, data: e.data }); },
        writeArtifact: async (name, data) => { splitArtifacts.set(name, data); }
      },
      {
        diff,
        packets: [packet],
        packetResults,
        promptBuilder: createPromptBuilder(registry),
        runner: {
          runStructured: async <T>() => {
            const items = [verifiedFirst, verifiedSecond].map(f => {
              const sources = compositionSources([f], verifiedResult.verified);
              return {
                findingIds: [f.id],
                publication: "inline" as const,
                sections: [
                  { kind: "impact" as const, text: f.failureMode, sourceRefs: sources.filter(s => s.kind === "impact").map(s => s.id) },
                  { kind: "verification" as const, text: f.verification, sourceRefs: sources.filter(s => s.kind === "verification").map(s => s.id) }
                ],
                evidenceRefs: sources.filter(s => s.kind === "evidence").map(s => s.id)
              };
            });
            return {
              summary: "Two separate groups reported for x=0.",
              composedFindings: items
            } as T;
          }
        }
      }
    );
    expect(splitEvents).toContainEqual(expect.objectContaining({
      message: "composer_overlapping_finding_group",
      data: expect.objectContaining({
        findingIds: ["dup-2"],
        expandedFindingIds: expect.arrayContaining(["dup-1", "dup-2"]),
        overlappingIds: expect.arrayContaining(["dup-1", "dup-2"])
      })
    }));
    expect(splitEvents).toContainEqual(expect.objectContaining({
      message: "composition_source_validation_failed"
    }));
    expect(splitEvents.filter(e => e.message === "composer_merge_rejected")).toHaveLength(0);
    expect(splitResult.composition?.mode).toBe("llm_degraded");
    expect(splitArtifacts.get("composition-sources.json")).toEqual(expect.objectContaining({
      mode: "llm_degraded",
      presentationMeasurements: expect.arrayContaining([
        expect.objectContaining({
          synthesis: "fallback",
          findingIds: expect.arrayContaining(["dup-1", "dup-2"]),
          metrics: expect.objectContaining({
            accountedSourceComponents: compositionSources(verifiedResult.verified).length,
            sourceComponents: compositionSources(verifiedResult.verified).length
          })
        })
      ])
    }));
    const splitPublished = [...splitResult.findings, ...splitResult.summaryOnlyFindings];
    expect(splitPublished).toHaveLength(1);
    expect(splitPublished[0]!.mergedCandidateIds).toEqual(expect.arrayContaining(["dup-1", "dup-2"]));
    expect(splitPublished[0]!.finalBody).toContain("**Open conditions:**");
    expect(splitPublished[0]!.finalBody).toContain("Secondary assumption: Does the downstream scheduler clamp zero counts?");
    expect(splitPublished[0]!.finalBody).toContain("Retained proof status (not synthesized): established.");
    expect(splitPublished[0]!.finalBody).toContain("retry bound caveated by caller config.");
  });
});
