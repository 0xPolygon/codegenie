import type { CompositionSource } from "../pipeline/composition-content.js";
import type { LlmRunner, LlmStructuredRequest, LlmTextRequest, LlmTextResult } from "./llm-runner.js";
import type {
  CandidateFinding,
  Confidence,
  PacketHunk,
  ReviewPacket,
  Severity
} from "../types.js";

type FakePlannerDossier = {
  files?: Array<{
    path?: string;
    hunks?: Array<{ hunkId?: string }>;
  }>;
};

type FakeGroupedFinding = {
  representative?: CandidateFinding;
  sourceComponents?: CompositionSource[];
  findings?: CandidateFinding[];
};

export function shouldUseFakeRunner(llm: { provider?: string; model?: string }): boolean {
  return llm.provider === "fake" || llm.model === "fake" || llm.model === "fake-model";
}

export function createFakeRunner(): LlmRunner {
  return {
    runStructured: async <T>(request: LlmStructuredRequest<T>): Promise<T> => {
      switch (request.stage) {
        case 5:
          return fakePlan(request.prompt) as T;
        case 7:
          return fakePacketReview(request.prompt) as T;
        case 9:
          return fakeVerdict(request.prompt) as T;
        case 10:
          return fakeComposition(request.prompt) as T;
        default:
          return {} as T;
      }
    },
    runText: async (request: LlmTextRequest): Promise<LlmTextResult> => ({
      text: fakePacketReviewText(request.prompt),
      investigationRounds: 0
    })
  };
}

function fakePlan(prompt: string): unknown {
  const dossier = extractJsonBlock<FakePlannerDossier>(prompt, "planner-dossier") ?? {};
  const coverage = (dossier.files ?? []).flatMap((file) =>
    (file.hunks ?? []).flatMap((hunk) =>
      file.path && hunk.hunkId
        ? [
            {
              hunkId: hunk.hunkId,
              path: file.path,
              coverage: "normal",
              lenses: defaultFakeLenses(file.path),
              surroundingContextHints: [],
              reason: "fake planner default coverage"
            }
          ]
        : []
    )
  );

  return {
    diffUnderstanding: {
      declaredIntent: "Exercise the review pipeline without provider API calls.",
      inferredBehavior: "Deterministic fake planning pass."
    },
    coverage
  };
}

type FakePacketHeader = {
  packetId?: string;
  path?: string;
  oldPath?: string;
  hunks?: Array<{
    id?: string;
    base?: { start?: number; lines?: number };
    head?: { start?: number; lines?: number };
  }>;
};

function fakePacketReviewText(prompt: string): string {
  const packet = extractJsonBlock<ReviewPacket>(prompt, "review-hunks");
  if (!packet) {
    return "No concrete bugs found.";
  }
  const sections: string[] = [];
  const triggerLine = firstTriggeredLine(packet);
  if (triggerLine) {
    const loc = triggerLine.newLine !== undefined ? `${packet.path}:${triggerLine.newLine}` : packet.path;
    sections.push(
      `Bug at ${loc} (hunk ${triggerLine.hunk.hunkId}): deterministic fake finding.\n` +
      `Changed code: ${triggerLine.content}`
    );
  }
  const hasHint = packet.hunks.some((hunk) => hunk.contentWithLineNumbers.includes("CODEGENIE_FAKE_HINT"));
  if (hasHint) {
    sections.push(`Note: CODEGENIE_FAKE_HINT in ${packet.path} (lenses: ${packet.lenses.join(", ")}).`);
  }
  return sections.length > 0 ? sections.join("\n\n") : "No concrete bugs found.";
}

function fakePacketReview(prompt: string): unknown {
  const header = extractJsonBlock<FakePacketHeader>(prompt, "packet-header");
  const reviewText = extractTextBlock(prompt, "original-review");
  if (!header?.path || reviewText === undefined) {
    return { findings: [], followUpHints: [], uncertainties: [] };
  }

  const bugMatch = reviewText.match(/^Bug at ([^\n]+?) \(hunk ([^)]+)\): deterministic fake finding\.\nChanged code: ([^\n]*)/mu);
  const findings = bugMatch
    ? (() => {
      const loc = bugMatch[1] ?? header.path!;
      const hunkId = bugMatch[2] ?? header.hunks?.[0]?.id;
      const content = bugMatch[3] ?? "";
      const lineMatch = loc.match(/:(\d+)$/u);
      const newLine = lineMatch ? Number(lineMatch[1]) : undefined;
      return [
        {
          title: `Fake finding in ${header.path}`,
          severity: fakeSeverity(content),
          confidence: fakeConfidence(content),
          path: header.path,
          anchor:
            newLine !== undefined && hunkId !== undefined
              ? {
                  path: header.path,
                  line: newLine,
                  side: "RIGHT",
                  hunkId
                }
              : undefined,
          category: "correctness",
          evidence: {
            changedCode: content
          },
          failureMode: "The fake runner was asked to produce a deterministic finding for this changed line.",
          whyThisMatters: "This exercises candidate, verification, composition, renderer, and artifact flow.",
          suggestedFix: "Remove the fake trigger or replace it with the intended implementation.",
          suggestedTest: "Keep a fixture that asserts this deterministic fake finding reaches the final review.",
          verification: "The trigger text appears in a changed line."
        }
      ];
    })()
    : [];

  const hintMatch = reviewText.match(/^Note: CODEGENIE_FAKE_HINT in [^\n]+ \(lenses: ([^)]*)\)\./mu);
  const hintLenses = hintMatch?.[1]?.split(",").map((lens) => lens.trim()).filter(Boolean) ?? defaultFakeLenses(header.path);
  return {
    findings,
    followUpHints: hintMatch
      ? [
          {
            question: "Check the fake follow-up hint path.",
            files: [header.path],
            symbols: [],
            suggestedLenses: hintLenses,
            reason: "The packet contains CODEGENIE_FAKE_HINT.",
            confidence: "medium"
          }
        ]
      : [],
    uncertainties: []
  };
}

function fakeVerdict(prompt: string): unknown {
  const candidate = extractJsonBlock<CandidateFinding>(prompt, "candidate-finding");
  return {
    verdict: "keep",
    reason: candidate ? "fake verifier kept the deterministic candidate" : "fake verifier had no candidate context",
    requiredEvidencePresent: true,
    falsePositiveRisk: "low"
  };
}

function fakeComposition(prompt: string): unknown {
  const groups = extractJsonBlock<FakeGroupedFinding[]>(prompt, "grouped-findings") ?? [];
  const findings = groups
    .flatMap((group) => group.representative ?? group.findings?.[0])
    .filter((finding): finding is CandidateFinding => finding !== undefined);

  return {
    summary: findings.length === 0 ? "No credible findings." : `Found ${findings.length} verified issue${findings.length === 1 ? "" : "s"}.`,
    attentionResolutions: (extractJsonBlock<{ concerns: Array<{ id: string }> }>(prompt, "attention-reconciliation")?.concerns ?? [])
      .map(concern => ({ concernId: concern.id, disposition: "unresolved", supportingRefs: [], rationale: "Fake composition does not infer evidence-based resolutions." })),
    composedFindings: groups.map((group) => {
      const finding = group.representative ?? group.findings![0]!;
      const sources = group.sourceComponents ?? [];
      return {
        findingIds: (group.findings ?? [finding]).map(item => item.id),
        finalBody: "Verified source components.",
        sections: sources.filter(source => source.kind !== "evidence").map(source => ({ kind: source.kind, text: source.text, sourceRefs: [source.id] })),
        evidenceRefs: sources.filter(source => source.kind === "evidence").map(source => source.id),
        publication: finding.anchor ? "inline" : "summary-only"
      };
    })
  };
}

function firstTriggeredLine(packet: ReviewPacket):
  | { hunk: PacketHunk; content: string; newLine?: number }
  | undefined {
  for (const hunk of packet.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "add" && /CODEGENIE_FAKE_FINDING|codegenie-fake-finding/u.test(line.content)) {
        return {
          hunk,
          content: line.content,
          ...(line.newLine !== undefined ? { newLine: line.newLine } : {})
        };
      }
    }
  }
  return undefined;
}

export function defaultFakeLenses(path: string): string[] {
  const lenses = ["core/code-review"];
  if (/(?:^|[./_-])(test|spec)\.(?:[cm]?[tj]sx?|go)$/u.test(path) ||
      /(?:^|\/)test_[^/]+\.py$/u.test(path) ||
      /_test\.(?:go|py|rs)$/u.test(path) ||
      /\.t\.sol$/u.test(path) ||
      /(?:^|\/)tests?\//u.test(path)) {
    lenses.push("core/tests");
  }
  if (/\.(go)$/u.test(path)) {
    lenses.push("lang/go");
  } else if (/\.(ts|tsx|mts|cts)$/u.test(path)) {
    lenses.push("lang/typescript");
  } else if (/\.(js|jsx|mjs|cjs)$/u.test(path)) {
    lenses.push("lang/javascript");
  } else if (/\.rs$/u.test(path)) {
    lenses.push("lang/rust");
  } else if (/\.py$/u.test(path)) {
    lenses.push("lang/python");
  } else if (/\.sol$/u.test(path)) {
    lenses.push("lang/solidity");
  }
  return lenses;
}

function fakeSeverity(content: string): Severity {
  if (/CRITICAL/u.test(content)) {
    return "critical";
  }
  if (/HIGH/u.test(content)) {
    return "high";
  }
  if (/LOW/u.test(content)) {
    return "low";
  }
  return "medium";
}

function fakeConfidence(content: string): Confidence {
  if (/LOW_CONFIDENCE/u.test(content)) {
    return "low";
  }
  if (/HIGH_CONFIDENCE/u.test(content)) {
    return "high";
  }
  return "medium";
}

function extractTextBlock(prompt: string, label: string): string | undefined {
  const marker = `untrusted-data label=${label}`;
  const markerIndex = prompt.indexOf(marker);
  if (markerIndex === -1) {
    return undefined;
  }
  const contentStart = prompt.indexOf("\n", markerIndex);
  if (contentStart === -1) {
    return undefined;
  }
  const afterStart = contentStart + 1;
  const fenceStart = prompt.lastIndexOf("\n", markerIndex);
  const fence = fenceStart === -1 ? "" : prompt.slice(fenceStart + 1, markerIndex).trim().replace(/untrusted-data.*/u, "");
  const endPattern = fence && /^`+$/u.test(fence) ? `\n${fence}` : "\n````";
  const contentEnd = prompt.indexOf(endPattern, afterStart);
  if (contentEnd === -1) {
    return undefined;
  }
  return prompt.slice(afterStart, contentEnd);
}

function extractJsonBlock<T>(prompt: string, label: string): T | undefined {
  const raw = extractTextBlock(prompt, label);
  if (raw === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}
