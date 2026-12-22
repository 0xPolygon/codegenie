import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { createGitClient } from "../src/git/git-client.js";
import { createFakeRunner } from "../src/llm/fake-runner.js";
import type { LlmRunner, LlmStructuredRequest } from "../src/llm/llm-runner.js";
import { runReview } from "../src/pipeline/review-runner.js";
import { loadProjectRules, namedRuleFiles } from "../src/repo/project-rules.js";
import { SourceResolver } from "../src/repo/source-resolver.js";
import { TOTAL_SKILL_CAP } from "../src/skills/prompt-builder.js";
import { canonicalArtifactPath } from "../src/telemetry/run-artifacts.js";
import type { CandidateFinding, CodegenieConfig, ReviewCommandTarget, ReviewPacket, TelemetryEvent } from "../src/types.js";
import { commitAll, initRepo, nullTelemetry, writeRepoFile } from "./helpers/git.js";

const temporaryFolders: string[] = [];
const rootMention = "The change violates the stable name rule in AGENTS.md.";
const nestedMention = "The change violates the stable name rule in pkg/api/CLAUDE.md.";
const scopeWarning = "No project rule file this candidate names applies";
const ruleBlockLabel = "untrusted-data label=project-rules";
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
  ruleMentions?: Record<string, string>;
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
      const mention = opts.ruleMentions?.[packet.path];
      return mention ? { ...result, text: `${result.text}\n${mention}` } : result;
    },
    async runStructured<T>(request: LlmStructuredRequest<T>): Promise<T> {
      requests.push({ phase: request.stage === 7 ? "convert" : request.stage === 9 ? "verify" : "compose", prompt: request.prompt });
      if (request.stage === 9 && opts.verifier) return opts.verifier(structuredCandidate(request.prompt), request) as Promise<T>;
      const result = await fake.runStructured(request);
      if (request.stage === 7) {
        const header = JSON.parse(readBlock(request.prompt, "packet-header")) as { path: string };
        const mention = opts.ruleMentions?.[header.path];
        const submission = result as { findings: CandidateFinding[] };
        for (const finding of submission.findings) opts.onConverted?.(finding);
        if (mention) {
          expect(readBlock(request.prompt, "original-review")).toContain(mention);
          for (const finding of submission.findings) finding.verification += ` ${mention}`;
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
    ["AGENTS.md", ["AGENTS.md"]],
    ["`CLAUDE.md`", ["CLAUDE.md"]],
    ["./AGENTS.md", ["AGENTS.md"]],
    ["pkg/api/CLAUDE.md", ["pkg/api/CLAUDE.md"]],
    ["(AGENTS.md:12)", ["AGENTS.md"]],
    ["See AGENTS.md.", ["AGENTS.md"]],
    ["AGENTS.md/CLAUDE.md", ["AGENTS.md", "CLAUDE.md"]],
    ["AGENTS.md and ./AGENTS.md", ["AGENTS.md"]],
    ["agents.md", []],
    ["MY_AGENTS.md", []],
    ["AGENTS.md.bak", []],
    ["AGENTS.mdx", []],
    ["/abs/AGENTS.md", []],
    ["https://example.com/x/AGENTS.md", []]
  ])("extracts distinct rule-file names from %s", (text, expected) => {
    expect(namedRuleFiles(text)).toEqual(expected);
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

  it("delivers rules when only a related evidence path names a rule file", async () => {
    const input = fixture();
    const run = await runFixture(input, {
      onConverted(finding) {
        if (finding.path === "pkg/api/a.ts") {
          finding.evidence.relatedCode = [{ path: "pkg/api/CLAUDE.md", lines: "Keep the API name stable.", whyRelevant: "Fixture evidence" }];
        }
      }
    });
    const apiPrompt = run.requests.find(({ phase, prompt }) =>
      phase === "verify" && structuredCandidate(prompt).path === "pkg/api/a.ts")!.prompt;
    expect(readBlock(apiPrompt, "project-rules")).toMatch(/^File: pkg\/api\/CLAUDE\.md/u);
    expect(apiPrompt).not.toContain(scopeWarning);
    expect(run.events.filter(({ message }) => message === "project_rules_delivered")).toHaveLength(1);
  });

  it.each([
    ["pkg/web/b.ts", nestedMention, "File: AGENTS.md", true],
    ["pkg/api/a.ts", "The API naming rule is in CLAUDE.md.", "File: pkg/api/CLAUDE.md", false],
    ["pkg/api/a.ts", "The API naming rule is in api/CLAUDE.md.", "File: pkg/api/CLAUDE.md", true],
    ["pkg/web/b.ts", "See AGENTS.md/CLAUDE.md.", "File: AGENTS.md", false],
    ["pkg/web/b.ts", "See AGENTS.md and api/CLAUDE.md.", "File: AGENTS.md", false]
  ])("delivers the block for %s and warns only when none of the named rules applies (%s)", async (file, mention, firstFile, outOfScope) => {
    const run = await runFixture(fixture(), { ruleMentions: { [file]: mention } });
    const prompt = run.requests.find(request => request.phase === "verify" && structuredCandidate(request.prompt).path === file)!.prompt;
    expect(readBlock(prompt, "project-rules").startsWith(firstFile)).toBe(true);
    expect(prompt.includes(scopeWarning)).toBe(outOfScope);
    expect(run.events.filter(({ message }) => message === "project_rules_delivered")).toEqual([
      expect.objectContaining({ stage: 9, file, workerId: expect.any(String), data: {
        candidateId: structuredCandidate(prompt).id,
        paths: file === "pkg/web/b.ts" ? ["AGENTS.md"] : ["pkg/api/CLAUDE.md", "AGENTS.md"],
        outOfScope
      } })
    ]);
  });

  it("warns about out-of-scope names even when no rule block applies to the anchor", async () => {
    const input = fixture(false);
    writeRepoFile(input.repo, "pkg/api/CLAUDE.md", "Keep the API name stable.\n");
    input.head = commitAll(input.repo, "nested rule");
    const run = await runFixture(input, { ruleMentions: { "pkg/web/b.ts": nestedMention } });
    const prompt = run.requests.find(request =>
      request.phase === "verify" && structuredCandidate(request.prompt).path === "pkg/web/b.ts")!.prompt;
    expect(prompt).not.toContain(ruleBlockLabel);
    expect(prompt).toContain(scopeWarning);
    expect(run.events.filter(({ message }) => message === "project_rules_delivered")).toEqual([
      expect.objectContaining({ file: "pkg/web/b.ts", data: {
        candidateId: structuredCandidate(prompt).id, paths: [], outOfScope: true
      } })
    ]);
  });

  it("leaves the verifier prompt alone when no rules are loaded and a candidate names one", async () => {
    const run = await runFixture(fixture(false), { ruleMentions: { "pkg/web/b.ts": rootMention } });
    const prompt = run.requests.find(request =>
      request.phase === "verify" && structuredCandidate(request.prompt).path === "pkg/web/b.ts")!.prompt;
    expect(structuredCandidate(prompt).verification).toContain(rootMention);
    expect(prompt).not.toContain(ruleBlockLabel);
    expect(prompt).not.toContain(scopeWarning);
    expect(run.events.some(({ message }) => message === "project_rules_delivered")).toBe(false);
  });

  it("publishes a verifier's revised location without a second rule scope decision", async () => {
    const input = fixture();
    const web = await readWebAnchor(input);
    const run = await runFixture(input, {
      ruleMentions: { "pkg/api/a.ts": nestedMention },
      verifier: async (candidate, request) => {
        if (candidate.path !== "pkg/api/a.ts") {
          return { verdict: "reject", reason: "Fixture only moves the API candidate.", requiredEvidencePresent: false, falsePositiveRisk: "low" };
        }
        expect(readBlock(request.prompt, "project-rules")).toContain("Keep the API name stable.");
        return { ...keep(), verdict: "revise", revisedAnchor: web };
      }
    });
    expect([...run.result.findings, ...run.result.summaryOnlyFindings]).toEqual([
      expect.objectContaining({ anchor: expect.objectContaining(web), verification: expect.stringContaining(nestedMention) })
    ]);
  });

  it("allows a verifier to read a named rule file past the cut", async () => {
    const input = fixture();
    writeRepoFile(input.repo, "AGENTS.md", `${"Document the existing public name.\n".repeat(375)}Keep the exported name stable.\n`);
    input.head = commitAll(input.repo, "long rule file");
    const run = await runFixture(input, { ruleMentions: { "pkg/api/a.ts": rootMention }, verifier: async (candidate, request) => {
      if (candidate.path === "pkg/api/a.ts") {
        const block = readBlock(request.prompt, "project-rules");
        const marker = /AGENTS\.md is cut here; read it from line (\d+)/u.exec(block);
        expect(marker).not.toBeNull();
        expect(block).not.toContain("Keep the exported name stable.");
        expect(candidate.verification).toContain(rootMention);
        const tool = request.tools!.find(tool => tool.name === "read_range")!;
        const data = await tool.execute({
          path: "AGENTS.md", source: { kind: "head" }, startLine: Number(marker![1]), endLine: 376
        }, new AbortController().signal);
        expect(data.text).toContain("Keep the exported name stable.");
      }
      return keep();
    } });
    expect(run.result.findings.some(finding => finding.verification.includes(rootMention))).toBe(true);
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
