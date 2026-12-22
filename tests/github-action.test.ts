import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  DEFAULT_ALLOWED_ASSOCIATIONS,
  DEFAULT_TRIGGER_PHRASE,
  decideTrigger,
  matchesTriggerPhrase,
  requestedAliasFromComment
} from "../src/github-action/event-gate.js";
import {
  applyLlmApiKey,
  executeGitHubActionCommand,
  parseGitHubActionArgs,
  parseModelSpec,
  toRunReviewResult
} from "../src/github-action/entrypoint.js";
import type { IssueComment, IssueCommentClient } from "../src/github-action/issue-comments.js";
import { createIssueCommentClient } from "../src/github-action/issue-comments.js";
import { appendStatusCommentMarker, STATUS_COMMENT_MARKER } from "../src/github-action/marker.js";
import { createStatusCommentController } from "../src/github-action/status-comment.js";
import {
  parseModelAliases,
  parseStageModels,
  renderUnknownAliasReply,
  resolveModelConfig,
  selectModel
} from "../src/github-action/models.js";
import { ISSUE_COMMENT_MAX_CHARS, TRUNCATION_DISCLOSURE } from "../src/github-action/render.js";
import { parseReviewCommand } from "../src/cli/review-command.js";
import { createGitHubClient } from "../src/github/github-client.js";
import type { runGh } from "../src/git/subprocess.js";
import * as reviewRunner from "../src/pipeline/review-runner.js";
import type { ReviewResult } from "../src/types.js";
import { CodegenieError } from "../src/util/errors.js";
import { createPiRunner } from "../src/llm/pi-runner.js";
import { SCHEMA_VERSIONS, SubmitPacketReviewSchema } from "../src/llm/schemas.js";
import { renderCodegenieError } from "../src/cli/render-error.js";
import { nullTelemetry } from "./helpers/git.js";

type RunGh = typeof runGh;

const RULES = {
  triggerPhrase: DEFAULT_TRIGGER_PHRASE,
  onPullRequest: true,
  allowedAssociations: [...DEFAULT_ALLOWED_ASSOCIATIONS],
  allowedUsers: [] as string[]
};

function pullRequestPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "opened",
    repository: { full_name: "acme/widgets" },
    pull_request: {
      number: 7,
      draft: false,
      author_association: "MEMBER",
      user: { login: "alice", type: "User" },
      head: { repo: { full_name: "acme/widgets" } },
      ...overrides
    }
  };
}

function issueCommentPayload(overrides: { body?: string; association?: string; login?: string; userType?: string } = {}): Record<string, unknown> {
  return {
    action: "created",
    repository: { full_name: "acme/widgets" },
    issue: { number: 7, pull_request: { url: "https://api.github.com/repos/acme/widgets/pulls/7" } },
    comment: {
      body: overrides.body ?? "codegenie review",
      author_association: overrides.association ?? "COLLABORATOR",
      user: { login: overrides.login ?? "alice", type: overrides.userType ?? "User" }
    }
  };
}

describe("github-action event gate", () => {
  it("runs on pull_request opened and synchronize by allowed associations", () => {
    expect(decideTrigger("pull_request", pullRequestPayload(), RULES)).toMatchObject({
      run: true,
      lane: "pull_request",
      prNumber: 7,
      actor: "alice",
      actorAllowlisted: false
    });
    const payload = pullRequestPayload();
    payload.action = "synchronize";
    expect(decideTrigger("pull_request", payload, RULES)).toMatchObject({ run: true });
    payload.action = "ready_for_review";
    expect(decideTrigger("pull_request", payload, RULES)).toMatchObject({ run: true });
  });

  it("skips comment triggers on closed pull requests", () => {
    const closed = issueCommentPayload();
    (closed.issue as Record<string, unknown>).state = "closed";
    expect(decideTrigger("issue_comment", closed, RULES)).toMatchObject({
      run: false,
      reason: "pull request is closed"
    });
  });

  it("skips unsupported events, actions, drafts, and disabled lane", () => {
    expect(decideTrigger("push", {}, RULES)).toMatchObject({ run: false, reason: expect.stringContaining("unsupported event") });
    const closed = pullRequestPayload();
    closed.action = "closed";
    expect(decideTrigger("pull_request", closed, RULES)).toMatchObject({ run: false });
    expect(decideTrigger("pull_request", pullRequestPayload({ draft: true }), RULES)).toMatchObject({
      run: false,
      reason: "draft pull request"
    });
    expect(decideTrigger("pull_request", pullRequestPayload(), { ...RULES, onPullRequest: false })).toMatchObject({ run: false });
  });

  it("skips fork pull requests with a comment-lane pointer", () => {
    const fork = pullRequestPayload({ head: { repo: { full_name: "mallory/widgets" } } });
    expect(decideTrigger("pull_request", fork, RULES)).toMatchObject({
      run: false,
      reason: expect.stringContaining("comment trigger lane")
    });
  });

  it("allows CONTRIBUTOR and FIRST_TIME_CONTRIBUTOR by default", () => {
    expect(
      decideTrigger("pull_request", pullRequestPayload({ author_association: "CONTRIBUTOR" }), RULES)
    ).toMatchObject({ run: true, association: "CONTRIBUTOR" });
    expect(
      decideTrigger(
        "pull_request",
        pullRequestPayload({ author_association: "FIRST_TIME_CONTRIBUTOR" }),
        RULES
      )
    ).toMatchObject({ run: true, association: "FIRST_TIME_CONTRIBUTOR" });
  });

  it("gates by association with an allowed-users override that skips the live check", () => {
    const outsider = pullRequestPayload({ author_association: "NONE", user: { login: "mallory", type: "User" } });
    expect(decideTrigger("pull_request", outsider, RULES)).toMatchObject({ run: false });
    expect(decideTrigger("pull_request", outsider, { ...RULES, allowedUsers: ["Mallory"] })).toMatchObject({
      run: true,
      actorAllowlisted: true
    });
  });

  it("runs on matching PR comments and ignores bots, non-PR issues, and non-matching bodies", () => {
    expect(decideTrigger("issue_comment", issueCommentPayload(), RULES)).toMatchObject({
      run: true,
      lane: "issue_comment",
      prNumber: 7
    });
    expect(decideTrigger("issue_comment", issueCommentPayload({ body: "codegenie review please" }), RULES)).toMatchObject({ run: true });
    expect(decideTrigger("issue_comment", issueCommentPayload({ body: "please codegenie review" }), RULES)).toMatchObject({ run: false });
    expect(decideTrigger("issue_comment", issueCommentPayload({ userType: "Bot", login: "otherbot[bot]" }), RULES)).toMatchObject({
      run: false,
      reason: expect.stringContaining("bot actor")
    });
    const notPr = issueCommentPayload();
    notPr.issue = { number: 7 };
    expect(decideTrigger("issue_comment", notPr, RULES)).toMatchObject({ run: false });
  });

  it("matches the trigger phrase exactly, never as a word prefix", () => {
    expect(matchesTriggerPhrase("codegenie review", "codegenie review")).toBe(true);
    expect(matchesTriggerPhrase("  codegenie review \n", "codegenie review")).toBe(true);
    expect(matchesTriggerPhrase("codegenie review --depth deep", "codegenie review")).toBe(true);
    expect(matchesTriggerPhrase("codegenie reviews", "codegenie review")).toBe(false);
    expect(matchesTriggerPhrase("I think codegenie review is neat", "codegenie review")).toBe(false);
    expect(matchesTriggerPhrase("anything", "")).toBe(false);
  });

  it("extracts a requested alias from the phrase's own line only", () => {
    expect(requestedAliasFromComment("codegenie review opus", "codegenie review")).toBe("opus");
    expect(requestedAliasFromComment("  codegenie review OPUS please\n", "codegenie review")).toBe("opus");
    expect(requestedAliasFromComment("codegenie review\tglm", "codegenie review")).toBe("glm");
    expect(requestedAliasFromComment("codegenie review", "codegenie review")).toBeUndefined();
    expect(requestedAliasFromComment("codegenie review\n\nfocus on auth", "codegenie review")).toBeUndefined();
    expect(requestedAliasFromComment("codegenie review   \r\nopus", "codegenie review")).toBeUndefined();
    expect(requestedAliasFromComment("codegenie reviewopus", "codegenie review")).toBeUndefined();
    expect(requestedAliasFromComment("please codegenie review opus", "codegenie review")).toBeUndefined();
    // Surrounding quotes/backticks/brackets and trailing punctuation are stripped.
    expect(requestedAliasFromComment("codegenie review `opus`", "codegenie review")).toBe("opus");
    expect(requestedAliasFromComment("codegenie review opus.", "codegenie review")).toBe("opus");
    expect(requestedAliasFromComment("codegenie review \"GLM\"!", "codegenie review")).toBe("glm");
    expect(requestedAliasFromComment("codegenie review (deep-seek),", "codegenie review")).toBe("deep-seek");
    expect(requestedAliasFromComment("codegenie review gpt-5.5", "codegenie review")).toBe("gpt-5.5");
    expect(requestedAliasFromComment("codegenie review ...", "codegenie review")).toBeUndefined();

    expect(decideTrigger("issue_comment", issueCommentPayload({ body: "codegenie review GLM" }), RULES)).toMatchObject({
      run: true,
      requestedAlias: "glm"
    });
    expect(decideTrigger("issue_comment", issueCommentPayload(), RULES)).not.toHaveProperty("requestedAlias");
    expect(decideTrigger("pull_request", pullRequestPayload(), RULES)).not.toHaveProperty("requestedAlias");
  });
});

const MODELS = [
  "luna:     openrouter/openai/gpt-6-luna:xhigh",
  "deepseek: openrouter/deepseek/deepseek-v4.1-flash:max",
  "opus:     anthropic/claude-opus-5"
].join("\n");

describe("github-action model aliases", () => {
  it("parses a flat alias block with comments, quotes, blank lines and mixed case", () => {
    const aliases = parseModelAliases([
      "# models for this repo",
      "Luna: openrouter/openai/gpt-6-luna:xhigh",
      "",
      "\"opus\": \"anthropic/claude-opus-5\"   # default reasoning",
      "free:     openrouter/cohere/north-mini-code:free",
      "freehigh: openrouter/cohere/north-mini-code:free:high",
      "freelow:  openrouter/cohere/north-mini-code:free:low",
      "typo:     anthropic/claude-opus-5:hgh"
    ].join("\n"));
    expect([...aliases.keys()]).toEqual(["luna", "opus", "free", "freehigh", "freelow", "typo"]);
    expect(aliases.get("luna")).toEqual({ provider: "openrouter", model: "openai/gpt-6-luna", reasoning: "xhigh" });
    expect(aliases.get("opus")).toEqual({ provider: "anthropic", model: "claude-opus-5", reasoning: "high" });
    // Only recognized reasoning suffixes split; other suffixes stay in the id.
    expect(aliases.get("free")).toEqual({ provider: "openrouter", model: "cohere/north-mini-code:free", reasoning: "high" });
    expect(aliases.get("freehigh")).toEqual({ provider: "openrouter", model: "cohere/north-mini-code:free", reasoning: "high" });
    expect(aliases.get("freelow")).toEqual({ provider: "openrouter", model: "cohere/north-mini-code:free", reasoning: "low" });
    // A typo'd level is left for selected-model lookup, not rejected here.
    expect(aliases.get("typo")).toEqual({ provider: "anthropic", model: "claude-opus-5:hgh", reasoning: "high" });
    expect(parseModelAliases("   \n").size).toBe(0);
    // Numeric-looking names are names, not YAML numbers.
    expect([...parseModelAliases("405: openrouter/meta-llama/llama-3.1-405b-instruct\n1.5: anthropic/claude-opus-5").keys()])
      .toEqual(["405", "1.5"]);
  });

  it("rejects malformed alias blocks with line-level errors that never echo values", () => {
    const cases: Array<[string, RegExp]> = [
      ["Opus: anthropic/claude-opus-5\nopus: anthropic/claude-sonnet-5", /line 2: duplicate alias opus/u],
      ["-bad: anthropic/claude-opus-5", /line 1: alias names must match/u],
      ["bad.: anthropic/claude-opus-5", /line 1: alias names must match/u],
      ["bad-: anthropic/claude-opus-5", /line 1: alias names must match/u],
      ["has space: anthropic/claude-opus-5", /line 1: alias names must match/u],
      ["opus:\n  model: anthropic/claude-opus-5", /line 1: alias opus must map to a provider\/model/u],
      ["opus: [anthropic/claude-opus-5]", /line 1: alias opus must map to a provider\/model/u],
      ["base: &spec anthropic/claude-opus-5\nopus: *spec", /line 2: alias opus must map to a provider\/model/u],
      ["- anthropic/claude-opus-5", /must be a mapping/u],
      ["opus: claude-opus-5", /line 1: alias opus needs a provider prefix/u],
      ["opus: nope/claude-opus-5", /line 1: alias opus names unknown provider nope/u],
      ["opus: /claude-opus-5", /line 1: alias opus must be provider\/model/u]
    ];
    for (const [text, pattern] of cases) {
      expect(() => parseModelAliases(text), text).toThrow(pattern);
    }
    let caught: unknown;
    try {
      parseModelAliases("ok: anthropic/claude-opus-5\nbad: \"sk-ant-unterminated-secret");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "invalid_args", message: expect.stringMatching(/invalid YAML at line 2/u) });
    expect(String((caught as Error).message)).not.toContain("sk-ant-unterminated-secret");
  });

  it("resolves the default from an alias or a full spec, and keeps the no-models behavior", () => {
    const aliases = parseModelAliases(MODELS);
    expect(resolveModelConfig("LUNA", aliases).defaultModel).toEqual({
      alias: "luna",
      spec: { provider: "openrouter", model: "openai/gpt-6-luna", reasoning: "xhigh" }
    });
    expect(resolveModelConfig("openai/gpt-5.5", aliases).defaultModel).toEqual({
      spec: { provider: "openai", model: "gpt-5.5", reasoning: "high" }
    });
    expect(() => resolveModelConfig("sonnet", aliases)).toThrow(/not one of the configured model aliases/u);
    expect(() => resolveModelConfig("", aliases)).toThrow(/--models requires --model/u);
    // Without models, `model` parses exactly as before (provider-less allowed).
    expect(resolveModelConfig("opus", new Map()).defaultModel).toEqual({ spec: { model: "opus", reasoning: "high" } });
    expect(resolveModelConfig(" ", new Map()).defaultModel).toBeUndefined();
  });

  it("selects the requested alias, ignores tokens without models, and lists names for unknowns", () => {
    const config = resolveModelConfig("luna", parseModelAliases(MODELS));
    expect(selectModel(config, undefined)).toEqual({ kind: "selected", selection: config.defaultModel });
    expect(selectModel(config, "opus")).toMatchObject({ kind: "selected", selection: { alias: "opus" } });
    expect(selectModel(config, "opsu")).toEqual({ kind: "unknown_alias" });
    const legacy = resolveModelConfig("openrouter/deepseek/deepseek-v4.1-flash:max", new Map());
    expect(selectModel(legacy, "opsu")).toEqual({ kind: "selected", selection: legacy.defaultModel });
    expect(renderUnknownAliasReply(config)).toBe(
      "**🧞 Codegenie**: unknown model. Available: `luna` (default), `deepseek`, `opus`."
    );
    expect(renderUnknownAliasReply(resolveModelConfig("openai/gpt-5.5", parseModelAliases(MODELS)))).toBe(
      "**🧞 Codegenie**: unknown model. Available: `luna`, `deepseek`, `opus`."
    );
  });

  it("keeps model and models raw at flag parsing; they are validated after the trigger gate", () => {
    // Validation happens in the entrypoint (see "validates model and models
    // only for real triggers"), so parsing never throws on these values.
    expect(parseGitHubActionArgs(["--models", "opus: [broken", "--model", "sonnet"])).toMatchObject({
      modelInput: "sonnet",
      modelsInput: "opus: [broken"
    });
    // The composite action always forwards both flags, possibly empty.
    expect(parseGitHubActionArgs(["--model", "", "--models", ""])).toMatchObject({ modelInput: "", modelsInput: "" });
  });
});

type FakeCommentCall =
  | { kind: "list"; issueNumber: number }
  | { kind: "create"; issueNumber: number; body: string }
  | { kind: "update"; commentId: number; body: string }
  | { kind: "permission"; login: string }
  | { kind: "viewer" };

function createFakeComments(opts: {
  existing?: IssueComment[];
  permission?: string;
  failUpdates?: boolean;
  failUpdateError?: unknown;
  viewerLogin?: string;
} = {}): { client: IssueCommentClient; calls: FakeCommentCall[] } {
  const calls: FakeCommentCall[] = [];
  let nextId = 100;
  const client: IssueCommentClient = {
    async listComments(issueNumber) {
      calls.push({ kind: "list", issueNumber });
      return opts.existing ?? [];
    },
    async createComment(issueNumber, body) {
      calls.push({ kind: "create", issueNumber, body });
      nextId += 1;
      return { id: nextId, body, author: "codegenie[bot]", authorType: "Bot" };
    },
    async updateComment(commentId, body) {
      calls.push({ kind: "update", commentId, body });
      if (opts.failUpdateError !== undefined) {
        throw opts.failUpdateError;
      }
      if (opts.failUpdates === true) {
        throw new CodegenieError("github_post_failed", "boom");
      }
    },
    async getCollaboratorPermission(login) {
      calls.push({ kind: "permission", login });
      return opts.permission ?? "write";
    },
    async getViewerLogin() {
      calls.push({ kind: "viewer" });
      return opts.viewerLogin;
    }
  };
  return { client, calls };
}

const BOT = "codegenie[bot]";

function stageEvent(message: "stage_started" | "stage_completed", stage: number): Parameters<ReturnType<typeof createStatusCommentController>["onTelemetryEvent"]>[0] {
  return { stage: stage as 1, level: "info", message };
}

function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("status comment controller", () => {
  it("creates the comment when none exists and reclaims its own marker comment on rerun", async () => {
    const fresh = createFakeComments();
    const controller = createStatusCommentController({ comments: fresh.client, prNumber: 7, ownLogin: BOT });
    const claimed = await controller.claim();
    expect(claimed.author).toBe(BOT);
    expect(fresh.calls[1]).toMatchObject({ kind: "create", issueNumber: 7 });
    expect((fresh.calls[1] as { body: string }).body).toContain(STATUS_COMMENT_MARKER);
    expect(controller.stats().claimed).toBe("created");

    const rerun = createFakeComments({
      existing: [
        { id: 1, body: `spoof ${STATUS_COMMENT_MARKER}`, author: "mallory" },
        { id: 2, body: `old status ${STATUS_COMMENT_MARKER}`, author: "Codegenie[bot]" }
      ]
    });
    const rerunController = createStatusCommentController({ comments: rerun.client, prNumber: 7, ownLogin: BOT });
    const reclaimed = await rerunController.claim();
    expect(reclaimed.commentId).toBe(2);
    expect(rerunController.stats().claimed).toBe("reclaimed");
    expect(rerun.calls[1]).toMatchObject({ kind: "update", commentId: 2 });
  });

  it("never reclaims marker comments from humans or other bots — exact author match only", async () => {
    const human = createFakeComments({
      existing: [{ id: 1, body: `spoof ${STATUS_COMMENT_MARKER}`, author: "mallory" }]
    });
    const humanController = createStatusCommentController({ comments: human.client, prNumber: 7, ownLogin: "codebot" });
    await humanController.claim();
    expect(humanController.stats().claimed).toBe("created");

    const foreignBot = createFakeComments({
      existing: [{ id: 3, body: `other app ${STATUS_COMMENT_MARKER}`, author: "other-app[bot]" }]
    });
    const foreignController = createStatusCommentController({ comments: foreignBot.client, prNumber: 7, ownLogin: "github-actions[bot]" });
    await foreignController.claim();
    expect(foreignController.stats().claimed).toBe("created");
  });

  it("throttles fast events, then flushes the latest state on the trailing edge", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeComments();
      const controller = createStatusCommentController({
        comments: fake.client,
        prNumber: 7,
        ownLogin: BOT,
        minEditIntervalMs: 10_000
      });
      await controller.claim();

      // stages 1-4 complete fast, all inside the throttle window
      controller.onTelemetryEvent(stageEvent("stage_started", 1));
      controller.onTelemetryEvent(stageEvent("stage_completed", 1));
      controller.onTelemetryEvent(stageEvent("stage_started", 5));
      expect(fake.calls.filter((call) => call.kind === "update")).toHaveLength(0);
      expect(controller.stats().throttledCount).toBe(3);

      // the trailing-edge flush lands the LATEST state without another event
      await vi.advanceTimersByTimeAsync(10_100);
      const updates = fake.calls.filter((call) => call.kind === "update") as Array<{ body: string }>;
      expect(updates).toHaveLength(1);
      expect(updates[0]?.body).toContain("- [x] Resolving input");
      expect(updates[0]?.body).toContain("- [ ] **Planning review (deterministic)**");
      expect(updates[0]?.body).toContain("- [ ] Verifying findings");
      expect(controller.stats().editCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not poll while a progress PATCH is in flight and flushes once after it settles", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const fake = createFakeComments();
      const firstPatch = deferred();
      let patchCount = 0;
      fake.client.updateComment = async (commentId, body) => {
        fake.calls.push({ kind: "update", commentId, body });
        patchCount += 1;
        if (patchCount === 1) {
          await firstPatch.promise;
        }
      };
      const controller = createStatusCommentController({
        comments: fake.client,
        prNumber: 7,
        ownLogin: BOT,
        minEditIntervalMs: 1_000
      });
      await controller.claim();

      await vi.advanceTimersByTimeAsync(1_000);
      controller.onTelemetryEvent(stageEvent("stage_started", 1));
      controller.onTelemetryEvent(stageEvent("stage_completed", 1));
      controller.onTelemetryEvent(stageEvent("stage_started", 2));
      expect(fake.calls.filter((call) => call.kind === "update")).toHaveLength(1);
      expect(controller.stats().throttledCount).toBe(2);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(fake.calls.filter((call) => call.kind === "update")).toHaveLength(1);
      expect(controller.stats().throttledCount).toBe(2);

      firstPatch.resolve();
      await vi.advanceTimersByTimeAsync(50);
      const updates = fake.calls.filter((call) => call.kind === "update") as Array<{ body: string }>;
      expect(updates).toHaveLength(2);
      expect(updates[1]?.body).toContain("- [ ] **Parsing diff**");
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a timer-driven progress failure without blocking the terminal edit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const fake = createFakeComments();
      let failProgress = true;
      fake.client.updateComment = async (commentId, body) => {
        fake.calls.push({ kind: "update", commentId, body });
        if (failProgress) {
          throw new CodegenieError("github_post_failed", "progress failed");
        }
      };
      const controller = createStatusCommentController({
        comments: fake.client,
        prNumber: 7,
        ownLogin: BOT,
        minEditIntervalMs: 1_000
      });
      await controller.claim();
      controller.onTelemetryEvent(stageEvent("stage_started", 1));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(controller.stats().editFailures).toBe(1);

      failProgress = false;
      await controller.finalizeSuccess("# final report");
      expect(controller.stats()).toMatchObject({ terminalState: "report", editCount: 1, editFailures: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("supersedes a pending flush and seals the terminal state against late telemetry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const fake = createFakeComments();
      const controller = createStatusCommentController({
        comments: fake.client,
        prNumber: 7,
        ownLogin: BOT,
        minEditIntervalMs: 1_000
      });
      await controller.claim();
      controller.onTelemetryEvent(stageEvent("stage_started", 1));
      await controller.finalizeSuccess("# final report");
      const updatesBeforeLateEvent = fake.calls.filter((call) => call.kind === "update").length;

      controller.onTelemetryEvent(stageEvent("stage_started", 2));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fake.calls.filter((call) => call.kind === "update")).toHaveLength(updatesBeforeLateEvent);
      expect(updatesBeforeLateEvent).toBe(1);
      expect(controller.stats().terminalState).toBe("report");
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes headless after repeated edit failures but still lands the terminal edit", async () => {
    let failUpdates = true;
    const logs: string[] = [];
    const calls: FakeCommentCall[] = [];
    const client: IssueCommentClient = {
      async listComments() {
        return [];
      },
      async createComment(issueNumber, body) {
        calls.push({ kind: "create", issueNumber, body });
        return { id: 9, body, author: BOT };
      },
      async updateComment(commentId, body) {
        calls.push({ kind: "update", commentId, body });
        if (failUpdates) {
          throw new CodegenieError("github_post_failed", "boom");
        }
      },
      async getCollaboratorPermission() {
        return "write";
      },
      async getViewerLogin() {
        return undefined;
      }
    };
    const controller = createStatusCommentController({
      comments: client,
      prNumber: 7,
      ownLogin: BOT,
      minEditIntervalMs: 0,
      maxConsecutiveEditFailures: 2,
      log: (message) => {
        logs.push(message);
      }
    });
    await controller.claim();

    for (const stage of [1, 2, 3, 4]) {
      controller.onTelemetryEvent(stageEvent("stage_started", stage));
      await controller.settle();
    }
    expect(controller.stats().editFailures).toBe(2);
    expect(calls.filter((call) => call.kind === "update")).toHaveLength(2);

    failUpdates = false;
    await controller.finalizeSuccess("# review\n\nall good");
    expect(calls.filter((call) => call.kind === "update")).toHaveLength(3);
    expect(controller.stats().terminalState).toBe("report");
    expect(logs.some((line) => line.includes("progress edit failed"))).toBe(true);
    expect(logs.some((line) => line.includes("headless"))).toBe(true);
  });

  it("sanitizes the terminal report, appends the marker after sanitization, and links the run", async () => {
    const fake = createFakeComments();
    const controller = createStatusCommentController({
      comments: fake.client,
      prNumber: 7,
      ownLogin: BOT,
      runUrl: "https://github.com/acme/widgets/actions/runs/42"
    });
    await controller.claim();
    await controller.finalizeSuccess("# review\n\nUnicode café 🧞; ping @alice <!-- sneaky --> done");
    const terminal = fake.calls.at(-1) as { body: string };
    expect(terminal.body).toContain("`@alice`");
    expect(terminal.body).not.toContain("sneaky");
    expect(terminal.body).toContain(STATUS_COMMENT_MARKER);
    expect(terminal.body).toContain("actions/runs/42");
    expect(terminal.body.indexOf(STATUS_COMMENT_MARKER)).toBeGreaterThan(terminal.body.indexOf("done"));
    expect(controller.stats().terminalState).toBe("report");
    const terminalBytes = Buffer.byteLength(terminal.body, "utf8");
    expect(terminalBytes).toBeGreaterThan(terminal.body.length);
    expect(controller.stats()).toMatchObject({
      finalBodyBytes: terminalBytes,
      finalBodyBytesBeforeCap: terminalBytes
    });
  });

  it("caps oversized terminal reports with a disclosure", async () => {
    const fake = createFakeComments();
    const controller = createStatusCommentController({ comments: fake.client, prNumber: 7, ownLogin: BOT });
    await controller.claim();
    const report = `# review\n\n${"é🧞 finding line\n".repeat(9_000)}`;
    await controller.finalizeSuccess(report);
    const terminal = fake.calls.at(-1) as { body: string };
    expect(terminal.body.length).toBeLessThanOrEqual(ISSUE_COMMENT_MAX_CHARS);
    expect(terminal.body).toContain(TRUNCATION_DISCLOSURE);
    expect(terminal.body).toContain(STATUS_COMMENT_MARKER);
    expect(controller.stats().terminalState).toBe("report_truncated");
    expect(controller.stats().finalBodyBytes).toBe(Buffer.byteLength(terminal.body, "utf8"));
    expect(controller.stats().finalBodyBytesBeforeCap).toBe(
      Buffer.byteLength(appendStatusCommentMarker(report), "utf8")
    );
    expect(controller.stats().finalBodyBytesBeforeCap).toBeGreaterThan(controller.stats().finalBodyBytes ?? 0);
  });

  it("posts a failure terminal state and reports edit failure without throwing", async () => {
    const ok = createFakeComments();
    const controller = createStatusCommentController({ comments: ok.client, prNumber: 7, ownLogin: BOT });
    await controller.claim();
    await expect(controller.finalizeFailure("échec_🧞")).resolves.toBe(true);
    const terminal = ok.calls.at(-1) as { body: string };
    expect(terminal.body).toContain("`échec_🧞`");
    expect(controller.stats().terminalState).toBe("failure");
    const failureBytes = Buffer.byteLength(terminal.body, "utf8");
    expect(failureBytes).toBeGreaterThan(terminal.body.length);
    expect(controller.stats()).toMatchObject({
      finalBodyBytes: failureBytes,
      finalBodyBytesBeforeCap: failureBytes
    });

    const failing = createFakeComments({ failUpdates: true });
    const failingController = createStatusCommentController({ comments: failing.client, prNumber: 7, ownLogin: BOT });
    // claim's initial write is a create, which succeeds even when updates fail
    failing.calls.length = 0;
    await failingController.claim();
    await expect(failingController.finalizeFailure("timeout")).resolves.toBe(false);
    expect(failingController.stats()).toMatchObject({
      terminalState: "failure",
      editFailures: 1,
      finalBodyBytes: expect.any(Number),
      finalBodyBytesBeforeCap: expect.any(Number)
    });
    expect(failingController.stats().finalBodyBytes).toBe(failingController.stats().finalBodyBytesBeforeCap);
  });
});

describe("github-action entrypoint", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "codegenie-gha-"));

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function actionEnv(payload: Record<string, unknown>, eventName: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const eventPath = path.join(scratch, `event-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(eventPath, JSON.stringify(payload));
    return {
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REPOSITORY: "acme/widgets",
      GITHUB_RUN_ID: "42",
      GITHUB_SERVER_URL: "https://github.com",
      ...extra
    };
  }

  it("skips without touching GitHub when the trigger does not match", async () => {
    const fake = createFakeComments();
    let output = "";
    await executeGitHubActionCommand([], {
      env: actionEnv(issueCommentPayload({ body: "nice PR!" }), "issue_comment"),
      issueComments: fake.client,
      writeOutput: (text) => {
        output += text;
      },
      runReview: async () => {
        throw new Error("review must not run");
      }
    });
    expect(output).toContain("skipped");
    expect(fake.calls).toHaveLength(0);
  });

  it("skips when the live permission check denies the actor", async () => {
    const fake = createFakeComments({ permission: "read" });
    let output = "";
    await executeGitHubActionCommand([], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: fake.client,
      writeOutput: (text) => {
        output += text;
      },
      runReview: async () => {
        throw new Error("review must not run");
      }
    });
    expect(output).toContain("lacks repository write access");
    expect(fake.calls).toEqual([{ kind: "permission", login: "alice" }]);
  });

  it("treats a 404 permission response as a skip but surfaces other permission-check errors", async () => {
    const notFound = createFakeComments();
    notFound.client.getCollaboratorPermission = async () => {
      throw new CodegenieError("gh_auth_failed", "gh: Not Found (HTTP 404)");
    };
    let output = "";
    await executeGitHubActionCommand([], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: notFound.client,
      writeOutput: (text) => {
        output += text;
      },
      runReview: async () => {
        throw new Error("review must not run");
      }
    });
    expect(output).toContain("lacks repository write access");

    const badToken = createFakeComments();
    badToken.client.getCollaboratorPermission = async () => {
      throw new CodegenieError("gh_auth_failed", "gh: Bad credentials (HTTP 401)");
    };
    await expect(
      executeGitHubActionCommand([], {
        env: actionEnv(issueCommentPayload(), "issue_comment"),
        issueComments: badToken.client,
        writeOutput: () => undefined,
        runReview: async () => {
          throw new Error("review must not run");
        }
      })
    ).rejects.toMatchObject({ code: "gh_auth_failed" });
  });

  it("uses the authoritative event gate and live permission check in preflight mode", async () => {
    async function preflight(
      payload: Record<string, unknown>,
      comments: ReturnType<typeof createFakeComments>,
      args: string[] = []
    ): Promise<Record<string, string>> {
      const outputPath = path.join(scratch, `output-${Math.random().toString(36).slice(2)}.txt`);
      await executeGitHubActionCommand(["--preflight-only", "true", ...args], {
        env: actionEnv(payload, "issue_comment", { GITHUB_OUTPUT: outputPath, GITHUB_ACTIONS: "true" }),
        issueComments: comments.client,
        writeOutput: () => undefined,
        runReview: async () => {
          throw new Error("preflight must not run a review");
        }
      });
      return Object.fromEntries(
        readFileSync(outputPath, "utf8").trim().split("\n").map((line) => line.split("=", 2) as [string, string])
      );
    }

    const leadingWhitespace = createFakeComments({ permission: "write" });
    await expect(preflight(issueCommentPayload({ body: "  codegenie review\n" }), leadingWhitespace)).resolves.toMatchObject({
      "should-run": "true",
      "pr-number": "7"
    });
    expect(leadingWhitespace.calls).toEqual([{ kind: "permission", login: "alice" }]);

    const prefix = createFakeComments();
    await expect(preflight(issueCommentPayload({ body: "codegenie reviewer" }), prefix)).resolves.toEqual({ "should-run": "false" });
    expect(prefix.calls).toHaveLength(0);

    const customPhrase = createFakeComments();
    await expect(
      preflight(issueCommentPayload({ body: "review now", association: "NONE", login: "release-bot" }), customPhrase, [
        "--trigger-phrase", "review now",
        "--allowed-users", "release-bot"
      ])
    ).resolves.toMatchObject({ "should-run": "true", "pr-number": "7" });
    expect(customPhrase.calls).toHaveLength(0);

    const narrowed = createFakeComments({ permission: "write" });
    await expect(
      preflight(issueCommentPayload({ association: "COLLABORATOR" }), narrowed, ["--allowed-associations", "OWNER,MEMBER"])
    ).resolves.toEqual({ "should-run": "false" });
    expect(narrowed.calls).toHaveLength(0);

    const triageCollaborator = createFakeComments({ permission: "read" });
    await expect(preflight(issueCommentPayload({ association: "COLLABORATOR" }), triageCollaborator)).resolves.toEqual({
      "should-run": "false"
    });
    expect(triageCollaborator.calls).toEqual([{ kind: "permission", login: "alice" }]);
  });

  it("runs the full lifecycle: claim, progress edits, terminal report, identity injection, artifacts", async () => {
    const fake = createFakeComments();
    const runDir = mkdtempSync(path.join(scratch, "run-"));
    const reportPath = path.join(scratch, "report.md");
    const env = actionEnv(issueCommentPayload(), "issue_comment", { CODEGENIE_REPORT_PATH: reportPath });
    let reviewArgv: string[] = [];
    let output = "";

    await executeGitHubActionCommand(["--lens", "security"], {
      env,
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: (text) => {
        output += text;
      },
      runReview: async (argv, hooks) => {
        reviewArgv = argv;
        for (const stage of [1, 2, 3]) {
          hooks.onTelemetryEvent(stageEvent("stage_started", stage));
          hooks.onTelemetryEvent(stageEvent("stage_completed", stage));
          await Promise.resolve();
        }
        // stdout carries the short posting summary when inline posting is on
        hooks.writeOutput("codegenie GitHub posting summary\n");
        return { runId: "r1", runDir, reportMarkdown: "# codegenie review\n\nfull report body\n" };
      }
    });

    expect(reviewArgv).toEqual([
      "review", "--pr", "7", "--ci", "--post-github-comments", "--lens", "security"
    ]);
    expect(env.CODEGENIE_GITHUB_LOGIN).toBe("codegenie[bot]");
    expect(fake.calls[0]).toMatchObject({ kind: "permission" });
    expect(fake.calls[1]).toMatchObject({ kind: "viewer" });
    expect(fake.calls[2]).toMatchObject({ kind: "list" });
    expect(fake.calls[3]).toMatchObject({ kind: "create" });
    const terminal = fake.calls.at(-1) as { kind: string; body: string };
    expect(terminal.kind).toBe("update");
    // the comment gets the FULL report, never the stdout posting summary
    expect(terminal.body).toContain("# codegenie review");
    expect(terminal.body).not.toContain("posting summary");
    expect(terminal.body).toContain(STATUS_COMMENT_MARKER);
    expect(output).toContain("posting summary");
    expect(readFileSync(reportPath, "utf8")).toContain("# codegenie review");
    const record = JSON.parse(readFileSync(path.join(runDir, "github-action.json"), "utf8")) as Record<string, unknown>;
    expect(record).toMatchObject({ lane: "issue_comment", prNumber: 7, actor: "alice" });
    expect(output).toContain("review complete");
  });

  it("posts a failure terminal state and rethrows when the review fails", async () => {
    const fake = createFakeComments();
    const runDir = mkdtempSync(path.join(scratch, "failed-run-"));
    let output = "";
    await expect(
      executeGitHubActionCommand([], {
        env: actionEnv(pullRequestPayload(), "pull_request"),
        issueComments: fake.client,
        minEditIntervalMs: 0,
        writeOutput: (text) => {
          output += text;
        },
        runReview: async (_argv, hooks) => {
          hooks.onRunStart({ runId: "failed", runDir });
          throw new CodegenieError("llm_call_failed", "provider down");
        }
      })
    ).rejects.toMatchObject({ code: "llm_call_failed" });
    const terminal = fake.calls.at(-1) as { kind: string; body: string };
    expect(terminal.kind).toBe("update");
    expect(terminal.body).toContain("`llm_call_failed`");
    expect(JSON.parse(readFileSync(path.join(runDir, "github-action.json"), "utf8"))).toMatchObject({
      outcome: "review_failed",
      errorCode: "llm_call_failed",
      statusComment: {
        terminalState: "failure",
        finalBodyBytes: expect.any(Number),
        finalBodyBytesBeforeCap: expect.any(Number)
      }
    });
    expect(output).toContain('"outcome":"review_failed"');
  });

  it.each(["llm_call_failed", "provider_unavailable"] as const)(
    "surfaces the provider explanation in all Action failure outputs for %s", async code => {
    const fake = createFakeComments();
    const runDir = mkdtempSync(path.join(scratch, "usage-limit-run-"));
    const retained = {
      runStats: { codegenie: { version: "0.12.0", commit: "7f1e4dbda712" }, model: { provider: "openrouter", id: "deepseek/model", reasoning: "high" } },
      budgetSummary: { usage: { modelCalls: 1, totalTokens: 1, unknownCostCalls: 1, byStage: [] } }
    } as unknown as ReviewResult;
    if (code === "provider_unavailable") writeFileSync(path.join(runDir, "final-review.json"), JSON.stringify(retained));
    const failurePath = path.join(scratch, "usage-limit-failure.json");
    const reportPath = path.join(scratch, "usage-limit-report.md");
    const summaryPath = path.join(scratch, "usage-limit-summary.md");
    const secret = "sk-ant-api03-MUSTNOTSURFACE1234567890";
    const outage = code === "provider_unavailable";
    const providerMessage = outage
      ? "Backend is restarting."
      : "HTTP 400: You have reached your specified API usage limits. You will regain access on 2026-09-01 at 00:00 UTC.";
    const headline = outage
      ? "Review failed: Provider openai-codex (model gpt-6-luna) returned HTTP 503 after 4 attempts"
      : "LLM provider usage limit reached";
    let output = "";
    await expect(
      executeGitHubActionCommand([], {
        env: actionEnv(pullRequestPayload(), "pull_request", {
          CODEGENIE_FAILURE_PATH: failurePath,
          CODEGENIE_REPORT_PATH: reportPath,
          GITHUB_STEP_SUMMARY: summaryPath
        }),
        issueComments: fake.client,
        minEditIntervalMs: 0,
        writeOutput: (text) => {
          output += text;
        },
        runReview: async (_argv, hooks) => {
          hooks.onRunStart({ runId: "usage-limit", runDir });
          if (code === "llm_call_failed") hooks.onRetainedReview(retained);
          throw new CodegenieError(code, headline, {
            recoverable: false,
            // The key rides along as a provider would echo it, to prove the
            // publish-time scrub holds on every world-readable surface.
            context: { reason: outage ? "server_error" : "usage_limit", providerMessage: `${providerMessage} x-api-key: ${secret}` }
          });
        }
      })
    ).rejects.toMatchObject({ code });

    // Status comments, artifacts and logs carry the same bounded explanation.
    const terminal = fake.calls.at(-1) as { kind: string; body: string };
    expect(terminal.body).toContain(`\`${code}\``);
    const footer = "— codegenie v0.12.0 (`7f1e4dbda7`) · openrouter/deepseek/model · high · cost unknown";
    expect(terminal.body).toContain(footer);
    expect(readFileSync(reportPath, "utf8")).toContain(footer);
    expect(readFileSync(summaryPath, "utf8")).toContain(footer);
    for (const surface of [
      terminal.body,
      readFileSync(failurePath, "utf8"),
      readFileSync(reportPath, "utf8"),
      readFileSync(summaryPath, "utf8"),
      output
    ]) {
      expect(surface).toContain(providerMessage);
      if (outage) expect(surface).toContain(headline);
      expect(surface).not.toContain(secret);
    }
    expect(JSON.parse(readFileSync(failurePath, "utf8"))).toMatchObject({
      errorCode: code,
      providerMessage: expect.stringContaining(providerMessage)
    });
  });

  it("always writes scrubbed failure artifacts and bounded schema identity without telemetry", async () => {
    const fake = createFakeComments();
    const reportPath = path.join(scratch, "schema-failure-report.md");
    const failurePath = path.join(scratch, "schema-failure.json");
    const summaryPath = path.join(scratch, "schema-failure-summary.md");
    const secret = "sk-action-secret-must-not-surface";
    const repositoryText = "PRIVATE_REPOSITORY_SNIPPET_MUST_NOT_SURFACE";
    let output = "";
    const error = new CodegenieError(
      "llm_schema_invalid",
      `validator payload ${secret} ${repositoryText}`,
      {
        context: {
          structuredSubmitFailure: {
            schemaVersion: 1,
            stage: 9,
            role: "verifier",
            submitTool: "submit_verdict",
            submitSchemaVersion: SCHEMA_VERSIONS.submit_verdict,
            attempt: "repair",
            classification: "schema_invalid",
            issues: [
              { path: "reason", rule: "required" },
              { path: `${repositoryText}.private`, rule: "attacker-controlled-rule", expectedLimit: -7 },
              ...Array.from({ length: 20 }, (_, index) => ({ path: `unsafe-${index}`, rule: "type" }))
            ]
          },
          unsafe: `${secret} ${repositoryText}`
        }
      }
    );

    await expect(executeGitHubActionCommand([], {
      env: actionEnv(pullRequestPayload(), "pull_request", {
        CODEGENIE_REPORT_PATH: reportPath,
        CODEGENIE_FAILURE_PATH: failurePath,
        GITHUB_STEP_SUMMARY: summaryPath
      }),
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: (text) => {
        output += text;
      },
      runReview: async () => {
        throw error;
      }
    })).rejects.toBe(error);

    const artifactSurfaces = [
      readFileSync(reportPath, "utf8"),
      readFileSync(failurePath, "utf8"),
      readFileSync(summaryPath, "utf8"),
      output,
      (fake.calls.at(-1) as { body: string }).body
    ];
    for (const surface of artifactSurfaces) {
      expect(surface).not.toContain(secret);
      expect(surface).not.toContain(repositoryText);
    }
    expect(JSON.parse(artifactSurfaces[1] ?? "{}")).toMatchObject({
      schemaVersion: 1,
      lane: "pull_request",
      prNumber: 7,
      errorCode: "llm_schema_invalid",
      structuredSubmitFailure: {
        stage: 9,
        submitTool: "submit_verdict",
        submitSchemaVersion: SCHEMA_VERSIONS.submit_verdict,
        attempt: "repair",
        classification: "schema_invalid",
        issues: expect.arrayContaining([
          { path: "reason", rule: "required" },
          { path: "root", rule: "schema" }
        ])
      }
    });
    expect((JSON.parse(artifactSurfaces[1] ?? "{}") as { structuredSubmitFailure: { issues: unknown[] } })
      .structuredSubmitFailure.issues).toHaveLength(12);
    expect(Buffer.byteLength(artifactSurfaces[0] ?? "", "utf8")).toBeLessThanOrEqual(4 * 1024);
    expect(Buffer.byteLength(artifactSurfaces[1] ?? "", "utf8")).toBeLessThanOrEqual(16 * 1024);
  });

  it("keeps unknown failures bounded and preserves the original error when artifact paths are unwritable", async () => {
    const fake = createFakeComments();
    const secret = "UNKNOWN_FAILURE_PRIVATE_REPOSITORY_TEXT";
    const original = new Error(`unexpected ${secret}`);
    await expect(executeGitHubActionCommand([], {
      env: actionEnv(pullRequestPayload(), "pull_request", {
        CODEGENIE_REPORT_PATH: scratch,
        CODEGENIE_FAILURE_PATH: scratch,
        GITHUB_STEP_SUMMARY: scratch
      }),
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: (text) => {
        expect(text).not.toContain(secret);
      },
      runReview: async () => {
        throw original;
      }
    })).rejects.toBe(original);
    expect((fake.calls.at(-1) as { body: string }).body).toContain("`unknown_error`");
    expect((fake.calls.at(-1) as { body: string }).body).not.toContain(secret);
  });

  it("disables inline posting when post-inline-comments is false", async () => {
    const fake = createFakeComments();
    let reviewArgv: string[] = [];
    await executeGitHubActionCommand(["--post-inline-comments", "false"], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async (argv) => {
        reviewArgv = argv;
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
    expect(reviewArgv).toContain("--skip-github-inline-comments");
  });

  it("passes the explicit approve setting when inline comments are disabled", async () => {
    const fake = createFakeComments();
    let reviewArgv: string[] = [];
    await executeGitHubActionCommand(["--review-mode", "approve", "--post-inline-comments", "false"], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async (argv) => {
        reviewArgv = argv;
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
    expect(reviewArgv).toContain("--post-github-comments");
    expect(reviewArgv).toContain("--skip-github-inline-comments");
    expect(reviewArgv).toContain("--review-mode");
    expect(reviewArgv).toContain("approve");
    expect(parseGitHubActionArgs(["--review-mode", ""])).not.toHaveProperty("reviewMode");
    expect(() => parseGitHubActionArgs(["--review-mode", "ship"])).toThrow(/review-mode/u);
  });

  it("posts in comment mode with no review-mode flag when the workflow does not set review-mode", async () => {
    const fake = createFakeComments();
    let reviewArgv: string[] = [];
    await executeGitHubActionCommand(["--post-inline-comments", "true", "--review-mode", ""], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async (argv) => {
        reviewArgv = argv;
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
    expect(reviewArgv).toContain("--post-github-comments");
    expect(reviewArgv).not.toContain("--review-mode");
    expect(reviewArgv).not.toContain("--skip-github-inline-comments");
  });

  it("leaves an empty Action input to repository config, even without inline comments", async () => {
    const fake = createFakeComments();
    const repoRoot = mkdtempSync(path.join(scratch, "repo-approvals-"));
    writeFileSync(path.join(repoRoot, "codegenie.toml"), '[github]\nreviewMode = "approve"\n');
    await executeGitHubActionCommand(["--review-mode", "", "--post-inline-comments", "false"], {
      repoRoot, env: actionEnv(issueCommentPayload(), "issue_comment"), issueComments: fake.client,
      minEditIntervalMs: 0, writeOutput: () => undefined,
      runReview: async (argv) => {
        expect(argv).not.toContain("--review-mode");
        expect(argv).toContain("--post-github-comments");
        expect(argv).toContain("--skip-github-inline-comments");
        const parsed = parseReviewCommand(argv, { repoRoot, homeOverride: repoRoot });
        expect(parsed.config.github.reviewMode).toBe("approve");
        expect(parsed.configSources["github.reviewMode"]).toBe("repo-config");
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
  });

  it("exports the actual refusal receipt and emits an error annotation before rejecting the step", async () => {
    const fake = createFakeComments();
    const outputPath = path.join(scratch, "refusal-outputs.txt");
    const log: string[] = [];
    await expect(executeGitHubActionCommand(["--review-mode", "approve"], {
      env: actionEnv(issueCommentPayload(), "issue_comment", { GITHUB_OUTPUT: outputPath }),
      issueComments: fake.client, minEditIntervalMs: 0, writeOutput: (line) => log.push(line),
      runReview: async (_argv, hooks) => {
        hooks.onPosting({ attempted: true, status: "posted", inlinePosted: 0, demotedToBody: 0, skippedDuplicates: 0,
          attempts: [], reviewEvent: "COMMENT", reviewReason: "refused", requestedReviewEvent: "APPROVE",
          reviewId: "812", reviewedSha: "a".repeat(40), verdictFallback: "actions_not_permitted" });
        throw new CodegenieError("github_post_failed", "GitHub refused the review verdict");
      }
    })).rejects.toMatchObject({ code: "github_post_failed" });
    expect(readFileSync(outputPath, "utf8")).toContain(
      `review-event=COMMENT\nreview-reason=refused\nreviewed-sha=${"a".repeat(40)}\nreview-id=812\nrequested-review-event=APPROVE\n`
    );
    expect(log.join("")).toContain("::error::GitHub refused the review verdict");
  });

  it("keeps inline comments in approve mode when post-inline-comments is left at its default", async () => {
    const fake = createFakeComments();
    let reviewArgv: string[] = [];
    await executeGitHubActionCommand(["--review-mode", "approve"], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async (argv) => {
        reviewArgv = argv;
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
    expect(reviewArgv).toContain("--post-github-comments");
    expect(reviewArgv[reviewArgv.indexOf("--review-mode") + 1]).toBe("approve");
    expect(reviewArgv).not.toContain("--skip-github-inline-comments");
  });

  it("preserves an explicit comment input when inline comments are disabled", async () => {
    const fake = createFakeComments();
    let reviewArgv: string[] = [];
    await executeGitHubActionCommand(["--review-mode", "comment", "--post-inline-comments", "false"], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async (argv) => {
        reviewArgv = argv;
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
    expect(reviewArgv[reviewArgv.indexOf("--review-mode") + 1]).toBe("comment");
    expect(reviewArgv).toContain("--post-github-comments");
    expect(reviewArgv).toContain("--skip-github-inline-comments");
  });

  it("finalizes returned worker failures as failure while retaining the partial report", async () => {
    const fake = createFakeComments();
    const reportPath = path.join(scratch, "failed-workers.md");
    const runDir = mkdtempSync(path.join(scratch, "failed-workers-"));
    const report = "# Codegenie Review\n\n> **Review failed.** Stage 7: llm_schema_invalid\n\nPartial findings retained.";
    await expect(executeGitHubActionCommand([], {
      env: actionEnv(issueCommentPayload(), "issue_comment", { CODEGENIE_REPORT_PATH: reportPath }),
      issueComments: fake.client, writeOutput: () => undefined,
      runReview: async () => ({ runId: "r1", runDir, reportMarkdown: report, failed: true })
    })).rejects.toMatchObject({ code: "review_failed" });
    expect(readFileSync(reportPath, "utf8")).toContain("Partial findings retained");
    expect(JSON.parse(readFileSync(path.join(runDir, "github-action.json"), "utf8"))).toMatchObject({
      outcome: "review_failed", statusComment: { terminalState: "failure" }
    });
  });

  it("publishes the report fallback even when the terminal edit fails", async () => {
    const fake = createFakeComments({ failUpdates: true });
    const reportPath = path.join(scratch, `fallback-${Math.random().toString(36).slice(2)}.md`);
    const stepSummaryPath = path.join(scratch, `summary-${Math.random().toString(36).slice(2)}.md`);
    const runDir = mkdtempSync(path.join(scratch, "post-failed-run-"));
    await expect(
      executeGitHubActionCommand([], {
        env: actionEnv(issueCommentPayload(), "issue_comment", {
          CODEGENIE_REPORT_PATH: reportPath,
          GITHUB_STEP_SUMMARY: stepSummaryPath
        }),
        issueComments: fake.client,
        writeOutput: () => undefined,
        runReview: async () => ({
          runId: "r1",
          runDir,
          reportMarkdown: "# fallback report\n\nping @alice <!-- hidden -->"
        })
      })
    ).rejects.toMatchObject({ code: "github_post_failed" });
    expect(readFileSync(reportPath, "utf8")).toContain("# fallback report");
    const stepSummary = readFileSync(stepSummaryPath, "utf8");
    expect(stepSummary).toContain("`@alice`");
    expect(stepSummary).not.toContain("hidden");
    expect(JSON.parse(readFileSync(path.join(runDir, "github-action.json"), "utf8"))).toMatchObject({
      outcome: "terminal_post_failed",
      errorCode: "github_post_failed",
      statusComment: {
        terminalState: "report",
        editFailures: 1,
        finalBodyBytes: expect.any(Number),
        finalBodyBytesBeforeCap: expect.any(Number)
      }
    });
  });

  it("uses the bounded unknown_error code when a terminal edit throws an untyped error", async () => {
    const secret = "terminal-update-private-message";
    const terminalError = new TypeError(secret);
    const fake = createFakeComments({ failUpdateError: terminalError });
    const runDir = mkdtempSync(path.join(scratch, "post-unknown-failed-run-"));
    const output: string[] = [];

    await expect(
      executeGitHubActionCommand([], {
        env: actionEnv(issueCommentPayload(), "issue_comment"),
        issueComments: fake.client,
        writeOutput: (text) => output.push(text),
        runReview: async () => ({ runId: "r1", runDir, reportMarkdown: "# fallback report" })
      })
    ).rejects.toBe(terminalError);

    expect(JSON.parse(readFileSync(path.join(runDir, "github-action.json"), "utf8"))).toMatchObject({
      outcome: "terminal_post_failed",
      errorCode: "unknown_error"
    });
    expect(output.join("\n")).toContain('"errorCode":"unknown_error"');
    expect(output.join("\n")).not.toContain(secret);
    expect(output.join("\n")).not.toContain("TypeError");
  });

  it("resolves identity via viewer login (PATs) or the bot-login input, and reclaims only exact matches", async () => {
    // PAT: /user resolves → own prior comment reclaimed
    const pat = createFakeComments({
      viewerLogin: "peter",
      existing: [{ id: 9, body: `old ${STATUS_COMMENT_MARKER}`, author: "peter" }]
    });
    await executeGitHubActionCommand([], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: pat.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async () => ({ runId: "r1", runDir: "", reportMarkdown: "# r" })
    });
    expect(pat.calls.some((call) => call.kind === "create")).toBe(false);
    expect(pat.calls.some((call) => call.kind === "update" && call.commentId === 9)).toBe(true);

    // custom app: --bot-login reclaims case-insensitively
    const app = createFakeComments({
      viewerLogin: "conflicting-pat-login",
      existing: [{ id: 4, body: `old ${STATUS_COMMENT_MARKER}`, author: "My-App[bot]" }]
    });
    await executeGitHubActionCommand(["--bot-login", "my-app[bot]"], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: app.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async () => ({ runId: "r1", runDir: "", reportMarkdown: "# r" })
    });
    expect(app.calls.some((call) => call.kind === "create")).toBe(false);
    expect(app.calls.some((call) => call.kind === "update" && call.commentId === 4)).toBe(true);
    expect(app.calls.some((call) => call.kind === "viewer")).toBe(false);

    // installation token, no input: another app's marker is never adopted
    const foreign = createFakeComments({
      existing: [{ id: 3, body: `other ${STATUS_COMMENT_MARKER}`, author: "other-app[bot]" }]
    });
    await executeGitHubActionCommand([], {
      env: actionEnv(issueCommentPayload(), "issue_comment"),
      issueComments: foreign.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async () => ({ runId: "r1", runDir: "", reportMarkdown: "# r" })
    });
    expect(foreign.calls.some((call) => call.kind === "create")).toBe(true);
  });

  it("parses provider/model:reasoning specs with a high default", () => {
    expect(parseModelSpec("anthropic/claude-opus-4-8")).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-8",
      reasoning: "high"
    });
    expect(parseModelSpec("openai/gpt-5.5:xhigh")).toEqual({ provider: "openai", model: "gpt-5.5", reasoning: "xhigh" });
    expect(parseModelSpec("openrouter/deepseek/deepseek-v4.1-flash:max")).toEqual({
      provider: "openrouter",
      model: "deepseek/deepseek-v4.1-flash",
      reasoning: "max"
    });
    expect(parseModelSpec("anthropic/claude-opus-5:auto")).toEqual({ provider: "anthropic", model: "claude-opus-5", reasoning: "auto" });
    expect(parseModelSpec("opus")).toEqual({ model: "opus", reasoning: "high" });
    // a :suffix that is not a reasoning level stays part of the model id
    expect(parseModelSpec("ollama/llama3:8b")).toEqual({ provider: "ollama", model: "llama3:8b", reasoning: "high" });
    expect(() => parseModelSpec("/claude")).toThrow(/provider\/model/u);
    expect(() => parseModelSpec("anthropic/")).toThrow(/provider\/model/u);
  });

  it("adapts the production ReviewResult into a complete secret-scrubbed report", () => {
    const review: ReviewResult = {
      summary: "Review completed; token=super-secret-value",
      coverage: {
        totalHunks: 2,
        reviewedHunks: 2,
        skippedHunks: 0,
        failedHunks: 0,
        coverageByLevel: { deep: 1, normal: 1, light: 0, skip: 0 },
        degradedPlanning: false,
        budgetStopped: false,
        verificationIncompleteCount: 0,
        partial: false,
        reasons: []
      },
      findings: [],
      summaryOnlyFindings: [],
      needsHumanAttention: [],
      noFindings: true,
      postingPlan: { inline: [], reviewBody: "concise posting summary" }
    };

    const result = toRunReviewResult({ runId: "r1", runDir: "", review });
    expect(result.reportMarkdown).toContain("# 🧞 Codegenie Review");
    expect(result.reportMarkdown).toContain("## Coverage");
    expect(result.reportMarkdown).toContain("## ✅ No Findings");
    expect(result.reportMarkdown).not.toContain("super-secret-value");
    expect(result.reportMarkdown).toContain("[redacted:secret]");
    expect(result.reportMarkdown).not.toContain("concise posting summary");
  });

  it("makes LLM_API_KEY the only key for its provider, overriding native vars", () => {
    const single = (model: string) => resolveModelConfig(model, new Map());
    const env: NodeJS.ProcessEnv = { LLM_API_KEY: "generic-key" };
    applyLlmApiKey(env, single("anthropic/claude-opus-4-8"));
    expect(env.ANTHROPIC_API_KEY).toBe("generic-key");

    // Plan 125 precedence: an explicit llm-api-key beats a pre-set native var.
    const preset: NodeJS.ProcessEnv = { LLM_API_KEY: "generic-key", OPENAI_API_KEY: "native-key" };
    applyLlmApiKey(preset, single("openai/gpt-5.5"));
    expect(preset.OPENAI_API_KEY).toBe("generic-key");

    // Competing credentials for the same provider are cleared; others stay.
    const competing: NodeJS.ProcessEnv = {
      LLM_API_KEY: "generic-key",
      ANTHROPIC_AUTH_TOKEN: "bearer",
      ANTHROPIC_OAUTH_TOKEN: "oauth",
      OPENAI_API_KEY: "unrelated"
    };
    applyLlmApiKey(competing, single("anthropic/claude-opus-5"));
    expect(competing).toEqual({ LLM_API_KEY: "generic-key", ANTHROPIC_API_KEY: "generic-key", OPENAI_API_KEY: "unrelated" });

    expect(() => applyLlmApiKey({ LLM_API_KEY: "k" }, single("opus"))).toThrow(/provider prefix/u);
    expect(() => applyLlmApiKey({ LLM_API_KEY: "k" }, { aliases: new Map() })).toThrow(/provider prefix/u);
    expect(() => applyLlmApiKey({ LLM_API_KEY: "k" }, single("not-a-provider/x"))).toThrow(/does not accept an API key/u);
    expect(() => applyLlmApiKey({ LLM_API_KEY: "k" }, single("amazon-bedrock/anthropic.claude-sonnet-5"))).toThrow(
      /does not accept an API key/u
    );
    const untouched: NodeJS.ProcessEnv = { OPENAI_API_KEY: "native-key" };
    applyLlmApiKey(untouched, single("openai/gpt-5.5"));
    expect(untouched).toEqual({ OPENAI_API_KEY: "native-key" });
  });

  it("requires every configured model to share llm-api-key's provider", () => {
    const secret = "sk-or-v1-MUSTNOTSURFACE";
    const mixed = resolveModelConfig("luna", parseModelAliases([
      "luna: openrouter/openai/gpt-6-luna:xhigh",
      "opus: anthropic/claude-opus-5"
    ].join("\n")));
    let caught: unknown;
    try {
      applyLlmApiKey({ LLM_API_KEY: secret }, mixed);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: "invalid_args",
      message: expect.stringContaining("llm-api-key is a single key, but models use providers openrouter, anthropic")
    });
    expect(String((caught as Error).message)).not.toContain(secret);

    // Different providers that read the same env var share one key.
    const sharedVar = resolveModelConfig("kimi", parseModelAliases([
      "kimi:    moonshotai/kimi-k2.5",
      "kimi-cn: moonshotai-cn/kimi-k2.5"
    ].join("\n")));
    const shared: NodeJS.ProcessEnv = { LLM_API_KEY: secret };
    expect(applyLlmApiKey(shared, sharedVar)).toEqual(["moonshotai", "moonshotai-cn"]);
    expect(shared.MOONSHOT_API_KEY).toBe(secret);

    const sameProvider = resolveModelConfig("luna", parseModelAliases([
      "luna: openrouter/openai/gpt-6-luna:xhigh",
      "glm: openrouter/z-ai/glm-5.3:max"
    ].join("\n")));
    const env: NodeJS.ProcessEnv = { LLM_API_KEY: secret };
    applyLlmApiKey(env, sameProvider);
    expect(env.OPENROUTER_API_KEY).toBe(secret);
  });

  it("expands the model spec into review argv without forwarding a context input", async () => {
    const fake = createFakeComments();
    let reviewArgv: string[] = [];
    await executeGitHubActionCommand(["--model", "anthropic/claude-opus-5:xhigh"], {
      env: { ...actionEnv(issueCommentPayload(), "issue_comment"), INPUT_CONTEXT: "requester-context.md" },
      issueComments: fake.client,
      minEditIntervalMs: 0,
      writeOutput: () => undefined,
      runReview: async (argv) => {
        reviewArgv = argv;
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
    expect(reviewArgv).toEqual([
      "review", "--pr", "7", "--ci", "--post-github-comments",
      "--provider", "anthropic", "--model", "claude-opus-5", "--reasoning", "xhigh"
    ]);
  });

  async function runWithModels(
    payload: Record<string, unknown>,
    eventName: string,
    args: string[],
    extra: { env?: Record<string, string>; comments?: ReturnType<typeof createFakeComments> } = {}
  ): Promise<{ argv?: string[]; output: string; calls: FakeCommentCall[]; env: NodeJS.ProcessEnv }> {
    const fake = extra.comments ?? createFakeComments();
    const env = actionEnv(payload, eventName, extra.env);
    let argv: string[] | undefined;
    let output = "";
    await executeGitHubActionCommand(args, {
      env,
      issueComments: fake.client,
      authStorage: { get: () => undefined },
      minEditIntervalMs: 0,
      writeOutput: (text) => {
        output += text;
      },
      runReview: async (reviewArgv) => {
        argv = reviewArgv;
        return { runId: "r1", runDir: "", reportMarkdown: "# report" };
      }
    });
    return { ...(argv !== undefined ? { argv } : {}), output, calls: fake.calls, env };
  }

  const MODEL_ARGS = ["--model", "luna", "--models", MODELS];
  const STAGE_YAML = "review: {model: openrouter/z-ai/glm-5.3}\nverify: {reasoning: medium}\ncompose: {reasoning: low}";

  it.each([
    ["unknown stage", "verifier: {reasoning: low}", /unrecognized key.*verifier/iu],
    ["duplicate key", "verify: {reasoning: low}\nverify: {reasoning: high}", /duplicate key at line 2/u],
    ["missing model provider", "verify: {model: luna}", /verify\.model: must be provider\/model/u],
    ["reasoning suffix", "verify: {model: openrouter/luna:low}", /put the reasoning level in reasoning/u],
    ["unknown reasoning", "verify: {reasoning: extreme}", /verify\.reasoning/u],
    ["non-mapping YAML", "- verify", /must be a mapping/u],
    ["extra field", "verify: {provider: openrouter}", /unrecognized key.*provider/iu]
  ])("rejects a stage map with %s", (_name, yaml, error) => {
    expect(() => parseStageModels(yaml)).toThrow(error);
  });

  it("treats blank stage inputs as absent without requiring a model", async () => {
    const absent = await runWithModels(issueCommentPayload(), "issue_comment", []);
    for (const value of ["", "  \n", "{}", "plan: {}"]) {
      const blank = await runWithModels(issueCommentPayload(), "issue_comment", ["--stage-models", value]);
      expect(blank.argv).toEqual(absent.argv);
      expect(blank.output).toBe(absent.output);
    }
  });

  it("ignores a plan stage model with one warning, whatever its provider or key", async () => {
    const run = await runWithModels(issueCommentPayload(), "issue_comment", [
      "--model", "openrouter/openai/gpt-6-luna",
      "--stage-models", "plan: {model: retired-provider/planner}\nverify: {reasoning: medium}"
    ], { env: { LLM_API_KEY: "explicit-key" } });
    expect(run.output.match(/plan stage no longer calls a model/gu)).toHaveLength(1);
    expect(run.output).toContain('"stageModels":{"verify":{"reasoning":"medium"}}');
    expect(run.argv).toContain("openai/gpt-6-luna");
  });

  it("validates Action stages in preflight before touching GitHub and skips unrelated events", async () => {
    const fake = createFakeComments();
    const args = ["--preflight-only", "true", "--stage-models", STAGE_YAML];
    await expect(runWithModels(issueCommentPayload(), "issue_comment", args, { comments: fake }))
      .rejects.toThrow(/--stage-models requires --model/u);
    await expect(runWithModels(issueCommentPayload(), "issue_comment", [
      "--preflight-only", "true", "--stage-models", "verify: [", ...MODEL_ARGS
    ], { comments: fake })).rejects.toThrow(/--stage-models invalid YAML/u);
    await expect(runWithModels(issueCommentPayload(), "issue_comment", [
      "--preflight-only", "true", "--stage-models", "verify: {model: openroutre/verifier}", ...MODEL_ARGS
    ], { comments: fake })).rejects.toMatchObject({
      code: "invalid_args",
      message: "--stage-models verify.model names unknown provider openroutre"
    });
    const skip = await runWithModels(issueCommentPayload({ body: "LGTM" }), "issue_comment", args, { comments: fake });
    expect(skip.argv).toBeUndefined();
    expect(skip.output).toContain("skipped — comment does not match the trigger phrase");
    expect(fake.calls).toEqual([]);
  });

  it("uses workflow stages for automatic and bare reviews and bypasses them for explicit aliases", async () => {
    const root = mkdtempSync(path.join(scratch, "stage-config-"));
    const home = path.join(root, "home");
    mkdirSync(home);
    writeFileSync(path.join(home, "config.toml"), '[llm.stages.review]\nmodel = "openrouter/from-home"\nreasoning = "low"\n');
    writeFileSync(path.join(root, "codegenie.toml"), '[llm.stages.review]\nmodel = "openrouter/from-repo"\n');
    vi.stubEnv("CODEGENIE_HOME", home);
    const run = vi.spyOn(reviewRunner, "runReview");
    const expectedStages = {
      review: { model: "openrouter/z-ai/glm-5.3" },
      verify: { reasoning: "medium" },
      compose: { reasoning: "low" }
    };
    try {
      for (const [name, payload, usesStages, model] of [
        ["pull_request", pullRequestPayload(), true, "openai/gpt-6-luna"],
        ["issue_comment", issueCommentPayload(), true, "openai/gpt-6-luna"],
        ["issue_comment", issueCommentPayload({ body: "codegenie review opus" }), false, "claude-opus-5"],
        ["issue_comment", issueCommentPayload({ body: "codegenie review luna" }), false, "openai/gpt-6-luna"]
      ] as const) {
        const comments = createFakeComments();
        let output = "";
        run.mockImplementationOnce(async (_target, config, overrides) => {
          expect(config.llm.stages).toEqual(usesStages ? expectedStages : undefined);
          expect(config.llm.model).toBe(model);
          expect(overrides?.configWarnings).toContainEqual(expect.objectContaining({ key: "llm.stages", source: "repo-config" }));
          return {
            summary: "No findings.",
            coverage: {
              totalHunks: 1, reviewedHunks: 1, skippedHunks: 0, failedHunks: 0,
              coverageByLevel: { deep: 0, normal: 1, light: 0, skip: 0 },
              degradedPlanning: false, budgetStopped: false, verificationIncompleteCount: 0, partial: false, reasons: []
            },
            findings: [], summaryOnlyFindings: [], needsHumanAttention: [], noFindings: true,
            ...(usesStages ? { runStats: { stageModels: { review: { provider: "openrouter", id: "z-ai/glm-5.3", reasoning: "xhigh" as const } } } } : {})
          };
        });
        await executeGitHubActionCommand([...MODEL_ARGS, "--stage-models", STAGE_YAML], {
          env: actionEnv(payload, name),
          repoRoot: root,
          issueComments: comments.client,
          writeOutput: (text) => { output += text; }
        });
        const decision = JSON.parse(output.split("\n").find(line => line.startsWith("github-action: decision "))!
          .slice("github-action: decision ".length));
        const final = comments.calls.filter(call => call.kind === "update").at(-1);
        expect(final).toMatchObject({ kind: "update", body: expect.stringContaining("No Findings") });
        if (usesStages) {
          expect(decision.stageModels).toEqual(expectedStages);
          expect(final).toMatchObject({ body: expect.stringContaining("Stage models (base reasoning)") });
          expect(output).not.toContain("Per-run model and reasoning overrides ignore matching stage settings");
        } else {
          expect(decision.stageModels).toBeUndefined();
          expect(output.match(/Per-run model and reasoning overrides ignore matching stage settings/gu)).toHaveLength(1);
        }
      }
    } finally {
      run.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("reviews with the default on the PR lane and a bare comment, and with the alias when requested", async () => {
    const pr = await runWithModels(pullRequestPayload(), "pull_request", MODEL_ARGS);
    expect(pr.argv?.slice(-6)).toEqual(["--provider", "openrouter", "--model", "openai/gpt-6-luna", "--reasoning", "xhigh"]);
    expect(pr.output).toContain('"modelAlias":"luna"');
    expect(pr.output).toContain('"modelSpec":"openrouter/openai/gpt-6-luna:xhigh"');

    const bare = await runWithModels(issueCommentPayload(), "issue_comment", MODEL_ARGS);
    expect(bare.argv?.slice(-6)).toEqual(["--provider", "openrouter", "--model", "openai/gpt-6-luna", "--reasoning", "xhigh"]);

    const opus = await runWithModels(issueCommentPayload({ body: "codegenie review OPUS\nplease focus on auth" }), "issue_comment", MODEL_ARGS);
    expect(opus.argv?.slice(-6)).toEqual(["--provider", "anthropic", "--model", "claude-opus-5", "--reasoning", "high"]);
    expect(opus.output).toContain('"modelAlias":"opus"');
  });

  it("validates model and models only for real triggers", async () => {
    const broken = ["--model", "luna", "--models", "luna: [openrouter/openai/gpt-6-luna"];
    const unrelated = await runWithModels(issueCommentPayload({ body: "LGTM, thanks!" }), "issue_comment", broken);
    expect(unrelated.output).toContain("skipped — comment does not match the trigger phrase");
    expect(unrelated.calls).toHaveLength(0);

    await expect(runWithModels(issueCommentPayload(), "issue_comment", broken)).rejects.toThrow(/--models invalid YAML at line 1/u);
    await expect(runWithModels(pullRequestPayload(), "pull_request", ["--models", MODELS, "--model", "sonnet"]))
      .rejects.toThrow(/not one of the configured model aliases/u);
    await expect(runWithModels(pullRequestPayload(), "pull_request", ["--models", MODELS])).rejects.toThrow(/--models requires --model/u);
  });

  it("replies once to an unknown alias without claiming the status comment or reviewing", async () => {
    const result = await runWithModels(issueCommentPayload({ body: "codegenie review opsu @someone" }), "issue_comment", MODEL_ARGS);
    expect(result.argv).toBeUndefined();
    expect(result.calls).toEqual([
      { kind: "permission", login: "alice" },
      { kind: "create", issueNumber: 7, body: "**🧞 Codegenie**: unknown model. Available: `luna` (default), `deepseek`, `opus`." }
    ]);
    expect(result.output).toContain("skipped — unknown model alias");
    expect(result.output).toContain('"reason":"unknown model alias"');
  });

  it("stays silent for unauthorized commenters, even with an unknown alias", async () => {
    const denied = createFakeComments({ permission: "read" });
    const result = await runWithModels(issueCommentPayload({ body: "codegenie review opsu" }), "issue_comment", MODEL_ARGS, { comments: denied });
    expect(result.argv).toBeUndefined();
    expect(result.calls).toEqual([{ kind: "permission", login: "alice" }]);
  });

  it("resolves aliases in preflight without model credentials", async () => {
    async function preflight(body: string): Promise<{ outputs: Record<string, string>; calls: FakeCommentCall[] }> {
      const fake = createFakeComments();
      const outputPath = path.join(scratch, `alias-output-${Math.random().toString(36).slice(2)}.txt`);
      await executeGitHubActionCommand(["--preflight-only", "true", ...MODEL_ARGS], {
        env: actionEnv(issueCommentPayload({ body }), "issue_comment", { GITHUB_OUTPUT: outputPath, GITHUB_ACTIONS: "true" }),
        issueComments: fake.client,
        writeOutput: () => undefined,
        runReview: async () => {
          throw new Error("preflight must not run a review");
        }
      });
      const outputs = Object.fromEntries(
        readFileSync(outputPath, "utf8").trim().split("\n").map((line) => line.split("=", 2) as [string, string])
      );
      return { outputs, calls: fake.calls };
    }
    const unknown = await preflight("codegenie review opsu");
    expect(unknown.outputs).toEqual({ "should-run": "false" });
    expect(unknown.calls.filter((call) => call.kind === "create")).toHaveLength(1);

    const known = await preflight("codegenie review opus");
    expect(known.outputs).toEqual({ "should-run": "true", "pr-number": "7" });
    expect(known.calls).toEqual([{ kind: "permission", login: "alice" }]);
  });

  it("uses each alias's own provider env var when llm-api-key is unset", async () => {
    const extra = { env: { OPENROUTER_API_KEY: "or-native", ANTHROPIC_API_KEY: "ant-native" } };
    const opus = await runWithModels(issueCommentPayload({ body: "codegenie review opus" }), "issue_comment", MODEL_ARGS, extra);
    expect(opus.argv).toContain("claude-opus-5");
    expect(opus.env.ANTHROPIC_API_KEY).toBe("ant-native");
    expect(opus.env.OPENROUTER_API_KEY).toBe("or-native");
  });

  it("fails a multi-provider alias set given one llm-api-key before claiming the status comment", async () => {
    const fake = createFakeComments();
    await expect(
      executeGitHubActionCommand(MODEL_ARGS, {
        env: actionEnv(pullRequestPayload(), "pull_request", { LLM_API_KEY: "sk-or-v1-one-key" }),
        issueComments: fake.client,
        writeOutput: () => undefined,
        runReview: async () => {
          throw new Error("review must not run");
        }
      })
    ).rejects.toThrow(/llm-api-key is a single key, but models use providers openrouter, anthropic/u);
    expect(fake.calls.some((call) => call.kind === "create" || call.kind === "update")).toBe(false);
  });

  it("checks stage providers for generic-key conflicts before claiming the comment", async () => {
    const fake = createFakeComments();
    await expect(runWithModels(issueCommentPayload(), "issue_comment", [
      "--model", "openrouter/openai/gpt-6-luna",
      "--stage-models", "verify: {model: anthropic/claude-opus-5}"
    ], { comments: fake, env: { LLM_API_KEY: "explicit-key" } }))
      .rejects.toThrow(/llm-api-key is a single key, but models use providers openrouter, anthropic/u);
    expect(fake.calls).toEqual([{ kind: "permission", login: "alice" }]);

    const native = await runWithModels(issueCommentPayload(), "issue_comment", [
      "--model", "openrouter/openai/gpt-6-luna",
      "--stage-models", "verify: {model: anthropic/claude-opus-5}"
    ], { env: { OPENROUTER_API_KEY: "global-key", ANTHROPIC_API_KEY: "stage-key" } });
    expect(native.env).toMatchObject({ OPENROUTER_API_KEY: "global-key", ANTHROPIC_API_KEY: "stage-key" });
    expect(native.output).toContain('"stageModels":{"verify":{"model":"anthropic/claude-opus-5"}}');
  });

  it("rejects a stored login for a stage provider that reads the same generic-key variable", async () => {
    const fake = createFakeComments();
    await expect(executeGitHubActionCommand([
      "--model", "moonshotai/kimi-k2.5",
      "--stage-models", "plan: {reasoning: low}\ncompose: {model: moonshotai-cn/kimi-k2.5}"
    ], {
      env: actionEnv(issueCommentPayload(), "issue_comment", { LLM_API_KEY: "explicit-key" }),
      issueComments: fake.client,
      authStorage: {
        get: (provider) => provider === "moonshotai-cn"
          ? { type: "api_key", apiKey: "stored-key", createdAt: new Date(0).toISOString() }
          : undefined
      },
      writeOutput: () => undefined,
      runReview: async () => { throw new Error("review must not run"); }
    })).rejects.toThrow(/stored codegenie login for moonshotai-cn/u);
    expect(fake.calls).toEqual([{ kind: "permission", login: "alice" }]);
  });

  it("refuses llm-api-key when a stored login on the runner would override it", async () => {
    const fake = createFakeComments();
    const stored = { type: "api_key" as const, apiKey: "sk-or-stored", createdAt: new Date(0).toISOString() };
    await expect(
      executeGitHubActionCommand(["--model", "openrouter/deepseek/deepseek-v4.1-flash:max"], {
        env: actionEnv(pullRequestPayload(), "pull_request", { LLM_API_KEY: "sk-or-v1-explicit" }),
        issueComments: fake.client,
        authStorage: { get: (provider) => (provider === "openrouter" ? stored : undefined) },
        writeOutput: () => undefined,
        runReview: async () => {
          throw new Error("review must not run");
        }
      })
    ).rejects.toThrow(/stored codegenie login for openrouter on this runner would override llm-api-key/u);
    expect(fake.calls.some((call) => call.kind === "create" || call.kind === "update")).toBe(false);

    // A stored login for another provider, or no llm-api-key, is unaffected.
    const other = await runWithModels(pullRequestPayload(), "pull_request", ["--model", "anthropic/claude-opus-5"], {
      env: { LLM_API_KEY: "sk-ant-explicit" }
    });
    expect(other.env.ANTHROPIC_API_KEY).toBe("sk-ant-explicit");
  });

  // The README's simple form must behave exactly as it did before plan 125.
  it("keeps the simple single-model form backward compatible", async () => {
    const simple = ["--model", "openrouter/deepseek/deepseek-v4.1-flash:max", "--models", ""];
    const expectedArgv = [
      "review", "--pr", "7", "--ci", "--post-github-comments",
      "--provider", "openrouter", "--model", "deepseek/deepseek-v4.1-flash", "--reasoning", "max"
    ];
    const withKey = await runWithModels(
      issueCommentPayload({ body: "codegenie review opus please" }),
      "issue_comment",
      simple,
      { env: { LLM_API_KEY: "sk-or-v1-simple" } }
    );
    expect(withKey.argv).toEqual(expectedArgv);
    expect(withKey.env.OPENROUTER_API_KEY).toBe("sk-or-v1-simple");
    expect(withKey.calls.filter((call) => call.kind === "create")).toHaveLength(1); // the status comment only

    const nativeOnly = await runWithModels(pullRequestPayload(), "pull_request", simple, { env: { OPENROUTER_API_KEY: "or-native" } });
    expect(nativeOnly.argv).toEqual(expectedArgv);
    expect(nativeOnly.env.OPENROUTER_API_KEY).toBe("or-native");
  });

  it("shows model-resolution messages in the failure comment, and only those", async () => {
    async function fail(error: CodegenieError): Promise<{ body: string; failure: Record<string, unknown> }> {
      const fake = createFakeComments();
      const failurePath = path.join(scratch, `resolution-${Math.random().toString(36).slice(2)}.json`);
      await expect(
        executeGitHubActionCommand(MODEL_ARGS, {
          env: actionEnv(pullRequestPayload(), "pull_request", { CODEGENIE_FAILURE_PATH: failurePath }),
          issueComments: fake.client,
          minEditIntervalMs: 0,
          writeOutput: () => undefined,
          runReview: async () => {
            throw error;
          }
        })
      ).rejects.toBe(error);
      const terminal = fake.calls.at(-1) as { kind: string; body: string };
      return { body: terminal.body, failure: JSON.parse(readFileSync(failurePath, "utf8")) as Record<string, unknown> };
    }

    const message = "no credentials for provider anthropic: set ANTHROPIC_API_KEY (or run `codegenie provider login anthropic`)";
    const missing = await fail(new CodegenieError("config_error", message, { context: { modelResolution: "missing_credentials" } }));
    expect(missing.body).toContain("`config_error`");
    expect(missing.body).toContain(message);
    expect(missing.failure).toMatchObject({ errorCode: "config_error", modelResolution: { kind: "missing_credentials", message } });
    expect(missing.failure).not.toHaveProperty("providerMessage");

    const generic = await fail(new CodegenieError("config_error", "git stderr: fatal: /home/runner/private/path"));
    expect(generic.body).toContain("`config_error`");
    expect(generic.body).not.toContain("/home/runner/private/path");
    expect(generic.failure).not.toHaveProperty("modelResolution");
  });

  it.each([
    {
      label: "guardrails without named endpoints",
      message: "0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. We removed them for the following reasons (an endpoint may have matched multiple reasons):\nPaid model training violation (account settings): 1 endpoint excluded; configurable at https://openrouter.ai/settings/privacy\nZDR violation (account settings): 1 endpoint excluded; configurable at https://openrouter.ai/settings/privacy",
      metadata: { failed_routing_step: "Filter by Guardrails", ineligibility_reasons: [
        { reason: "paid-model-training-violation-by-account", endpoint_count: 1 },
        { reason: "zdr-violation-by-account", endpoint_count: 1 }
      ] },
      expected: ["Paid model training violation (account settings)", "ZDR violation (account settings)"],
      guardrail: true,
      absent: ["DeepSeek was excluded"]
    },
    {
      label: "guardrails with a named endpoint",
      message: "DeepSeek was excluded by account ZDR. sk-or-v1-" + "a".repeat(64),
      metadata: { failed_routing_step: "Filter by Guardrails" },
      expected: ["DeepSeek was excluded by account ZDR"],
      guardrail: true,
      absent: ["Paid model training", "sk-or-v1-"]
    },
    {
      label: "legacy data-policy message",
      message: "No endpoints found matching your data policy (Zero data retention).",
      metadata: {},
      expected: ["Zero data retention"],
      guardrail: true,
      absent: ["DeepSeek was excluded", "Paid model training"]
    },
    {
      label: "unknown model",
      message: "Unknown model fixture/model.",
      metadata: {},
      expected: ["Unknown model fixture/model."],
      guardrail: false,
      absent: ["current routing policy"]
    },
    {
      label: "tool compatibility",
      message: "No endpoints found that support tool use.",
      metadata: { failed_routing_step: "Filter by Tool Compatibility" },
      expected: ["No endpoints found that support tool use."],
      guardrail: false,
      absent: ["current routing policy"]
    }
  ])("renders OpenRouter HTTP 404 for $label in CLI and Action summaries", async ({ message, metadata, expected, guardrail, absent }) => {
    const home = mkdtempSync(path.join(scratch, "openrouter-404-"));
    const summaryPath = path.join(home, "step-summary.md");
    const fake = createFakeComments();
    const refused = vi.fn(async () => Response.json({ error: { message, code: 404, metadata } }, { status: 404 }));
    vi.stubEnv("CODEGENIE_HOME", home);
    vi.stubEnv("OPENROUTER_API_KEY", "fixture-only-openrouter-key");
    try {
      let error: unknown;
      await expect(executeGitHubActionCommand([], {
        env: actionEnv(pullRequestPayload(), "pull_request", { GITHUB_STEP_SUMMARY: summaryPath }),
        issueComments: fake.client, minEditIntervalMs: 0, writeOutput() {},
        runReview: async () => {
          const runner = await createPiRunner({
            llmConfig: { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017",
              reasoning: "high", maxConcurrentCalls: 1 },
            telemetry: nullTelemetry(), logger: { debug() {}, info() {}, warn() {}, error() {} },
            runSignal: new AbortController().signal,
            fetchForCall: () => ({ fetch: refused }),
            hooks: { checkpoint: () => "ok", onUsage() {} }
          });
          try {
            await runner.runStructured({ stage: 7, prompt: "fixture", schema: SubmitPacketReviewSchema,
              templateVersion: "fixture", timeoutMs: 1000 });
          } catch (cause) {
            error = cause;
            throw cause;
          }
          throw new Error("fixture HTTP 404 unexpectedly completed");
        }
      })).rejects.toMatchObject({ code: "llm_call_failed", context: {
        reason: guardrail ? "openrouter_guardrail_404" : "request_error"
      } });
      expect(refused).toHaveBeenCalledOnce();
      expect(error).toBeInstanceOf(CodegenieError);
      for (const text of [renderCodegenieError(error as CodegenieError), readFileSync(summaryPath, "utf8")]) {
        expect(text).toContain("HTTP 404");
        for (const excerpt of expected) expect(text).toContain(excerpt);
        for (const excerpt of absent) expect(text).not.toContain(excerpt);
        if (guardrail) expect(text).toContain("Select a model with an endpoint allowed by that policy.");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sanitizes every failure comment: mentions, HTML comments and secrets", async () => {
    async function failureBody(error: CodegenieError): Promise<string> {
      const fake = createFakeComments();
      await expect(
        executeGitHubActionCommand([], {
          env: actionEnv(pullRequestPayload(), "pull_request"),
          issueComments: fake.client,
          minEditIntervalMs: 0,
          writeOutput: () => undefined,
          runReview: async () => {
            throw error;
          }
        })
      ).rejects.toBe(error);
      return (fake.calls.at(-1) as { body: string }).body;
    }
    const hostile = "ping @octocat <!-- hidden --> token=abcdefghijklmnopqrstuv";
    for (const error of [
      new CodegenieError("llm_call_failed", "provider failed", { context: { providerMessage: hostile } }),
      new CodegenieError("config_error", `unknown model openrouter/x; ${hostile}`, { context: { modelResolution: "unknown_model" } })
    ]) {
      const body = await failureBody(error);
      expect(body).toContain("`@octocat`");
      expect(body).not.toContain("<!-- hidden -->");
      expect(body).not.toContain("abcdefghijklmnopqrstuv");
      expect(body).toContain(STATUS_COMMENT_MARKER);
    }
  });

  it("uses the bundle in the Action even if the self-hosted runner has a user catalog", async () => {
    vi.resetModules();
    const { PI_AI_VERSION } = await import("@earendil-works/pi-ai");
    const { executeGitHubActionCommand: execute } = await import("../src/github-action/entrypoint.js");
    const { projectShardRow } = await import("../src/provider/local-models.js");
    const { createRealPiAiAdapter } = await import("../src/llm/pi-runner.js");
    const { getCodegeniePiModels } = await import("../src/provider/pi-ai-models.js");
    const row = JSON.parse(readFileSync(new URL("./fixtures/pi-dev-openrouter-1214.json", import.meta.url), "utf8"));
    const projected = projectShardRow(row);
    if (!("entry" in projected)) throw new Error(projected.skip);
    const home = mkdtempSync(path.join(scratch, "local-catalog-"));
    const provider = "openrouter";
    const model = projected.entry.id;
    const userOnly = "deepseek/user-only-fixture";
    writeFileSync(path.join(home, "models.json"), JSON.stringify({
      schemaVersion: 1, source: "https://pi.dev/api/models/providers", syncedAt: new Date(0).toISOString(),
      syncedForPiAi: PI_AI_VERSION, providers: { openrouter: { models: [
        { ...projected.entry, name: "User 1214" },
        { ...projected.entry, id: userOnly }
      ] } }
    }));

    vi.stubEnv("OPENROUTER_API_KEY", "fixture-only-action-key");
    vi.stubEnv("CODEGENIE_HOME", home);
    const comments = createFakeComments();
    try {
      expect(getCodegeniePiModels().getModel(provider, model)?.name).toBe("User 1214");
      expect(await createRealPiAiAdapter().resolveModel({ provider, model })).toMatchObject({ catalogUse: { source: "local" } });
      const runReview = vi.fn(async (argv: string[]) => {
        expect(argv).toContain(model);
        expect(argv).toContain("high");
        expect(getCodegeniePiModels().getModel(provider, userOnly)).toBeUndefined();
        const adapter = createRealPiAiAdapter();
        expect(await adapter.resolveModel({ provider, model })).toMatchObject({ id: model, catalogUse: { source: "bundled" } });
        expect(await adapter.resolveModel({ provider, model: userOnly })).toBeUndefined();
        return { runId: "bundled-catalog", runDir: home, reportMarkdown: "Review complete." };
      });
      await expect(execute(["--model", `${provider}/${model}:high`], {
        env: actionEnv(pullRequestPayload(), "pull_request"),
        issueComments: comments.client, minEditIntervalMs: 0, writeOutput() {}, runReview
      })).resolves.toBeUndefined();
      expect(runReview).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects unknown flags and invalid booleans", () => {
    expect(() => parseGitHubActionArgs(["--bogus", "x"])).toThrow(/unknown github-action flag/u);
    expect(() => parseGitHubActionArgs(["--depth", "deep"])).toThrow("unknown github-action flag: --depth");
    expect(() => parseGitHubActionArgs(["--on-pull-request", "yes"])).toThrow(/must be/u);
    expect(() => parseGitHubActionArgs(["--trigger-phrase", " "])).toThrow(/must not be empty/u);
    const parsed = parseGitHubActionArgs([
      "--allowed-associations", "OWNER, MEMBER",
      "--allowed-users", "alice,bob",
      "--preflight-only", "true"
    ]);
    expect(parsed.allowedAssociations).toEqual(["OWNER", "MEMBER"]);
    expect(parsed.allowedUsers).toEqual(["alice", "bob"]);
    expect(parsed.preflightOnly).toBe(true);
    expect(parsed.reviewPassthrough).toEqual([]);
  });
});

describe("issue comment client", () => {
  it("paginates listing, creates, updates, and reads collaborator permission", async () => {
    const calls: string[][] = [];
    const gh: RunGh = async (_repoRoot, args, opts) => {
      calls.push(args);
      const endpoint = args[1] ?? "";
      if (endpoint.endsWith("&page=1") && endpoint.includes("/issues/7/comments")) {
        return JSON.stringify(
          Array.from({ length: 100 }, (_value, index) => ({ id: index + 1, body: "x", user: { login: "u" } }))
        );
      }
      if (endpoint.endsWith("&page=2")) {
        return JSON.stringify([{ id: 101, body: "y", user: { login: "u", type: "User" } }]);
      }
      if (args.includes("POST")) {
        expect(JSON.parse(String(opts?.input))).toEqual({ body: "hello" });
        return JSON.stringify({ id: 55, body: "hello", user: { login: "codegenie[bot]", type: "Bot" } });
      }
      if (args.includes("PATCH")) {
        return "{}";
      }
      if (args.join(" ") === "api user --jq .login") {
        return "peter\n";
      }
      if (endpoint.includes("/collaborators/")) {
        return "write\n";
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    };
    const client = createIssueCommentClient("/repo", "acme/widgets", { runGh: gh });

    const comments = await client.listComments(7);
    expect(comments).toHaveLength(101);
    const created = await client.createComment(7, "hello");
    expect(created).toMatchObject({ id: 55, author: "codegenie[bot]", authorType: "Bot" });
    await client.updateComment(55, "updated");
    expect(calls.some((args) => args.includes("PATCH") && (args[1] ?? "").endsWith("/issues/comments/55"))).toBe(true);
    await expect(client.getCollaboratorPermission("alice")).resolves.toBe("write");
    await expect(client.getViewerLogin()).resolves.toBe("peter");
  });

  it("handles empty and installation-token /user responses without hiding authentication failures", async () => {
    const empty = createIssueCommentClient("/repo", "acme/widgets", {
      runGh: async () => "\n"
    });
    await expect(empty.getViewerLogin()).resolves.toBeUndefined();

    const installationToken = createIssueCommentClient("/repo", "acme/widgets", {
      runGh: async () => {
        throw new CodegenieError("gh_auth_failed", "gh: Resource not accessible by integration (HTTP 403)");
      }
    });
    await expect(installationToken.getViewerLogin()).resolves.toBeUndefined();

    const badCredentials = createIssueCommentClient("/repo", "acme/widgets", {
      runGh: async () => {
        throw new CodegenieError("gh_auth_failed", "gh: Bad credentials (HTTP 401)");
      }
    });
    await expect(badCredentials.getViewerLogin()).rejects.toMatchObject({ code: "gh_auth_failed" });
  });

  it("rejects malformed repository names", () => {
    expect(() => createIssueCommentClient("/repo", "not-a-repo")).toThrow(/invalid repository name/u);
  });
});

type WorkflowStep = {
  env?: Record<string, string>;
  id?: string;
  if?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
};

type WorkflowJob = {
  needs?: string;
  if?: string;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  steps?: WorkflowStep[];
};

type WorkflowDocument = {
  on?: Record<string, unknown>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean | string };
  jobs: Record<string, WorkflowJob>;
};

describe("GitHub Action and workflow contracts", () => {
  const workflowPaths = [
    ".github/workflows/codegenie-review.yml",
    "examples/workflows/codegenie-review.yml"
  ];

  it("forwards preflight and bot identity inputs through the composite action", () => {
    const raw = readFileSync(path.resolve("action.yml"), "utf8");
    const action = parseYaml(raw) as {
      inputs: Record<string, { description?: string; default?: string }>;
      outputs: Record<string, { value?: string }>;
      runs: { steps: WorkflowStep[] };
    };
    expect(action.inputs["allowed-associations"]?.default).toBe(DEFAULT_ALLOWED_ASSOCIATIONS.join(","));
    expect(action.inputs["on-pull-request"]?.description).toContain("ready_for_review");
    expect(action.inputs["bot-login"]).toBeDefined();
    expect(action.inputs["preflight-only"]).toBeDefined();
    expect(action.inputs).not.toHaveProperty("depth");
    expect(action.outputs["should-run"]?.value).toContain("steps.run.outputs.should-run");
    expect(action.outputs["pr-number"]?.value).toContain("steps.run.outputs.pr-number");

    const runStep = action.runs.steps.find((step) => step.id === "run");
    expect(runStep?.env).not.toHaveProperty("INPUT_DEPTH");
    expect(runStep?.run).not.toContain("--depth");
    expect(runStep?.run).toContain('args+=(--bot-login "$INPUT_BOT_LOGIN")');
    expect(action.inputs.models).toBeDefined();
    expect(runStep?.env?.INPUT_MODELS).toBe("${{ inputs.models }}");
    expect(runStep?.run).toContain('args+=(--models "$INPUT_MODELS")');
    expect(action.inputs["stage-models"]?.default).toBe("");
    expect(runStep?.env?.INPUT_STAGE_MODELS).toBe("${{ inputs.stage-models }}");
    expect(runStep?.run).toContain('if [ -n "$INPUT_STAGE_MODELS" ]; then\n  args+=(--stage-models "$INPUT_STAGE_MODELS")\nfi');
    expect(runStep?.run).toContain('args+=(--preflight-only "$INPUT_PREFLIGHT_ONLY")');
    const failurePath = runStep?.env?.CODEGENIE_FAILURE_PATH;
    expect(failurePath).toBe("${{ runner.temp }}/codegenie-failure.json");
    const uploadStep = action.runs.steps.find((step) => step.name === "Upload review report");
    expect(uploadStep?.uses).toBe("actions/upload-artifact@v7");
    expect(uploadStep?.if).toContain("always()");
    expect(uploadStep?.with?.path).toContain(failurePath);
  });

  it("keeps authorization in the binary and the documented concurrency policies", () => {
    const documents = workflowPaths.map((workflowPath, index) => {
      const raw = readFileSync(path.resolve(workflowPath), "utf8");
      // Authorization lives only in the codegenie binary; any YAML phrase or
      // association matching is a dual source of truth and forbidden.
      expect(raw, workflowPath).not.toContain("startsWith(");
      expect(raw, workflowPath).not.toContain("author_association");
      const workflow = parseYaml(raw) as WorkflowDocument;
      expect(workflow.jobs.preflight, workflowPath).toBeUndefined();
      expect(workflow.jobs.review, workflowPath).toBeDefined();
      expect(workflow.concurrency?.group, workflowPath).toContain("codegenie-review-pr-");
      // The example serves both lanes, so newest event wins. The dogfood
      // workflow is manual (comment-only): an unrelated comment must not cancel
      // an in-flight run, so it queues instead.
      expect(workflow.concurrency?.["cancel-in-progress"], workflowPath).toBe(index !== 0);
      return workflow;
    });
    expect(Object.keys(documents[0]?.on ?? {})).toEqual(["issue_comment"]);
    const example = documents[1];
    expect(Object.keys(example?.on ?? {}).sort()).toEqual(["issue_comment", "pull_request"]);
    const exampleStep = example?.jobs.review?.steps?.find((step) => step.uses?.startsWith("0xPolygon/codegenie@"));
    expect(exampleStep?.with?.["trigger-phrase"]).toBe("codegenie review");
    // The example's alias list must parse with the real parser, and its
    // default must be one of the aliases.
    const config = resolveModelConfig(exampleStep?.with?.model, parseModelAliases(exampleStep?.with?.models ?? ""));
    expect(config.aliases.size).toBeGreaterThan(1);
    expect(config.defaultModel?.alias).toBe(exampleStep?.with?.model);
    // models holds specs only; keys go in the step env.
    expect(exampleStep?.with?.models).not.toContain("secrets.");
    expect(Object.keys(exampleStep?.env ?? {})).toEqual(["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"]);
  });

  // The action installs the npm version read from its own package.json, so a
  // documented tag that lags the package ships a codegenie nobody released.
  it("pins every documented action reference to the current package version", () => {
    const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    // Only real step references — the dogfood workflow mentions the tag in prose
    // to explain why it builds from source instead.
    const documented = [...workflowPaths, "README.md"]
      .flatMap((filePath) => readFileSync(path.resolve(filePath), "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^-?\s*uses:\s*0xPolygon\/codegenie@/u.test(line))
        .map((line) => [filePath, line] as const));

    expect(documented.length).toBeGreaterThan(0);
    for (const [filePath, line] of documented) {
      expect(line, filePath).toContain(`0xPolygon/codegenie@v${version}`);
    }
  });

  it("pins pull-request runs to the base SHA and leaves comment runs on the default branch", () => {
    for (const workflowPath of workflowPaths) {
      const workflow = parseYaml(readFileSync(path.resolve(workflowPath), "utf8")) as WorkflowDocument;
      const checkout = workflow.jobs.review?.steps?.find((step) => step.uses === "actions/checkout@v7");
      // Evaluates to "" on issue_comment, so checkout falls back to the default branch.
      expect(checkout?.with?.ref, workflowPath).toContain("github.event.pull_request.base.sha || ''");
      expect(workflow.concurrency?.group, workflowPath).toContain("github.event.pull_request.number || github.event.issue.number");
    }
  });

  it("runs standalone CI against the PR head with actionlint available before every gate", () => {
    const ciPath = ".github/workflows/ci.yml";
    const raw = readFileSync(path.resolve(ciPath), "utf8");
    const workflow = parseYaml(raw) as WorkflowDocument;
    const steps = workflow.jobs.ci?.steps ?? [];

    const checkoutIndex = steps.findIndex((step) => step.uses === "actions/checkout@v7");
    const nodeIndex = steps.findIndex((step) => step.uses === "actions/setup-node@v7");
    const pnpmIndex = steps.findIndex((step) => step.uses === "pnpm/action-setup@v6");
    const foundryIndex = steps.findIndex((step) => (
      step.uses === "foundry-rs/foundry-toolchain@908c540300062bd5a7e473851cdb4282204cee09"
    ));
    const actionlintIndex = steps.findIndex((step) => step.name === "Install actionlint");
    const installIndex = steps.findIndex((step) => (
      step.run?.trim() === "pnpm install --frozen-lockfile --config.ignore-scripts=false"
    ));
    const checkIndex = steps.findIndex((step) => step.run?.trim() === "pnpm run check");
    const testIndex = steps.findIndex((step) => step.run?.trim() === "pnpm test");
    const buildIndex = steps.findIndex((step) => step.run?.trim() === "pnpm build");

    expect(checkoutIndex).toBeGreaterThanOrEqual(0);
    expect(steps[checkoutIndex]?.with?.ref).toContain("github.event.pull_request.head.sha");
    expect(steps[checkoutIndex]?.with?.ref).not.toContain("base.sha");
    expect(steps[nodeIndex]?.with?.["node-version"]).toBe("26.15.1");
    expect(steps[pnpmIndex]?.with?.version).toBe("11.15.1");
    expect(steps[foundryIndex]?.with).toMatchObject({ version: "v1.7.1", cache: false });
    expect(steps[installIndex]?.run?.trim()).toBe(
      "pnpm install --frozen-lockfile --config.ignore-scripts=false"
    );

    const actionlintStep = steps[actionlintIndex];
    expect(actionlintStep?.env?.ACTIONLINT_VERSION).toBe("1.7.12");
    expect(actionlintStep?.env?.ACTIONLINT_SHA256).toBe(
      "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
    );
    expect(actionlintStep?.run).toContain("actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz");
    expect(actionlintStep?.run).toContain("sha256sum --check");
    expect(actionlintStep?.run).toContain('>> "${GITHUB_PATH}"');
    expect(actionlintStep?.run).toContain('"${install_dir}/actionlint" -version');

    expect(raw).not.toContain("--ignore-scripts");
    expect(nodeIndex).toBeGreaterThan(checkoutIndex);
    expect(pnpmIndex).toBeGreaterThan(nodeIndex);
    expect(foundryIndex).toBeGreaterThan(pnpmIndex);
    expect(actionlintIndex).toBeGreaterThan(foundryIndex);
    expect(installIndex).toBeGreaterThan(actionlintIndex);
    expect(checkIndex).toBeGreaterThan(installIndex);
    expect(testIndex).toBeGreaterThan(checkIndex);
    expect(buildIndex).toBeGreaterThan(testIndex);
  });
});

describe("github client viewer-identity fallback", () => {
  const original = process.env.CODEGENIE_GITHUB_LOGIN;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.CODEGENIE_GITHUB_LOGIN;
    } else {
      process.env.CODEGENIE_GITHUB_LOGIN = original;
    }
  });

  function ghWithFailingUser(comments: unknown[]): RunGh {
    return async (_repoRoot, args) => {
      if (args[0] === "--version" || args.join(" ") === "auth status") {
        return "";
      }
      if (args.join(" ") === "repo view --json owner,name") {
        return JSON.stringify({ owner: { login: "acme" }, name: "widgets" });
      }
      if (args.join(" ") === "api user --jq .login") {
        throw new CodegenieError("gh_auth_failed", "installation tokens have no /user");
      }
      if (args[0] === "api" && String(args[1]).includes("/pulls/7/comments")) {
        return JSON.stringify(comments);
      }
      throw new Error(`unexpected gh args: ${args.join(" ")}`);
    };
  }

  it("uses the injected login when gh api user fails", async () => {
    process.env.CODEGENIE_GITHUB_LOGIN = "codegenie[bot]";
    const client = createGitHubClient("/repo", {
      runGh: ghWithFailingUser([
        { id: 1, path: "a.ts", side: "RIGHT", line: 3, body: "mine", user: { login: "codegenie[bot]" } },
        { id: 2, path: "b.ts", side: "RIGHT", line: 9, body: "theirs", user: { login: "alice" } }
      ])
    });
    const own = await client.listOwnComments(7);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ id: "1", author: "codegenie[bot]" });
  });

  it("still fails without an injected login", async () => {
    delete process.env.CODEGENIE_GITHUB_LOGIN;
    const client = createGitHubClient("/repo", { runGh: ghWithFailingUser([]) });
    await expect(client.listOwnComments(7)).rejects.toMatchObject({ code: "gh_auth_failed" });
  });
});
