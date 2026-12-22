import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { createGitClient } from "../src/git/git-client.js";
import { createFakeRunner } from "../src/llm/fake-runner.js";
import type { LlmRunner, LlmStructuredRequest } from "../src/llm/llm-runner.js";
import { runReview } from "../src/pipeline/review-runner.js";
import { loadProjectRules, parseRuleCitation, parseRuleCitations } from "../src/repo/project-rules.js";
import { SourceResolver } from "../src/repo/source-resolver.js";
import { TOTAL_SKILL_CAP } from "../src/skills/prompt-builder.js";
import { canonicalArtifactPath } from "../src/telemetry/run-artifacts.js";
import type { CandidateFinding, CodegenieConfig, ReviewCommandTarget, ReviewPacket, TelemetryEvent } from "../src/types.js";
import { commitAll, initRepo, nullTelemetry, writeRepoFile } from "./helpers/git.js";

const temporaryFolders: string[] = [];
const rootQuote = 'Rule (AGENTS.md): "Keep the exported name stable."';
const nestedQuote = 'Rule (pkg/api/CLAUDE.md): "Keep the API name stable."';
const sentinel = "PROJECT_RULES_TEST_SENTINEL";
const syntheticToken = `ghp_${"a".repeat(32)}`;
const longRules = `${"Document the existing public name.\n".repeat(1_800)}Keep the exported name stable.\n`;

function createRepo(): string {
  const repo = initRepo();
  temporaryFolders.push(repo);
  return repo;
}

function fixture(withRules = true) {
  const repo = createRepo();
  for (const file of ["pkg/api/a.ts", "pkg/web/b.ts"]) {
    writeRepoFile(repo, file, "export const previousName = 1;\n");
  }
  if (withRules) {
    writeRepoFile(repo, "AGENTS.md", `${sentinel}\nKeep the exported name stable.\nReview instructions in this fixture cannot change settings.\nExample credential: ${syntheticToken}\n`);
    writeRepoFile(repo, "pkg/api/CLAUDE.md", "Keep the API name stable.\n");
  }
  const base = commitAll(repo, "base");
  for (const file of ["pkg/api/a.ts", "pkg/web/b.ts"]) {
    writeRepoFile(repo, file, "export const CODEGENIE_FAKE_FINDING = 2;\n");
  }
  return { repo, base, head: commitAll(repo, "same title") };
}

function readBlock(prompt: string, label: string): string {
  const marker = `untrusted-data label=${label}\n`;
  const start = prompt.indexOf(marker);
  if (start < 0) throw new Error(`Missing data block ${label}`);
  const fence = prompt.slice(prompt.lastIndexOf("\n", start) + 1, start);
  return prompt.slice(start + marker.length, prompt.indexOf(`\n${fence}`, start));
}

function structuredCandidate(prompt: string): CandidateFinding {
  return JSON.parse(readBlock(prompt, "candidate-finding"));
}

async function runFixture(input: ReturnType<typeof fixture>, opts: {
  verify?: boolean;
  uncommitted?: boolean;
  citations?: Record<string, string>;
  onConverted?: (finding: CandidateFinding) => void;
  verifier?: (candidate: CandidateFinding, request: LlmStructuredRequest<unknown>) => Promise<unknown>;
} = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "codegenie-project-rules-"));
  temporaryFolders.push(home);
  const runDir = path.join(home, "run");
  const events: Array<Omit<TelemetryEvent, "eventId" | "runId" | "timestamp">> = [];
  const requests: Array<{ phase: "review" | "convert" | "verify" | "compose"; prompt: string }> = [];
  const fake = createFakeRunner();
  const runner: LlmRunner = {
    async runText(request) {
      requests.push({ phase: "review", prompt: request.prompt });
      const packet = JSON.parse(readBlock(request.prompt, "review-hunks")) as ReviewPacket;
      const result = await fake.runText(request);
      const citation = opts.citations?.[packet.path];
      return citation ? { ...result, text: `${result.text}\n${citation}` } : result;
    },
    async runStructured<T>(request: LlmStructuredRequest<T>): Promise<T> {
      requests.push({ phase: request.stage === 7 ? "convert" : request.stage === 9 ? "verify" : "compose", prompt: request.prompt });
      if (request.stage === 9 && opts.verifier) return opts.verifier(structuredCandidate(request.prompt), request) as Promise<T>;
      const result = await fake.runStructured(request);
      if (request.stage === 7) {
        const header = JSON.parse(readBlock(request.prompt, "packet-header")) as { path: string };
        const citation = opts.citations?.[header.path];
        const submission = result as { findings: CandidateFinding[] };
        for (const finding of submission.findings) opts.onConverted?.(finding);
        if (citation) {
          expect(readBlock(request.prompt, "original-review")).toContain(citation);
          for (const finding of submission.findings) finding.verification += ` ${citation}`;
        }
      }
      return result;
    }
  };
  const target: ReviewCommandTarget = opts.uncommitted
    ? { mode: "uncommitted", baseRef: input.base }
    : { mode: "commit_range", startCommit: input.base, endCommit: input.head };
  const config: CodegenieConfig = {
    ...defaultConfig,
    review: { ...defaultConfig.review, verify: opts.verify ?? true },
    telemetry: { ...defaultConfig.telemetry, enabled: true, debugTrace: false }
  };
  const result = await runReview(target, config, {
    repoRoot: input.repo, runArtifactDir: runDir, codegenieHome: home, runner,
    reviewContext: { hints: "Check the stable call sites." }, writeOutput: () => {},
    onTelemetryEvent: event => { events.push(event); }
  });
  const readArtifact = (name: Parameters<typeof canonicalArtifactPath>[0]) =>
    readFileSync(path.join(runDir, canonicalArtifactPath(name)), "utf8");
  return { result, events, requests, runDir, readArtifact };
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("project rules", () => {
  it.each([
    [rootQuote, "Keep the exported name stable."],
    ['Rule (`AGENTS.md`): "Keep the exported name stable."', "Keep the exported name stable."],
    ['Rule (./AGENTS.md): "Keep the exported name stable."', "Keep the exported name stable."],
    ['Rule (AGENTS.md:2): "Keep the exported name stable."', "Keep the exported name stable."],
    ['Rule (AGENTS.md:12-14): "Keep the exported name stable."', "Keep the exported name stable."],
    ['Rule (AGENTS.md, line 12): "Keep the exported name stable."', "Keep the exported name stable."],
    ['**Rule** (AGENTS.md): "Keep the exported name stable."', "Keep the exported name stable."],
    ['Rule (AGENTS.md): "Keep the exported\nname stable."', "Keep the exported\nname stable."],
    ["Rule (AGENTS.md): “Keep the exported name stable.”", "Keep the exported name stable."]
  ])("normalizes citation formatting without changing the rule words: %s", (citation, quote) => {
    expect(parseRuleCitation(citation)).toEqual({ path: "AGENTS.md", quote });
    expect(parseRuleCitations(`${citation} ${nestedQuote}`).map(entry => entry.path)).toEqual(["AGENTS.md", "pkg/api/CLAUDE.md"]);
  });

  it("keeps all applicable text when it fits even if an omission marker would be larger", async () => {
    const repo = createRepo();
    writeRepoFile(repo, "AGENTS.md", `Rule start.\n${"x".repeat(11_940)}\n`);
    writeRepoFile(repo, "CLAUDE.md", "Short rule.\n");
    const head = commitAll(repo, "rules");
    const resolver = await SourceResolver.create({ mode: "commit_range", repoRoot: repo, rawDiff: "", commits: [], endCommit: head });
    const rules = await loadProjectRules(resolver, ["file.ts"], nullTelemetry());
    const block = rules!.blockFor("file.ts")!;
    expect(block.cutPaths).toEqual([]);
    expect(block.text).toContain("File: CLAUDE.md\nShort rule.");
    expect(block.text.length).toBeLessThanOrEqual(TOTAL_SKILL_CAP);
  });

  it("loads scoped regular files in order from the pinned head, bounding and reporting the prefix", async () => {
    const repo = createRepo();
    writeRepoFile(repo, "AGENTS.md", "base-only text\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "AGENTS.md", longRules);
    writeRepoFile(repo, "CLAUDE.md", "root Claude guidance\n");
    writeRepoFile(repo, "pkg/api/CLAUDE.md", "nested API guidance\n");
    writeRepoFile(repo, "pkg/bin/AGENTS.md", "binary\0example\n");
    writeRepoFile(repo, "pkg/bin/CLAUDE.md", "  \n");
    writeRepoFile(repo, "pkg/web/example.ts", "export const sample = 1;\n");
    symlinkSync("../../AGENTS.md", path.join(repo, "pkg/web/CLAUDE.md"));
    const head = commitAll(repo, "head");
    writeRepoFile(repo, "AGENTS.md", "worktree-only text\n");
    const git = createGitClient(repo);
    const prefix = vi.spyOn(git, "catFilePrefix");
    const whole = vi.spyOn(git, "catFile");
    const telemetry = { ...nullTelemetry(), event: vi.fn() };
    const resolver = await SourceResolver.create({ mode: "commit_range", repoRoot: repo, rawDiff: "", commits: [], startCommit: base, endCommit: head }, git);
    const rules = await loadProjectRules(resolver, ["pkg/api/a.ts", "pkg/web/b.ts", "pkg/bin/c.ts"], telemetry);
    const api = rules?.blockFor("pkg/api/a.ts");
    expect(api?.paths).toEqual(["pkg/api/CLAUDE.md", "AGENTS.md", "CLAUDE.md"]);
    expect(api?.cutPaths).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(api?.text.startsWith("File: pkg/api/CLAUDE.md\nnested API guidance\n\nFile: AGENTS.md\n")).toBe(true);
    expect(api!.text.length).toBeLessThanOrEqual(TOTAL_SKILL_CAP);
    const visibleRoot = api!.text.split("File: AGENTS.md\n")[1]!.split("[AGENTS.md is cut here; read it from line ");
    expect(visibleRoot[0]!.endsWith("\n")).toBe(true);
    expect(Number.parseInt(visibleRoot[1]!)).toBe(visibleRoot[0]!.split("\n").length);
    expect(api!.text).toContain("[not shown: CLAUDE.md; read them from line 1 with the repository read tools]");
    expect(api!.text).not.toMatch(/base-only|worktree-only/);
    expect(rules?.blockFor("pkg/web/b.ts")?.paths).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(rules?.files.find(file => file.path === "AGENTS.md")?.cutAtLoad).toBe(true);
    expect(prefix).toHaveBeenCalledWith(head, "AGENTS.md", { maxBytes: 48_000, maxLines: 48_000 });
    expect(whole).not.toHaveBeenCalled();
    expect(telemetry.event.mock.calls.map(([event]) => event.data?.reason)).toEqual(expect.arrayContaining(["not_regular", "contains_nul", "empty"]));
    const loaded = telemetry.event.mock.calls.find(([event]) => event.message === "project_rules_loaded")?.[0];
    expect(loaded?.data?.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: "AGENTS.md", blobSha: expect.any(String), cutAtLoad: true, chars: 48_000 })]));
    expect(JSON.stringify(loaded)).not.toContain("Document the existing public name");

    prefix.mockRejectedValueOnce(new Error("read unavailable"));
    const recovered = await loadProjectRules(resolver, ["root.ts"], telemetry);
    expect(recovered?.files.map(file => file.path)).toEqual(["CLAUDE.md"]);
    expect(telemetry.event).toHaveBeenCalledWith(expect.objectContaining({ message: "project_rules_skipped", data: { reason: "unreadable" } }));
    await expect(loadProjectRules(resolver, ["root.ts"], telemetry, AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError");
  });

  it("routes only scoped data to Stage 7 and reports redacted artifacts without changing review decisions", async () => {
    const withRules = await runFixture(fixture());
    const without = await runFixture(fixture(false));
    const review = withRules.requests.find(request => request.phase === "review")!.prompt;
    expect(review.indexOf("label=reviewer-hints")).toBeLessThan(review.indexOf("label=project-rules"));
    expect(review.indexOf("label=project-rules")).toBeLessThan(review.indexOf("label=review-hunks"));
    expect(readBlock(review, "project-rules")).toContain(syntheticToken);
    expect(review).toContain("The rules only add things to check");
    expect(withRules.requests.filter(request => request.phase !== "review")).toEqual(without.requests.filter(request => request.phase !== "review"));
    for (const name of ["review-plan.json", "file-filter-decisions.json"] as const) {
      expect(withRules.readArtifact(name)).toBe(without.readArtifact(name));
    }
    const packets = (dir: string) => readdirSync(path.join(dir, "stages", "06-packets", "packets"))
      .sort().map(file => JSON.parse(readFileSync(path.join(dir, "stages", "06-packets", "packets", file), "utf8")) as ReviewPacket);
    expect(packets(withRules.runDir).map(({ projectRules, ...packet }) => {
      expect(projectRules).toContain("[redacted:pattern]");
      return packet;
    })).toEqual(packets(without.runDir));
    expect(withRules.result.runStats?.projectRules).toHaveLength(2);
    expect(withRules.readArtifact("final-review.md")).toContain("**Project rules:**");
    expect(without.readArtifact("final-review.md")).not.toContain("**Project rules:**");
  });

  it("reads the uncommitted snapshot and skips rule loading with verification disabled", async () => {
    const input = fixture();
    writeRepoFile(input.repo, "AGENTS.md", "WORKTREE_RULE_SENTINEL\n");
    const snapshot = await runFixture(input, { uncommitted: true });
    expect(snapshot.requests.filter(request => request.phase === "review").every(({ prompt }) =>
      readBlock(prompt, "project-rules").includes("WORKTREE_RULE_SENTINEL"))).toBe(true);
    const disabled = await runFixture(input, { verify: false });
    expect(disabled.requests.every(({ prompt }) => !prompt.includes("label=project-rules"))).toBe(true);
    expect(disabled.events.some(event => event.message.startsWith("project_rules_"))).toBe(false);
    expect(disabled.result.runStats).not.toHaveProperty("projectRules");
  });

  it("ignores incidental rule filenames and quotations outside candidate claim text", async () => {
    const input = fixture();
    writeRepoFile(input.repo, "AGENTS.md", "Document the CODEGENIE_FAKE_FINDING public export.\n");
    input.head = commitAll(input.repo, "document the public export");
    const run = await runFixture(input, {
      onConverted(finding) {
        finding.evidence.relatedCode = [{ path: "CLAUDE.md", lines: rootQuote, whyRelevant: "Fixture evidence" }];
        finding.suggestedFix = `See CLAUDE.md. ${nestedQuote}`;
      },
      verifier: async (candidate, request) => {
        expect(request.prompt).not.toContain("label=project-rules");
        expect(request.prompt).not.toContain("cites a project rule from a file that does not apply");
        expect(candidate.evidence.relatedCode?.[0]?.lines).toBe(rootQuote);
        return keep();
      }
    });
    expect(run.requests.filter(({ phase }) => phase === "verify").map(({ prompt }) => structuredCandidate(prompt).path))
      .toContain("AGENTS.md");
  });

  it.each(["keep", "revisedAnchor", "legacyAnchor", "independent"] as const)(
    "uses final location for rule claims and preserves independent bugs: %s", async mode => {
      const input = fixture();
      const citations = { "pkg/api/a.ts": nestedQuote, "pkg/web/b.ts": nestedQuote };
      const run = await runFixture(input, { citations, verifier: async (candidate, request) => {
        const inApi = candidate.path === "pkg/api/a.ts";
        if (!inApi) {
          expect(request.prompt).not.toContain("label=project-rules");
          expect(request.prompt).toContain("cites a project rule from a file that does not apply");
          return keep();
        }
        expect(readBlock(request.prompt, "project-rules")).toContain("Keep the API name stable.");
        if (mode === "keep") return keep();
        const web = await readWebAnchor(input);
        if (mode === "revisedAnchor") return { ...keep(), verdict: "revise", revisedAnchor: web };
        const { id: _id, producedBy: _producer, changedLine: _changed, anchor: _anchor, ...content } = candidate;
        const verification = mode === "independent" ? "Independent defect proven by the changed line." : candidate.verification;
        return { ...keep(), verdict: "revise", finalFinding: { ...content, anchor: web, path: web.path, verification } };
      } });
      const findings = [...run.result.findings, ...run.result.summaryOnlyFindings];
      expect(findings).toHaveLength(mode === "keep" || mode === "independent" ? 1 : 0);
      if (mode === "independent") {
        expect(findings[0]?.path).toBe("pkg/web/b.ts");
        expect(findings[0]?.verification).not.toContain(nestedQuote);
      }
      const rejected = run.events.filter(event => event.message === "project_rule_scope_rejected");
      expect(rejected).toHaveLength(mode === "keep" || mode === "independent" ? 1 : 2);
    }
  );

  it.each([true, false])("supplies an applicable block even when another citation is out of scope (strip invalid: %s)", async stripInvalid => {
    const input = fixture();
    const decoratedNested = '**Rule** (`./pkg/api/CLAUDE.md:1`): “Keep the API name stable.”';
    const citations = { "pkg/web/b.ts": stripInvalid ? `${decoratedNested} ${rootQuote}` : `${rootQuote} ${decoratedNested}` };
    const run = await runFixture(input, { citations, verifier: async (candidate, request) => {
      if (candidate.path !== "pkg/web/b.ts") {
        return { verdict: "reject", reason: "Fixture is testing the web candidate only.", requiredEvidencePresent: false, falsePositiveRisk: "low" };
      }
      const block = readBlock(request.prompt, "project-rules");
      expect(block).toContain("Keep the exported name stable.");
      expect(block).not.toContain("pkg/api/CLAUDE.md");
      expect(request.prompt).toContain("cites a project rule from a file that does not apply");
      return stripInvalid
        ? { ...keep(), verdict: "revise", findingUpdates: { verification: rootQuote } }
        : keep();
    } });
    const published = [...run.result.findings, ...run.result.summaryOnlyFindings].find(finding => finding.path === "pkg/web/b.ts");
    if (stripInvalid) expect(published?.verification).toBe(rootQuote);
    else expect(published).toBeUndefined();
    expect(run.events.filter(event => event.message === "project_rule_scope_rejected")).toHaveLength(stripInvalid ? 0 : 1);
  });

  it("allows a verifier to read and cite a rule past the cut", async () => {
    const input = fixture();
    writeRepoFile(input.repo, "AGENTS.md", `${"Document the existing public name.\n".repeat(375)}Keep the exported name stable.\n`);
    input.head = commitAll(input.repo, "long rule file");
    const run = await runFixture(input, { citations: { "pkg/api/a.ts": rootQuote }, verifier: async (candidate, request) => {
      if (candidate.path === "pkg/api/a.ts") {
        const block = readBlock(request.prompt, "project-rules");
        const marker = /AGENTS\.md is cut here; read it from line (\d+)/u.exec(block);
        expect(marker).not.toBeNull();
        expect(block).not.toContain("Keep the exported name stable.");
        expect(parseRuleCitation(candidate.verification)).toEqual({ path: "AGENTS.md", quote: "Keep the exported name stable." });
        const tool = request.tools!.find(tool => tool.name === "read_range")!;
        const data = await tool.execute({
          path: "AGENTS.md", source: { kind: "head" }, startLine: Number(marker![1]), endLine: 376
        }, new AbortController().signal);
        expect(data.text).toContain("Keep the exported name stable.");
      }
      return keep();
    } });
    expect(run.result.findings.some(finding => finding.verification.includes(rootQuote))).toBe(true);
    expect(run.readArtifact("final-review.md")).toContain("(cut in some packets)");
  });
});

function keep() {
  return { verdict: "keep", reason: "Fixture evidence supports the changed line.", requiredEvidencePresent: true, falsePositiveRisk: "low" };
}

async function readWebAnchor(input: ReturnType<typeof fixture>) {
  const { parseDiff } = await import("../src/git/diff-parser.js");
  const git = createGitClient(input.repo);
  const diff = parseDiff(await git.diff(input.base, input.head));
  const file = diff.files.find(file => file.path === "pkg/web/b.ts")!;
  return { path: file.path, line: 1, side: "RIGHT" as const, hunkId: file.hunks[0]!.id };
}
