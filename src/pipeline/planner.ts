import type { LensDescriptor } from "../skills/lens-registry.js";
import type { TelemetryRecorder } from "../telemetry/telemetry-recorder.js";
import { buildIntentSignals } from "./intent-signals.js";
import type {
  CoverageLevel,
  DiffFile,
  DiffLine,
  FileFacts,
  FileFilterDecision,
  HunkSymbolFacts,
  PlannerDossier,
  RepositoryIndex,
  ReviewPlan,
  StaticSignal
} from "../types.js";

type PlannerOptions = {
  lenses?: LensDescriptor[];
  allFiles?: DiffFile[];
  description?: string;
};

const STATIC_SIGNALS_PER_HUNK = 5;

export async function buildPlannerDossier(
  resolved: { mode: PlannerDossier["mode"]; baseRef?: string; headRef?: string; headSha?: string; mergeBase?: string; pr?: PlannerDossier["pr"]; commits: Array<{ sha: string; title: string; body: string }> },
  filtered: DiffFile[],
  fileFacts: FileFacts[],
  decisions: FileFilterDecision[],
  repoIndex: RepositoryIndex,
  telemetry: TelemetryRecorder,
  opts: PlannerOptions = {}
): Promise<PlannerDossier> {
  const factsByPath = new Map(fileFacts.map((facts) => [facts.path, facts]));
  const symbolFactsByHunk = new Map(repoIndex.symbolFacts.map((facts) => [facts.hunkId, facts]));
  const staticSignalsByHunk = groupStaticSignals(repoIndex.staticSignals, filtered);
  const keptPaths = new Set(filtered.map((file) => file.path));
  const skipped = decisions.filter((decision) => decision.action === "skip");
  const totals = totalChangedLines(filtered);
  const lenses = (opts.lenses ?? []).filter((lens) => lens.enabled);
  const policyInventory = opts.allFiles ?? filtered;
  const intentSignals = buildIntentSignals({
    ...(resolved.pr !== undefined ? { pr: resolved.pr } : {}),
    ...(opts.description !== undefined ? { description: opts.description } : {}),
    commits: resolved.commits
  });

  const dossier: PlannerDossier = {
    runId: telemetry.runId,
    ...(opts.description !== undefined ? { requesterDescription: truncate(opts.description, 4000) } : {}),
    mode: resolved.mode,
    target: {
      ...(resolved.baseRef !== undefined ? { baseRef: truncate(resolved.baseRef, 200) } : {}),
      ...(resolved.headRef !== undefined ? { headRef: truncate(resolved.headRef, 200) } : {}),
      ...(resolved.headSha !== undefined ? { headSha: truncate(resolved.headSha, 80) } : {}),
      ...(resolved.mergeBase !== undefined ? { mergeBase: truncate(resolved.mergeBase, 80) } : {})
    },
    ...(resolved.pr !== undefined
      ? {
          pr: {
            title: truncate(resolved.pr.title, 200),
            body: truncate(resolved.pr.body, 4000),
            url: resolved.pr.url,
            baseRefName: truncate(resolved.pr.baseRefName, 200),
            headRefName: truncate(resolved.pr.headRefName, 200)
          }
        }
      : {}),
    commits: resolved.commits.map((commit) => ({
      sha: commit.sha,
      title: truncate(commit.title, 200),
      body: truncate(commit.body, 1000)
    })),
    intentSignals,
    policyFilesChanged: dedupe([
      ...decisions.map((decision) => decision.path),
      ...policyInventory.flatMap((file) => [file.path, file.oldPath].filter((entry): entry is string => entry !== undefined))
    ])
      .filter(isPolicyPath)
      .sort(),
    hunkIndex: filtered.map((file) => ({
      path: file.path,
      ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
      language: factsByPath.get(file.path)?.language ?? file.language,
      hunkIds: file.hunks.map((hunk) => hunk.id)
    })),
    files: filtered.map((file) => {
      const facts = factsByPath.get(file.path);
      return {
        path: file.path,
        ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
        status: file.status,
        language: facts?.language ?? file.language,
        processingMode: facts?.processingMode ?? "per-hunk",
        testStatus: facts?.testStatus ?? "unknown",
        ...(facts?.packageRoot !== undefined ? { packageRoot: facts.packageRoot } : {}),
        labels: [...(facts?.labels ?? [])].sort(),
        reviewPriority: facts?.reviewPriority ?? "normal",
        changedLines: facts?.changedLines ?? countChangedLines(file),
        hunkCount: file.hunks.length,
        ...(facts?.degraded !== undefined ? { degraded: facts.degraded } : {}),
        hunks: file.hunks.map((hunk) => {
          const signals = (staticSignalsByHunk.get(hunk.id) ?? []).slice(0, STATIC_SIGNALS_PER_HUNK);
          return {
            hunkId: hunk.id,
            header: hunk.header,
            oldStart: hunk.oldStart,
            oldLines: hunk.oldLines,
            newStart: hunk.newStart,
            newLines: hunk.newLines,
            changedNewLineNumbers: changedLineNumbers(hunk.lines, "add", "newLineNumber"),
            changedOldLineNumbers: changedLineNumbers(hunk.lines, "delete", "oldLineNumber"),
            ...(symbolFactsByHunk.get(hunk.id) !== undefined ? { symbolFacts: symbolFactsByHunk.get(hunk.id) as HunkSymbolFacts } : {}),
            staticSignals: signals,
            omittedSignalCount: Math.max(0, (staticSignalsByHunk.get(hunk.id) ?? []).length - signals.length),
            excerpt: truncate(changedExcerpt(hunk.lines), 400)
          };
        })
      };
    }),
    filterSummary: {
      keptFiles: keptPaths.size,
      skippedFiles: skipped.length,
      skipped: skipped.slice(0, 50).map((decision) => ({ path: decision.path, reason: decision.reason }))
    },
    lenses: lenses.map((lens) => ({ id: lens.id, summary: lens.description })),
    totals: {
      files: decisions.length,
      keptFiles: filtered.length,
      hunks: filtered.reduce((sum, file) => sum + file.hunks.length, 0),
      addedLines: totals.added,
      deletedLines: totals.deleted
    },
    compaction: {
      level: "full",
      omitted: skipped.length > 50 ? [{ what: "filter decisions", count: skipped.length - 50, reason: "filter summary cap" }] : []
    }
  };

  telemetry.event({
    stage: 5,
    level: "info",
    message: "planner dossier built",
    data: {
      files: dossier.files.length,
      hunks: dossier.totals.hunks,
      policyFilesChanged: dossier.policyFilesChanged.length,
      ...(dossier.requesterDescription !== undefined ? { descriptionChars: dossier.requesterDescription.length } : {}),
      intentSignals: {
        refactorLike: intentSignals.refactorLike,
        behaviorChangeLike: intentSignals.behaviorChangeLike,
        explicitlyBehaviorPreserving: intentSignals.explicitlyBehaviorPreserving,
        count: intentSignals.signals.length,
        summary: intentSignals.summary
      }
    }
  });
  await telemetry.writeArtifact("intent-signals.json", intentSignals);
  await telemetry.writeArtifact("planner-dossier.json", dossier);
  return dossier;
}

// The review plan is deterministic (Plan 159): every kept hunk is planned, deep in
// files configured critical or high priority and normal elsewhere.
export function deterministicPlan(dossier: PlannerDossier, lenses: LensDescriptor[]): ReviewPlan {
  const priorityByPath = new Map(dossier.files.map(file => [file.path, file.reviewPriority]));
  return {
    diffUnderstanding: { declaredIntent: deterministicDeclaredIntent(dossier) },
    ...(dossier.intentSignals !== undefined ? { intentSignals: dossier.intentSignals } : {}),
    coverage: dossier.hunkIndex.flatMap((file) =>
      file.hunkIds.map((hunkId) => ({
        hunkId,
        path: file.path,
        coverage: (["critical", "high"].includes(priorityByPath.get(file.path) ?? "normal") ? "deep" : "normal") as CoverageLevel,
        lenses: defaultLensesForFile(file.language, lenses),
        reason: "deterministic_default"
      }))
    )
  };
}

export function deterministicDeclaredIntent(dossier: PlannerDossier): string {
  const prTitle = dossier.pr?.title?.trim();
  if (prTitle && prTitle.length > 0) {
    return prTitle;
  }
  const commitTitle = dossier.commits[0]?.title?.trim();
  if (commitTitle && commitTitle.length > 0) {
    return commitTitle;
  }
  return "Review local diff.";
}

function defaultLensesForFile(language: string, lenses: LensDescriptor[]): string[] {
  const enabled = lenses.filter((lens) => lens.enabled);
  const selected = enabled.filter((lens) => lens.id.startsWith("core/"));
  const exactLanguageLens = enabled.find((lens) => lens.id === `lang/${language}`);
  const languageLens = exactLanguageLens ?? enabled.find((lens) => {
    if (language === "go") {
      return lens.id === "lang/go";
    }
    if (["typescript", "ts", "tsx"].includes(language)) {
      return lens.id === "lang/typescript";
    }
    return lens.languages.includes(language);
  });
  if (languageLens) {
    selected.push(languageLens);
  }
  // Repo and other custom lenses have no later selection step: one that is not
  // assigned here reaches no stage.
  selected.push(...enabled.filter((lens) => !lens.id.startsWith("core/") && !lens.id.startsWith("lang/")
    && (lens.languageNeutral === true || lens.languages.length === 0 || lens.languages.includes(language))));
  return dedupe(selected.map((lens) => lens.id));
}

function groupStaticSignals(signals: StaticSignal[], files: DiffFile[]): Map<string, StaticSignal[]> {
  const hunkByPath = new Map<string, Array<{ id: string; side: "RIGHT" | "LEFT"; start: number; end: number }>>();
  for (const file of files) {
    for (const hunk of file.hunks) {
      const right = {
        id: hunk.id,
        side: "RIGHT" as const,
        start: hunk.newStart,
        end: Math.max(hunk.newStart, hunk.newStart + hunk.newLines - 1)
      };
      const left = {
        id: hunk.id,
        side: "LEFT" as const,
        start: hunk.oldStart,
        end: Math.max(hunk.oldStart, hunk.oldStart + hunk.oldLines - 1)
      };
      hunkByPath.set(file.path, [...(hunkByPath.get(file.path) ?? []), right]);
      const leftPath = file.oldPath ?? file.path;
      hunkByPath.set(leftPath, [...(hunkByPath.get(leftPath) ?? []), left]);
      if (leftPath !== file.path) {
        hunkByPath.set(file.path, [...(hunkByPath.get(file.path) ?? []), left]);
      }
    }
  }

  const grouped = new Map<string, StaticSignal[]>();
  for (const signal of signals) {
    if (signal.line === undefined) {
      continue;
    }
    const candidates = (hunkByPath.get(signal.path) ?? []).filter((candidate) =>
      (signal.side === undefined || signal.side === candidate.side) &&
      signal.line !== undefined &&
      signal.line >= candidate.start &&
      signal.line <= candidate.end
    );
    // A side-less signal whose line falls into ranges of *different* hunks is
    // ambiguous — binding to the first match attaches it to an arbitrary hunk
    // (plan 89 A4). Bind only when all matches agree on one hunk.
    const hunkIds = new Set(candidates.map((candidate) => candidate.id));
    if (hunkIds.size !== 1) {
      continue;
    }
    const hunkId = candidates[0]!.id;
    const list = grouped.get(hunkId) ?? [];
    list.push(signal);
    grouped.set(hunkId, list);
  }
  for (const list of grouped.values()) {
    list.sort(compareStaticSignals);
  }
  return grouped;
}

function compareStaticSignals(a: StaticSignal, b: StaticSignal): number {
  const confidenceOrder = { high: 0, medium: 1, low: 2 };
  return confidenceOrder[a.confidence] - confidenceOrder[b.confidence] || a.ruleId.localeCompare(b.ruleId);
}

function totalChangedLines(files: DiffFile[]): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add") {
          added += 1;
        } else if (line.kind === "delete") {
          deleted += 1;
        }
      }
    }
  }
  return { added, deleted };
}

function countChangedLines(file: DiffFile): number {
  return file.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.kind !== "context").length, 0);
}

function changedLineNumbers<K extends "oldLineNumber" | "newLineNumber">(
  lines: DiffLine[],
  kind: DiffLine["kind"],
  key: K
): number[] {
  return lines.flatMap((line) => (line.kind === kind && line[key] !== undefined ? [line[key] as number] : []));
}

function changedExcerpt(lines: DiffLine[]): string {
  return lines
    .filter((line) => line.kind !== "context")
    .map((line) => `${line.kind === "add" ? "+" : "-"}${line.content}`)
    .join("\n");
}

function isPolicyPath(filePath: string): boolean {
  return filePath === "codegenie.toml" || filePath.startsWith(".codegenie/skills/");
}

function truncate(input: string, maxChars: number): string {
  return input.length <= maxChars ? input : input.slice(0, maxChars).trimEnd();
}

function dedupe<T>(items: T[]): T[] {
  return [...new Set(items)];
}
