import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { parseDiff } from "../src/git/diff-parser.js";
import { sanitizeGitHubCommentBody, scrubGitHubSecrets } from "../src/github/comment-sanitizer.js";
import { maybePublishToGitHub } from "../src/github/publisher.js";
import type {
  ExistingReviewThread,
  FinalFinding,
  GitHubClient,
  PullRequestMetadata,
  ReviewResult
} from "../src/types.js";
import { CodegenieError } from "../src/util/errors.js";
import { parseVerdictMarker } from "../src/github/review-verdict.js";
import { createGitClient } from "../src/git/git-client.js";
import { commitAll, git, initRepo, writeRepoFile, nullTelemetry } from "./helpers/git.js";

const RAW_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,1 +1,1 @@",
  "-export const value = 1;",
  "+export const value = 2; // CODEGENIE_FAKE_FINDING",
  ""
].join("\n");

const MIXED_ANCHOR_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,1 +1,3 @@",
  "-export const oldValue = 1;",
  "+export const value = 1;",
  "+export const next = 2;",
  "+export const third = 3;",
  ""
].join("\n");

const DELETED_AND_LEFT_DIFF = [
  "diff --git a/src/deleted.ts b/src/deleted.ts",
  "deleted file mode 100644",
  "index 1111111..0000000",
  "--- a/src/deleted.ts",
  "+++ /dev/null",
  "@@ -1,1 +0,0 @@",
  "-export const removed = true;",
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,1 +1,2 @@",
  "-export const oldValue = 1;",
  "+export const value = 1;",
  "+export const next = 2;",
  ""
].join("\n");

describe("GitHub publisher", () => {
  it("sanitizes GitHub comment bodies deterministically", () => {
    expect(
      sanitizeGitHubCommentBody(
        "hello @team <!-- forged --> token = abcdefghijklmnop AKIA1234567890ABCDEF"
      )
    ).toBe("hello `@team`  token = [redacted:secret] [redacted:pattern]");
  });

  it("preserves repeated object and array references while masking real cycles in scrubGitHubSecrets (#639)", () => {
    const anchor = { path: "app.ts", line: 1, side: "RIGHT", hunkId: "h1" };
    const sharedList = [anchor];
    const cyclicObj: Record<string, unknown> = { note: "Authorization: Bearer secret-value" };
    cyclicObj.self = cyclicObj;
    const cyclicArr: unknown[] = ["ok"];
    cyclicArr.push(cyclicArr);

    const scrubbed = scrubGitHubSecrets({
      anchor,
      mergedAnchors: [anchor],
      listA: sharedList,
      listB: sharedList,
      cyclicObj,
      cyclicArr
    }) as {
      anchor: typeof anchor;
      mergedAnchors: Array<typeof anchor>;
      listA: Array<typeof anchor>;
      listB: Array<typeof anchor>;
      cyclicObj: { note: string; self: string };
      cyclicArr: unknown[];
    };

    expect(scrubbed.anchor).toEqual(anchor);
    expect(scrubbed.mergedAnchors).toEqual([anchor]);
    expect(scrubbed.listA).toEqual([anchor]);
    expect(scrubbed.listB).toEqual([anchor]);
    expect(scrubbed.cyclicObj).toEqual({ note: "Authorization: [redacted:secret]", self: "[redacted:circular]" });
    expect(scrubbed.cyclicArr).toEqual(["ok", "[redacted:circular]"]);
  });

  it("posts one sanitized COMMENT review and records the posting outcome", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const finding = finalFinding({ hunkId: hunk.id, line: 1, finalBody: "Fix @team. <!--bad--> token = abcdefghijklmnop" });
    const created: Array<{ body: string; comments: Array<{ body: string; line: number }> }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review);
      }
    });
    const result = reviewResult(finding);

    const record = await maybePublishToGitHub(result, resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff,
      provenance: { version: "9.9.9", commit: "abcdef012345", runUrl: "https://github.com/acme/repo/actions/runs/123" }
    });

    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(1);
    expect(result.posting?.status).toBe("posted");
    expect(created).toHaveLength(1);
    expect(created[0]?.comments).toHaveLength(1);
    expect(created[0]?.body).toContain("Found issues.");
    expect(created[0]?.body?.endsWith("\n\n— codegenie v9.9.9 (`abcdef0123`) · [View Workflow Job](https://github.com/acme/repo/actions/runs/123)")).toBe(true);
    expect(created[0]?.comments[0]?.body).toContain("`@team`");
    expect(created[0]?.comments[0]?.body).not.toContain("<!--bad-->");
    expect(created[0]?.comments[0]?.body).toContain("<!-- codegenie:fingerprint=");
  });

  it("publishes the run model, effort and billed total in the review footer", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]!.hunks[0]!;
    const result = reviewResult(finalFinding({ hunkId: hunk.id, line: 1 }));
    result.runStats = { model: { provider: "openrouter", id: "deepseek/model", reasoning: "high" }, usedModels: [{ provider: "openrouter", id: "deepseek/model" }, { provider: "openrouter", id: "other" }] };
    result.budgetSummary = { usage: { modelCalls: 2, totalTokens: 4, costUSD: 0.38, costSource: "billed", byStage: [] } } as unknown as NonNullable<ReviewResult["budgetSummary"]>;
    let body = "";
    const github = fakeGithub({ createReview: async (_number, review) => { body = review.body ?? ""; } });
    await maybePublishToGitHub(result, resolved(), defaultConfig, nullTelemetry(), { github, diff, provenance: { version: "1", runUrl: "https://example.com/run" } });
    expect(body).toContain("— codegenie v1 · openrouter/deepseek/model +1 more · high · $0.38 · [View Workflow Job](https://example.com/run)");
  });

  it("fails before posting when the PR head changed after resolution", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const viewOpts: Array<{ refresh?: boolean } | undefined> = [];
    const github = fakeGithub({
      viewPr: async (_number, opts) => {
        viewOpts.push(opts);
        return { ...pr(), headSha: "n".repeat(40) };
      },
      createReview: async () => {
        throw new Error("must not post when PR head moved");
      }
    });

    await expect(
      maybePublishToGitHub(reviewResult(finalFinding({ hunkId: hunk.id, line: 1 })), resolved(), defaultConfig, nullTelemetry(), {
        github,
        diff
      })
    ).rejects.toMatchObject({
      code: "github_post_failed",
      message: expect.stringContaining("changed while review was running")
    });
    expect(viewOpts).toEqual([{ refresh: true }]);
  });

  it("demotes invalid anchors into the review body instead of posting them inline", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const finding = finalFinding({ hunkId: hunk.id, line: 2, side: "LEFT" });
    const created: Array<{ body: string; comments: unknown[] }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review);
      }
    });

    const record = await maybePublishToGitHub(reviewResult(finding), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(0);
    expect(record?.demotedToBody).toBe(1);
    expect(created[0]?.comments).toEqual([]);
    expect(created[0]?.body).toContain("Inline findings included in the review body");
  });

  it("posts a configured no-finding summary comment", async () => {
    const created: Array<{ body: string; comments: unknown[] }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review);
      }
    });

    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, summaryWhenNoFindings: true }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });

    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(0);
    expect(created).toEqual([expect.objectContaining({ comments: [], body: expect.stringMatching(/^Found issues\.\n\n— codegenie v\S+( \(`[0-9a-f]{1,10}`\))?( · \[View Workflow Job\]\(.+\))?$/u), event: "COMMENT" })]);
  });

  it("caps oversized inline and review bodies before posting", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const finding = finalFinding({
      hunkId: hunk.id,
      line: 1,
      finalBody: "x".repeat(20_000)
    });
    const result = reviewResult(finding);
    result.postingPlan = {
      ...result.postingPlan!,
      reviewBody: "y".repeat(100_000)
    };
    const created: Array<{ body: string; comments: Array<{ body: string }> }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review);
      }
    });

    await maybePublishToGitHub(result, resolved(), defaultConfig, nullTelemetry(), { github, diff });

    expect(created[0]?.body.length).toBeLessThanOrEqual(60_000);
    expect(created[0]?.body).toContain("... (truncated)");
    expect(created[0]?.comments[0]?.body.length).toBeLessThanOrEqual(10_200);
    expect(created[0]?.comments[0]?.body).toContain("... (truncated)");
  });

  it("skips duplicate inline findings without demoting them", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const finding = finalFinding({ hunkId: hunk.id, line: 1 });
    const github = fakeGithub({
      comments: [
        {
          id: "prior",
          path: "src/app.ts",
          line: 1,
          side: "RIGHT",
          author: "codebot",
          isCodegenie: true,
          fingerprint: finding.fingerprint
        }
      ],
      createReview: async () => {
        throw new Error("duplicate-only run should not post");
      }
    });

    const record = await maybePublishToGitHub(reviewResult(finding), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(record?.status).toBe("skipped_all_duplicates");
    expect(record?.skippedDuplicates).toBe(1);
    expect(record?.demotedToBody).toBe(0);
  });

  it("recovers from a 422 by demoting identified rejected comments and retrying", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const first = finalFinding({ id: "f1", hunkId: hunk.id, line: 1 });
    const second = finalFinding({ id: "f2", hunkId: hunk.id, line: 1, fingerprint: "b".repeat(64) });
    const commentCounts: number[] = [];
    const bodies: string[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        bodies.push(review.body);
        if (commentCounts.length === 1) {
          throw github422({ errors: [{ index: 0 }] });
        }
      }
    });

    const record = await maybePublishToGitHub(reviewResult(first, second), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff,
      provenance: { version: "9.9.9", commit: "abcdef012345", runUrl: "https://github.com/acme/repo/actions/runs/123" }
    });

    expect(commentCounts).toEqual([2, 1]);
    // The provenance footer stays the last line even after the 422 retry
    // demotes a finding into the body, and it never duplicates.
    const retriedBody = bodies[1] ?? "";
    expect(retriedBody.endsWith("\n\n— codegenie v9.9.9 (`abcdef0123`) · [View Workflow Job](https://github.com/acme/repo/actions/runs/123)")).toBe(true);
    expect(retriedBody.match(/— codegenie v/gu)).toHaveLength(1);
    expect(retriedBody).toContain("Inline findings included in the review body");
    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(1);
    expect(record?.demotedToBody).toBe(1);
    expect(record?.attempts).toEqual([
      { httpStatus: 422, commentCount: 2, outcome: "rejected" },
      { commentCount: 1, outcome: "ok" }
    ]);
  });

  it("tries local 422 suspect classes in order before demoting later classes", async () => {
    const diff = parseDiff(MIXED_ANCHOR_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const left = finalFinding({
      id: "left",
      hunkId: hunk.id,
      line: 1,
      side: "LEFT",
      fingerprint: "b".repeat(64),
      finalBody: "LEFT-side comment should move to the body."
    });
    const multiline = finalFinding({
      id: "multi",
      hunkId: hunk.id,
      line: 2,
      startLine: 1,
      fingerprint: "c".repeat(64),
      finalBody: "Valid multiline comment should stay inline."
    });
    const right = finalFinding({
      id: "right",
      hunkId: hunk.id,
      line: 3,
      fingerprint: "d".repeat(64),
      finalBody: "Right single-line comment should stay inline."
    });
    const commentCounts: number[] = [];
    const postedBodies: string[] = [];
    const postedCommentBodies: string[][] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length === 1) {
          throw github422({ message: "Validation failed without comment indexes" });
        }
        postedBodies.push(review.body);
        postedCommentBodies.push(review.comments.map((comment) => comment.body));
      }
    });

    const record = await maybePublishToGitHub(reviewResult(left, multiline, right), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(commentCounts).toEqual([3, 2]);
    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(2);
    expect(record?.demotedToBody).toBe(1);
    expect(postedBodies[0]).toContain("LEFT-side comment should move to the body.");
    expect(postedBodies[0]).not.toContain("Valid multiline comment should stay inline.");
    expect(postedBodies[0]).not.toContain("Right single-line comment should stay inline.");
    expect(postedCommentBodies[0]).toEqual([
      expect.stringContaining("Valid multiline comment should stay inline."),
      expect.stringContaining("Right single-line comment should stay inline.")
    ]);
  });

  it("demotes deleted-file anchors before other LEFT-side anchors on unidentified 422s", async () => {
    const diff = parseDiff(DELETED_AND_LEFT_DIFF);
    const deletedHunk = diff.files.find((file) => file.path === "src/deleted.ts")?.hunks[0];
    const appHunk = diff.files.find((file) => file.path === "src/app.ts")?.hunks[0];
    if (!deletedHunk || !appHunk) {
      throw new Error("missing hunks");
    }
    const deleted = finalFinding({
      id: "deleted",
      path: "src/deleted.ts",
      hunkId: deletedHunk.id,
      line: 1,
      side: "LEFT",
      fingerprint: "b".repeat(64),
      finalBody: "Deleted-file comment should move to the body first."
    });
    const left = finalFinding({
      id: "left",
      path: "src/app.ts",
      hunkId: appHunk.id,
      line: 1,
      side: "LEFT",
      fingerprint: "c".repeat(64),
      finalBody: "Ordinary LEFT-side comment should stay inline."
    });
    const right = finalFinding({
      id: "right",
      path: "src/app.ts",
      hunkId: appHunk.id,
      line: 2,
      side: "RIGHT",
      fingerprint: "d".repeat(64),
      finalBody: "Right-side comment should stay inline."
    });
    const commentCounts: number[] = [];
    const postedBodies: string[] = [];
    const postedCommentBodies: string[][] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length === 1) {
          throw github422({ message: "Validation failed without comment indexes" });
        }
        postedBodies.push(review.body);
        postedCommentBodies.push(review.comments.map((comment) => comment.body));
      }
    });

    const record = await maybePublishToGitHub(reviewResult(deleted, left, right), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(commentCounts).toEqual([3, 2]);
    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(2);
    expect(record?.demotedToBody).toBe(1);
    expect(postedBodies[0]).toContain("Deleted-file comment should move to the body first.");
    expect(postedBodies[0]).not.toContain("Ordinary LEFT-side comment should stay inline.");
    expect(postedBodies[0]).not.toContain("Right-side comment should stay inline.");
    expect(postedCommentBodies[0]).toEqual([
      expect.stringContaining("Ordinary LEFT-side comment should stay inline."),
      expect.stringContaining("Right-side comment should stay inline.")
    ]);
  });

  it("demotes path-line-side identified 422 failures before local suspect fallback", async () => {
    const diff = parseDiff(MIXED_ANCHOR_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const left = finalFinding({
      id: "left",
      hunkId: hunk.id,
      line: 1,
      side: "LEFT",
      fingerprint: "b".repeat(64),
      finalBody: "Valid LEFT-side comment should stay inline."
    });
    const right = finalFinding({
      id: "right",
      hunkId: hunk.id,
      line: 3,
      fingerprint: "c".repeat(64),
      finalBody: "Path-identified comment should move to the body."
    });
    const commentCounts: number[] = [];
    const postedBodies: string[] = [];
    const postedCommentBodies: string[][] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length === 1) {
          throw github422({ errors: [{ path: "src/app.ts", line: 3, side: "RIGHT" }] });
        }
        postedBodies.push(review.body);
        postedCommentBodies.push(review.comments.map((comment) => comment.body));
      }
    });

    const record = await maybePublishToGitHub(reviewResult(left, right), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(commentCounts).toEqual([2, 1]);
    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(1);
    expect(record?.demotedToBody).toBe(1);
    expect(postedBodies[0]).toContain("Path-identified comment should move to the body.");
    expect(postedBodies[0]).not.toContain("Valid LEFT-side comment should stay inline.");
    expect(postedCommentBodies[0]).toEqual([expect.stringContaining("Valid LEFT-side comment should stay inline.")]);
  });

  it("uses the third attempt to preserve remaining valid inline comments after a second unidentified 422", async () => {
    const diff = parseDiff(MIXED_ANCHOR_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const left = finalFinding({
      id: "left",
      hunkId: hunk.id,
      line: 1,
      side: "LEFT",
      fingerprint: "b".repeat(64),
      finalBody: "LEFT-side comment should move to the body."
    });
    const multiline = finalFinding({
      id: "multi",
      hunkId: hunk.id,
      line: 2,
      startLine: 1,
      fingerprint: "c".repeat(64),
      finalBody: "Multiline comment should move to the body."
    });
    const right = finalFinding({
      id: "right",
      hunkId: hunk.id,
      line: 3,
      fingerprint: "d".repeat(64),
      finalBody: "Remaining right comment should move to the summary-only fallback."
    });
    const commentCounts: number[] = [];
    const postedBodies: string[] = [];
    const postedCommentBodies: string[][] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length <= 2) {
          throw github422({ message: "Validation failed without comment indexes" });
        }
        postedBodies.push(review.body);
        postedCommentBodies.push(review.comments.map((comment) => comment.body));
      }
    });

    const record = await maybePublishToGitHub(reviewResult(left, multiline, right), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(commentCounts).toEqual([3, 2, 1]);
    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(1);
    expect(record?.demotedToBody).toBe(2);
    expect(postedBodies[0]).toContain("LEFT-side comment should move to the body.");
    expect(postedBodies[0]).toContain("Multiline comment should move to the body.");
    expect(postedBodies[0]).not.toContain("Remaining right comment should move to the summary-only fallback.");
    expect(postedCommentBodies[0]).toEqual([
      expect.stringContaining("Remaining right comment should move to the summary-only fallback.")
    ]);
  });

  it("sanitizes 422-demoted findings and reports summary-only fallback when all comments demote", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const finding = finalFinding({
      id: "f1",
      hunkId: hunk.id,
      line: 1,
      finalBody: "Ping @team <!-- hidden --> token = abcdefghijklmnop"
    });
    const commentCounts: number[] = [];
    const postedBodies: string[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length === 1) {
          throw github422({ errors: [{ index: 0 }] });
        }
        postedBodies.push(review.body);
      }
    });

    const record = await maybePublishToGitHub(reviewResult(finding), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(commentCounts).toEqual([1, 0]);
    expect(record?.status).toBe("summary_only_fallback");
    expect(record?.inlinePosted).toBe(0);
    expect(record?.demotedToBody).toBe(1);
    expect(postedBodies[0]).toContain("`@team`");
    expect(postedBodies[0]).toContain("[redacted:secret]");
    expect(postedBodies[0]).not.toContain("<!-- hidden -->");
  });

  it("uses the third attempt to preserve valid inline comments after repeated identified rejections", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const findings = [
      finalFinding({ id: "f1", hunkId: hunk.id, line: 1, fingerprint: "a".repeat(64) }),
      finalFinding({ id: "f2", hunkId: hunk.id, line: 1, fingerprint: "b".repeat(64) }),
      finalFinding({ id: "f3", hunkId: hunk.id, line: 1, fingerprint: "c".repeat(64) })
    ];
    const commentCounts: number[] = [];
    const postedComments: string[][] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length <= 2) {
          throw github422({ errors: [{ index: 0 }] });
        }
        postedComments.push(review.comments.map((comment) => comment.body));
      }
    });

    const record = await maybePublishToGitHub(reviewResult(...findings), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(commentCounts).toEqual([3, 2, 1]);
    expect(record?.status).toBe("posted");
    expect(record?.inlinePosted).toBe(1);
    expect(record?.demotedToBody).toBe(2);
    expect(postedComments[0]).toHaveLength(1);
  });

  it("falls back to a summary-only review after three inline 422 rejections", async () => {
    const diff = parseDiff(MIXED_ANCHOR_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const left = finalFinding({
      id: "left",
      hunkId: hunk.id,
      line: 1,
      side: "LEFT",
      fingerprint: "b".repeat(64),
      finalBody: "LEFT-side comment should move to the body."
    });
    const multiline = finalFinding({
      id: "multi",
      hunkId: hunk.id,
      line: 2,
      startLine: 1,
      fingerprint: "c".repeat(64),
      finalBody: "Multiline comment should move to the body."
    });
    const right = finalFinding({
      id: "right",
      hunkId: hunk.id,
      line: 3,
      fingerprint: "d".repeat(64),
      finalBody: "Remaining right comment should move to the summary-only fallback."
    });
    const commentCounts: number[] = [];
    const postedBodies: string[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length <= 3) {
          throw github422({ message: "Validation failed without comment indexes" });
        }
        postedBodies.push(review.body);
      }
    });

    const record = await maybePublishToGitHub(reviewResult(left, multiline, right), resolved(), defaultConfig, nullTelemetry(), {
      github,
      diff
    });

    expect(commentCounts).toEqual([3, 2, 1, 0]);
    expect(record?.status).toBe("summary_only_fallback");
    expect(record?.inlinePosted).toBe(0);
    expect(record?.demotedToBody).toBe(3);
    expect(record?.attempts).toEqual([
      { httpStatus: 422, commentCount: 3, outcome: "rejected" },
      { httpStatus: 422, commentCount: 2, outcome: "rejected" },
      { httpStatus: 422, commentCount: 1, outcome: "rejected" },
      { commentCount: 0, outcome: "fallback_summary_only" }
    ]);
    expect(postedBodies[0]).toContain("LEFT-side comment should move to the body.");
    expect(postedBodies[0]).toContain("Multiline comment should move to the body.");
    expect(postedBodies[0]).toContain("Remaining right comment should move to the summary-only fallback.");
  });

  it("fails only if the summary-only fallback review is also rejected", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const commentCounts: number[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        if (commentCounts.length === 1) {
          throw github422({ message: "Validation failed without comment indexes" });
        }
        throw new CodegenieError("github_post_failed", "summary body rejected", {
          context: { httpStatus: 500 }
        });
      }
    });

    await expect(
      maybePublishToGitHub(reviewResult(finalFinding({ hunkId: hunk.id, line: 1 })), resolved(), defaultConfig, nullTelemetry(), {
        github,
        diff
      })
    ).rejects.toMatchObject({
      code: "github_post_failed",
      message: "summary body rejected"
    });
    expect(commentCounts).toEqual([1, 0]);
  });

  it("fails fast on non-422 GitHub posting errors", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) {
      throw new Error("missing hunk");
    }
    const commentCounts: number[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        commentCounts.push(review.comments.length);
        throw new CodegenieError("github_post_failed", "bad credentials", {
          context: { httpStatus: 401 }
        });
      }
    });

    await expect(
      maybePublishToGitHub(reviewResult(finalFinding({ hunkId: hunk.id, line: 1 })), resolved(), defaultConfig, nullTelemetry(), {
        github,
        diff
      })
    ).rejects.toMatchObject({
      code: "github_post_failed",
      message: "bad credentials"
    });
    expect(commentCounts).toEqual([1]);
  });

  it("adds partial coverage disclosure to posting bodies that do not already include it", async () => {
    const createdBodies: string[] = [];
    const result = reviewResult();
    result.coverage = {
      totalHunks: 3,
      reviewedHunks: 1,
      skippedHunks: 0,
      failedHunks: 2,
      coverageByLevel: { deep: 0, normal: 3, light: 0, skip: 0 },
      degradedPlanning: false,
      budgetStopped: true,
      budgetStop: {
        reason: "max_budget_tokens",
        stage: 7,
        elapsedMs: 10_000,
        timeoutMs: 600_000,
        hardTimeoutMs: 660_000,
        remainingRuntimeMs: 100_000,
        reservedTailRuntimeMs: 60_000,
        modelCalls: 4,
        inFlightModelCalls: 0,
        projectedModelCalls: 4,
        totalTokens: 1_000,
        inFlightTokens: 0,
        projectedTokens: 1_000,
        maxBudgetTokens: 1_000,
        remainingTokens: 0,
        reservedTokens: 0
      },
      verificationIncompleteCount: 1,
      partial: true,
      reasons: ["semantic composition skipped; deterministic fallback used"]
    };
    result.postingPlan = {
      inline: [],
      reviewBody: "Found issues."
    };
    const github = fakeGithub({
      createReview: async (_number, review) => {
        createdBodies.push(review.body);
      }
    });

    const record = await maybePublishToGitHub(result, resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, summaryWhenNoFindings: true }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });

    expect(record?.status).toBe("posted");
    expect(createdBodies[0]).toContain("Sorry, this review is incomplete.");
    expect(createdBodies[0]).toContain("## Coverage");
    expect(createdBodies[0]).toContain("**Partial review:** 2 hunks did not complete review.");
    expect(createdBodies[0]).toContain("Reviewed 1/3 hunks before stopping.");
    expect(createdBodies[0]).toContain("Verification incomplete for 1 candidate.");
    expect(createdBodies[0]).toContain("semantic composition skipped; deterministic fallback used");
  });

  it("reuses the exact-head approval and its review receipt on a rerun", async () => {
    const lane = verdictLane();
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewEvent: "APPROVE", reviewId: "1" });
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ status: "unchanged", reviewEvent: "APPROVE", reviewId: "1" });
    expect(lane.posts).toHaveLength(1);
    expect(lane.posts[0]?.body).toContain("no blocking findings");
    expect(lane.posts[0]?.body).toContain("does not guarantee correctness");
  });

  it("cannot approve over a markerless standing change request, even after recording prior-unknown", async () => {
    const lane = verdictLane();
    lane.history.push({ id: "0", state: "CHANGES_REQUESTED", commitId: pr().headSha, submittedAt: "2026-01-01T00:00:00Z" });
    for (let i = 0; i < 3; i += 1) {
      await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewEvent: "REQUEST_CHANGES", reviewReason: "prior-unknown" });
    }
    expect(lane.posts).toHaveLength(1);
  });

  it("lists a duplicate-skipped finding and prioritizes it over unresolved questions", async () => {
    const diff = parseDiff(RAW_DIFF);
    const finding = finalFinding({ hunkId: diff.files[0]!.hunks[0]!.id, line: 1 });
    const result = reviewResult(finding);
    const question = "Does this apply to existing callers?";
    result.needsHumanAttention = [{ question, files: [finding.path], symbols: [], reason: "Missing context", confidence: "medium" }];
    result.postingPlan!.reviewBody = `1 confirmed finding retained from completed work.\n\n- ${question}`;
    const posts: Array<Parameters<GitHubClient["createReview"]>[1]> = [];
    const github = fakeGithub({
      comments: [{ id: "prior", author: "bot", isCodegenie: true, path: finding.path, line: 1,
        side: "RIGHT", fingerprint: finding.fingerprint }],
      createReview: async (_number, review) => { posts.push(review); }
    });

    await expect(maybePublishToGitHub(result, resolved(), {
      ...defaultConfig, github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff, git: { lsTreeEntry: async () => undefined } })).resolves.toMatchObject({
      reviewEvent: "REQUEST_CHANGES", reviewReason: "findings", inlinePosted: 0, skippedDuplicates: 1
    });

    expect(posts).toHaveLength(1);
    expect(posts[0]?.comments).toEqual([]);
    expect(posts[0]?.body).toContain(`- \`${finding.path}:1\` · ${finding.title}`);
    expect(posts[0]?.body).toContain(question);
    expect(parseVerdictMarker(posts[0]!.body)).toMatchObject({
      reason: "findings", open: [{ fingerprint: finding.fingerprint }]
    });
  });

  it("reposts a body-only finding when the reason changes on the same commit and open set", async () => {
    const lane = verdictLane();
    const finding = finalFinding({ hunkId: "h", line: 1 });
    const result = { ...reviewResult(), summaryOnlyFindings: [{ ...finding, publication: "summary-only" as const }] };
    lane.unreadable = true;
    await expect(lane.run(result)).resolves.toMatchObject({ reviewReason: "prior-unknown" });
    expect(lane.posts[0]?.comments).toEqual([]);
    expect(lane.posts[0]?.body).toContain(`- \`${finding.path}:1\` · ${finding.title}`);
    expect(parseVerdictMarker(lane.posts[0]!.body)?.open).toMatchObject([{ fingerprint: finding.fingerprint, path: finding.path }]);
    lane.unreadable = false;
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewEvent: "REQUEST_CHANGES", reviewReason: "findings", reviewId: "2" });
    const first = parseVerdictMarker(lane.posts[0]!.body)!;
    const second = parseVerdictMarker(lane.posts[1]!.body)!;
    expect(second).toEqual({ ...first, reason: "findings" });
    const rewordedFinding = { ...finding, title: "Same finding, different title", publication: "summary-only" as const };
    await expect(lane.run({ ...reviewResult(), summaryOnlyFindings: [rewordedFinding] }))
      .resolves.toMatchObject({ status: "unchanged", reviewEvent: "REQUEST_CHANGES", reviewReason: "findings", reviewId: "2" });
    expect(lane.posts).toHaveLength(2);
  });

  it("keeps comment behavior if its history is unavailable and honors suppressed inline comments", async () => {
    const result = { ...defaultConfig, github: { ...defaultConfig.github, summaryWhenNoFindings: true } };
    const posted: string[] = [];
    const github = fakeGithub({ listOwnReviews: async () => { throw new Error("history unavailable"); },
      createReview: async (_number, review) => { posted.push(review.event); } });
    await expect(maybePublishToGitHub(reviewResult(), resolved(), result, nullTelemetry(), { github }))
      .resolves.toMatchObject({ reviewEvent: "COMMENT" });
    await expect(maybePublishToGitHub(reviewResult(), resolved(), result, nullTelemetry(), { github, skipInlineComments: true }))
      .resolves.toBeUndefined();
    expect(posted).toEqual(["COMMENT"]);
  });

  it("keeps verdict mode after the repository changes its mode to comment", async () => {
    const lane = verdictLane();
    await lane.run(reviewResult());
    lane.snapshot.headSha = "e".repeat(40);
    const diff = parseDiff("diff --git a/codegenie.toml b/codegenie.toml\n--- a/codegenie.toml\n+++ b/codegenie.toml\n@@ -1 +1 @@\n-reviewMode = \"approve\"\n+reviewMode = \"comment\"\n");
    await expect(lane.run(reviewResult(), { diff, mode: "comment" })).resolves.toMatchObject({
      reviewEvent: "REQUEST_CHANGES", reviewReason: "policy-changed", reviewId: "2"
    });
  });

  it("rejects malformed markers and respects the newest dismissal on equal timestamps", async () => {
    const lane = verdictLane();
    lane.history.push({ id: "9", state: "CHANGES_REQUESTED", commitId: pr().headSha, submittedAt: "2026-01-01T00:00:00Z",
      body: `<!-- codegenie:verdict=v2;event=REQUEST_CHANGES;reason=findings;commit=${pr().headSha};open=invalid -->` });
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewReason: "prior-unknown" });
    lane.history.push({ id: "10", state: "DISMISSED", commitId: pr().headSha, submittedAt: "2026-01-01T00:00:00Z" });
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewEvent: "APPROVE" });
  });

  it("follows a pure rename and keeps the original issue open", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "src/app.ts", "before\nissue\nafter\n");
    const original = commitAll(repo, "original");
    const lane = verdictLane(repo);
    lane.snapshot.headSha = original;
    const diff = parseDiff(RAW_DIFF);
    const finding = finalFinding({ hunkId: diff.files[0]!.hunks[0]!.id, line: 2 });
    await lane.run({ ...reviewResult(), summaryOnlyFindings: [finding] });
    git(repo, ["mv", "src/app.ts", "src/renamed.ts"]);
    lane.snapshot.headSha = commitAll(repo, "rename");
    const renamed = parseDiff(git(repo, ["diff", "-M", original, lane.snapshot.headSha]));
    await expect(lane.run(reviewResult(), { diff: renamed })).resolves.toMatchObject({ reviewReason: "findings" });
    expect(parseVerdictMarker(lane.posts.at(-1)!.body)?.open).toMatchObject([{ path: "src/renamed.ts", fingerprint: finding.fingerprint }]);
    expect(lane.posts.at(-1)?.body).toContain(`- \`src/renamed.ts\` (carried, ${finding.fingerprint.slice(0, 8)})`);
  });

  it("settles a guard fix outside the original anchor and preserves the unchanged file after a rewrite", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "src/app.ts", "one\nstart\nissue1\nend\n");
    writeRepoFile(repo, "src/other.ts", "start\nissue2\nend\n");
    const base = commitAll(repo, "base");
    writeRepoFile(repo, "src/app.ts", "two\nstart\nissue1\nend\n");
    writeRepoFile(repo, "src/other.ts", "start\nissue2\nend\nother\n");
    const oldHead = commitAll(repo, "old head");
    const lane = verdictLane(repo);
    lane.snapshot.headSha = oldHead;
    const fixed = finalFinding({ hunkId: "h", line: 3 });
    const unchanged = finalFinding({ hunkId: "h", line: 2, path: "src/other.ts", fingerprint: "b".repeat(64) });
    await lane.run({ ...reviewResult(), summaryOnlyFindings: [fixed, unchanged] });
    git(repo, ["checkout", "--detach", base]);
    writeRepoFile(repo, "src/app.ts", "two\nguard\nstart\nissue1\nend\n");
    writeRepoFile(repo, "src/other.ts", "start\nissue2\nend\nother\n");
    lane.snapshot.headSha = commitAll(repo, "new head");
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewReason: "findings" });
    expect(parseVerdictMarker(lane.posts.at(-1)!.body)?.open.map((issue) => issue.fingerprint)).toEqual([unchanged.fingerprint]);
  });

  it.each(["codegenie.toml", ".codegenie/skills/local.md", ".github/workflows/review.yml"])(
    "blocks a policy file change to %s even without hunks", async (file) => {
      const lane = verdictLane();
      const diff = parseDiff(`diff --git a/${file} b/ordinary.ts\nsimilarity index 100%\nrename from ${file}\nrename to ordinary.ts\n`);
      await expect(lane.run(reviewResult(), { diff })).resolves.toMatchObject({ reviewReason: "policy-changed" });
    }
  );

  it("explains both protected paths in a rename and asks for human approval", async () => {
    const lane = verdictLane();
    const diff = parseDiff([
      "diff --git a/.codegenie/old.md b/.github/workflows/new.md",
      "similarity index 100%",
      "rename from .codegenie/old.md",
      "rename to .github/workflows/new.md",
      ""
    ].join("\n"));
    await expect(lane.run(reviewResult(), { diff })).resolves.toMatchObject({ reviewReason: "policy-changed" });
    expect(lane.posts[0]?.body).toContain([
      "## Policy changes and exclusions",
      "",
      "- `.codegenie/old.md` · protected path changed",
      "- `.github/workflows/new.md` · protected path changed",
      "",
      "A person needs to review and approve this PR."
    ].join("\n"));
  });

  it.each([
    ["no-hunks", { reviewedHunks: 0 }],
    ["incomplete", { partial: true }],
    ["failed", { unavailable: true, diagnostics: [{ kind: "failure", stage: 7, code: "llm_call_failed", reason: "offline fixture" }] }]
  ] as const)("requests changes for %s", async (reason, partialCoverage) => {
    const lane = verdictLane();
    const result = reviewResult();
    result.coverage = { ...result.coverage, ...partialCoverage } as ReviewResult["coverage"];
    await expect(lane.run(result)).resolves.toMatchObject({ reviewEvent: "REQUEST_CHANGES", reviewReason: reason });
  });

  it("approves a complete review with questions and no open findings", async () => {
    const lane = verdictLane();
    const result = reviewResult();
    const question = "Should the caller retry this response?";
    result.needsHumanAttention = [{ question, files: ["src/app.ts"], symbols: [], reason: "Follow-up", confidence: "medium" }];
    await expect(lane.run(result)).resolves.toMatchObject({ reviewEvent: "APPROVE" });
    expect(lane.posts[0]?.body).toContain("Approved: codegenie reported no blocking findings. This review does not guarantee correctness.");
    expect(lane.posts[0]?.body).toContain(`## Questions for a human\n\n- ${question}`);
    expect(lane.posts[0]?.body.match(/Should the caller retry this response/g)).toHaveLength(1);
  });

  it("requests changes for a planner skip", async () => {
    await expect(verdictLane().run(reviewResult(), { plannerSkipped: true })).resolves.toMatchObject({
      reviewEvent: "REQUEST_CHANGES", reviewReason: "incomplete"
    });
  });

  it("approves with a testing note in the body and keeps comment mode inline", async () => {
    const path = "test/app.test.ts";
    const diff = parseDiff(RAW_DIFF.replaceAll("src/app.ts", path));
    const note = {
      ...finalFinding({ hunkId: diff.files[0]!.hunks[0]!.id, line: 1, path }),
      title: "Add an empty input case",
      category: "testing" as const,
      mergedCategories: ["testing" as const]
    };
    const lane = verdictLane();
    await expect(lane.run(reviewResult(note), { diff, skipInlineComments: false })).resolves.toMatchObject({
      reviewEvent: "APPROVE", inlinePosted: 0
    });
    const body = lane.posts[0]!.body;
    expect(body).toContain("## Non-blocking notes\n\n- `test/app.test.ts:1` · Add an empty input case");
    expect(body).not.toContain("## Open findings");
    expect(parseVerdictMarker(body)?.open).toEqual([]);
    const commentLane = verdictLane();
    await expect(commentLane.run(reviewResult(note), { diff, mode: "comment", skipInlineComments: false })).resolves.toMatchObject({
      reviewEvent: "COMMENT", inlinePosted: 1
    });
    expect(commentLane.posts[0]!.body).not.toContain("## Non-blocking notes");
  });

  it.each([
    { name: "a production anchor", path: "src/app.ts", mergedCategories: ["testing"] },
    { name: "a test anchor merged with correctness", path: "test/app.test.ts", mergedCategories: ["testing", "correctness"] },
    { name: "no anchor", path: undefined, mergedCategories: ["testing"] }
  ] as const)("still blocks a testing finding with $name", async ({ path, mergedCategories }) => {
    const lane = verdictLane();
    const finding: FinalFinding = {
      ...finalFinding({ hunkId: "h", line: 1, path: path ?? "test/app.test.ts" }),
      path: "test/app.test.ts",
      category: "testing" as const,
      severity: "low" as const,
      mergedCategories: [...mergedCategories],
      publication: "summary-only" as const
    };
    if (path === undefined) delete finding.anchor;
    await expect(lane.run({ ...reviewResult(), summaryOnlyFindings: [finding] })).resolves.toMatchObject({
      reviewEvent: "REQUEST_CHANGES", reviewReason: "findings"
    });
    expect(lane.posts[0]!.body).not.toContain("## Non-blocking notes");
    expect(parseVerdictMarker(lane.posts[0]!.body)?.open).toMatchObject([{ fingerprint: finding.fingerprint }]);
  });

  it.each([
    { case: "settles a changed file", changed: true, event: "APPROVE" },
    { case: "keeps an unchanged file open", changed: false, event: "REQUEST_CHANGES" }
  ] as const)("a note sharing a carried fingerprint $case", async ({ changed, event }) => {
    const repo = initRepo();
    const path = "test/app.test.ts";
    writeRepoFile(repo, path, "assert.equal(actual, expected);\n");
    const lane = verdictLane(repo);
    lane.snapshot.headSha = commitAll(repo, "record finding");
    const finding = { ...finalFinding({ hunkId: "h", line: 1, path }), publication: "summary-only" as const };
    await expect(lane.run({ ...reviewResult(), summaryOnlyFindings: [finding] })).resolves.toMatchObject({ reviewReason: "findings" });
    const recorded = parseVerdictMarker(lane.posts[0]!.body)!.open;
    writeRepoFile(repo, changed ? path : "src/other.ts", "assert.equal(actual, 2);\n");
    lane.snapshot.headSha = commitAll(repo, "next round");
    const note = { ...finding, category: "testing" as const, title: "Add an empty input case" };
    await expect(lane.run({ ...reviewResult(), summaryOnlyFindings: [note] })).resolves.toMatchObject({ reviewEvent: event });
    const body = lane.posts[1]!.body;
    expect(body).toContain("## Non-blocking notes\n\n- `test/app.test.ts:1` · Add an empty input case");
    expect(parseVerdictMarker(body)?.open).toEqual(changed ? [] : recorded);
  });

  it("keeps the recording blob through an incomplete and zero-hunk review before settling a fix", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "src/app.ts", "export const value = 1;\n");
    const lane = verdictLane(repo);
    lane.snapshot.headSha = commitAll(repo, "record finding");
    const finding = finalFinding({ hunkId: "h", line: 1 });
    await lane.run({ ...reviewResult(), summaryOnlyFindings: [finding] });
    const original = parseVerdictMarker(lane.posts[0]!.body)?.open;
    writeRepoFile(repo, "src/app.ts", "check();\nexport const value = 1;\n");
    lane.snapshot.headSha = commitAll(repo, "guard fix");
    const incomplete = reviewResult();
    incomplete.coverage.partial = true;
    await expect(lane.run(incomplete)).resolves.toMatchObject({ reviewReason: "incomplete" });
    expect(parseVerdictMarker(lane.posts[1]!.body)?.open).toEqual(original);
    const noHunks = reviewResult();
    noHunks.coverage.reviewedHunks = 0;
    await expect(lane.run(noHunks)).resolves.toMatchObject({ reviewReason: "findings" });
    expect(parseVerdictMarker(lane.posts[2]!.body)?.open).toEqual(original);
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewEvent: "APPROVE" });
    expect(parseVerdictMarker(lane.posts[3]!.body)?.open).toEqual([]);
  });

  it("records a new blob when the same finding is re-raised on a changed file", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "src/app.ts", "export const value = 1;\n");
    const lane = verdictLane(repo);
    lane.snapshot.headSha = commitAll(repo, "record finding");
    const finding = finalFinding({ hunkId: "h", line: 1 });
    const result = { ...reviewResult(), summaryOnlyFindings: [finding] };
    await lane.run(result);
    const original = parseVerdictMarker(lane.posts[0]!.body)?.open[0]?.blob;
    writeRepoFile(repo, "src/app.ts", "check();\nexport const value = 1;\n");
    lane.snapshot.headSha = commitAll(repo, "partial fix");
    await expect(lane.run(result)).resolves.toMatchObject({ reviewReason: "findings" });
    const latest = parseVerdictMarker(lane.posts[1]!.body)?.open[0];
    expect(latest?.fingerprint).toBe(finding.fingerprint);
    expect(latest?.blob).not.toBe(original);
    expect(latest?.blob).toBe(git(repo, ["rev-parse", "HEAD:src/app.ts"]).trim());
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewReason: "findings", status: "unchanged" });
  });

  it("keeps LEFT anchors open on an unchanged blob, then settles when the blob changes", async () => {
    const repo = initRepo();
    writeRepoFile(repo, "src/app.ts", "kept\n");
    writeRepoFile(repo, "src/other.ts", "before\n");
    const lane = verdictLane(repo);
    lane.snapshot.headSha = commitAll(repo, "initial");
    const finding = finalFinding({ hunkId: "h", line: 3, side: "LEFT" });
    await lane.run({ ...reviewResult(), summaryOnlyFindings: [finding] });
    writeRepoFile(repo, "src/other.ts", "after\n");
    lane.snapshot.headSha = commitAll(repo, "unrelated change");
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewReason: "findings" });
    writeRepoFile(repo, "src/app.ts", "revised\n");
    lane.snapshot.headSha = commitAll(repo, "right blob changed");
    await expect(lane.run(reviewResult())).resolves.toMatchObject({ reviewEvent: "APPROVE" });
  });

  it("blocks a head move before publication and never posts inline comments for a different head", async () => {
    const lane = verdictLane();
    const initial = { ...lane.snapshot };
    lane.snapshot.headSha = "e".repeat(40);
    const receipt = await lane.run(reviewResult(), { resolvedPr: initial });
    expect(receipt).toMatchObject({ reviewReason: "head-moved", reviewId: "1" });
    expect(receipt?.reviewedSha).toBe(lane.posts[0]?.commitId);
    expect(lane.posts.map(({ event, commitId, comments }) => ({ event, commitId, comments })))
      .toEqual([{ event: "REQUEST_CHANGES", commitId: lane.snapshot.headSha, comments: [] }]);
    await expect(lane.run(reviewResult(), { resolvedPr: initial })).resolves.toMatchObject({
      status: "unchanged", reviewId: "1", reviewedSha: lane.posts[0]?.commitId
    });
    expect(lane.posts).toHaveLength(1);
  });

  it("supersedes an approval when the head moves during the POST", async () => {
    const lane = verdictLane();
    const originalHead = lane.snapshot.headSha;
    lane.afterPost = (event) => { if (event === "APPROVE") lane.snapshot.headSha = "e".repeat(40); };
    const receipt = await lane.run(reviewResult());
    expect(receipt).toMatchObject({ reviewEvent: "REQUEST_CHANGES", reviewReason: "head-moved", reviewId: "2" });
    expect(receipt?.reviewedSha).toBe(lane.posts[1]?.commitId);
    expect(lane.posts.map((item) => [item.event, item.commitId])).toEqual([
      ["APPROVE", originalHead], ["REQUEST_CHANGES", lane.snapshot.headSha]
    ]);
  });

  it.each(["you cannot approve your own pull request", "GitHub Actions is not permitted to approve pull requests"])(
    "fails after posting a neutral comment when GitHub says %s", async (message) => {
      const lane = verdictLane();
      lane.beforePost = (event) => { if (event === "APPROVE") throw github422({ message }); };
      const result = reviewResult();
      await expect(lane.run(result)).rejects.toMatchObject({
        code: "github_post_failed", posting: { reviewId: "1", reviewEvent: "COMMENT", requestedReviewEvent: "APPROVE", reviewReason: "refused" }
      });
      expect(lane.posts.map((review) => review.event)).toEqual(["COMMENT"]);
      expect(lane.posts[0]?.body).not.toContain("Approved");
      expect(result.posting).toMatchObject({ reviewEvent: "COMMENT", reviewReason: "refused", requestedReviewEvent: "APPROVE", reviewId: "1" });
      expect(parseVerdictMarker(lane.posts[0]!.body)).toMatchObject({ event: "COMMENT", reason: "refused" });
    }
  );

  it("does not treat unrelated HTTP 422 as an approval refusal", async () => {
    const lane = verdictLane();
    lane.beforePost = () => { throw github422({ message: "Validation failed" }); };
    await expect(lane.run(reviewResult())).rejects.toMatchObject({ code: "github_post_failed" });
    expect(lane.posts).toHaveLength(0);
  });
});

function fakeGithub(
  opts: {
    comments?: ExistingReviewThread[];
    reviews?: import("../src/types.js").OwnPullRequestReview[];
    viewPr?: GitHubClient["viewPr"];
    listOwnReviews?: GitHubClient["listOwnReviews"];
    createReview?: (...args: Parameters<GitHubClient["createReview"]>) => Promise<void | string>;
  } = {}
): GitHubClient {
  return {
    viewPr: opts.viewPr ?? (async () => pr()),
    listOwnComments: async () => opts.comments ?? [],
    listOwnReviews: opts.listOwnReviews ?? (async () => opts.reviews ?? []),
    getReviewIdentity: async () => "bot",
    createReview: async (...args) => await opts.createReview?.(...args) ?? "1"
  };
}

function verdictLane(repoRoot = "/repo") {
  const posts: Array<Parameters<GitHubClient["createReview"]>[1]> = [];
  const history: Awaited<ReturnType<GitHubClient["listOwnReviews"]>> = [];
  const snapshot = pr();
  const github = fakeGithub({
    viewPr: async () => ({ ...snapshot }),
    listOwnReviews: async () => {
      if (lane.unreadable) throw new Error("history unavailable");
      return history;
    },
    createReview: async (_number, review) => {
      lane.beforePost(review.event);
      posts.push(review);
      const id = String(posts.length);
      history.push({ id, state: { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[review.event],
        body: review.body, commitId: review.commitId, submittedAt: "2026-01-01T00:00:00Z" });
      lane.afterPost(review.event);
      return id;
    }
  });
  const lane = {
    snapshot, posts, history, unreadable: false,
    beforePost: (_event: string) => {},
    afterPost: (_event: string) => {},
    run(result: ReviewResult, opts: { resolvedPr?: PullRequestMetadata; diff?: ReturnType<typeof parseDiff>; mode?: "approve" | "comment"; plannerSkipped?: boolean; skipInlineComments?: boolean } = {}) {
      const pinned = opts.resolvedPr ?? { ...snapshot };
      return maybePublishToGitHub(result, { ...resolved(), repoRoot, pr: pinned, headSha: pinned.headSha }, {
        ...defaultConfig, github: { ...defaultConfig.github, reviewMode: opts.mode ?? "approve" }
      }, nullTelemetry(), { github, git: repoRoot === "/repo" ? { lsTreeEntry: async () => undefined } : createGitClient(repoRoot),
        skipInlineComments: opts.skipInlineComments ?? true,
        ...(opts.diff !== undefined ? { diff: opts.diff } : {}), ...(opts.plannerSkipped ? { plannerSkipped: true } : {}) });
    }
  };
  return lane;
}

function resolved() {
  return {
    mode: "github_pr" as const,
    repoRoot: "/repo",
    baseRef: "b".repeat(40),
    headRef: "d".repeat(40),
    mergeBase: "m".repeat(40),
    headSha: "d".repeat(40),
    pr: pr(),
    commits: [],
    rawDiff: RAW_DIFF
  };
}

function pr(): PullRequestMetadata {
  return {
    owner: "0xPolygon",
    repo: "codegenie",
    number: 1,
    title: "PR",
    body: "",
    url: "https://github.com/0xPolygon/codegenie/pull/1",
    baseRefName: "main",
    baseSha: "b".repeat(40),
    headRefName: "feature",
    headSha: "d".repeat(40)
  };
}

function reviewResult(...findings: FinalFinding[]): ReviewResult {
  return {
    summary: "Found issues.",
    coverage: {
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
    },
    findings,
    summaryOnlyFindings: [],
    needsHumanAttention: [],
    noFindings: findings.length === 0,
    postingPlan: {
      inline: findings.map((finding) => ({ findingId: finding.id, anchor: finding.anchor! })),
      reviewBody: "Found issues."
    }
  };
}

function finalFinding(
  overrides: {
    id?: string;
    hunkId: string;
    line: number;
    path?: string;
    side?: "RIGHT" | "LEFT";
    startLine?: number;
    startSide?: "RIGHT" | "LEFT";
    fingerprint?: string;
    finalBody?: string;
    confidence?: FinalFinding["confidence"];
  }
): FinalFinding {
  const id = overrides.id ?? "f1";
  const filePath = overrides.path ?? "src/app.ts";
  const anchor = {
    path: filePath,
    line: overrides.line,
    side: overrides.side ?? "RIGHT",
    hunkId: overrides.hunkId,
    ...(overrides.startLine !== undefined ? { startLine: overrides.startLine } : {}),
    ...(overrides.startSide !== undefined ? { startSide: overrides.startSide } : {})
  };
  return {
    id,
    title: "Changed value causes stale behavior",
    severity: "medium",
    confidence: overrides.confidence ?? "high",
    path: filePath,
    anchor,
    changedLine: true,
    category: "correctness",
    evidence: { changedCode: "+export const value = 2;" },
    failureMode: "The changed value breaks callers.",
    whyThisMatters: "Callers observe the wrong value.",
    suggestedFix: "Restore the old behavior.",
    verification: "The diff changes the value.",
    producedBy: { kind: "packet", stage: 7, packetId: "p1", lensId: "core/code-review", skillIds: [] },
    fingerprint: overrides.fingerprint ?? "a".repeat(64),
    finalBody: overrides.finalBody ?? "The changed value breaks callers.",
    publication: "inline",
    mergedCandidateIds: [id]
  };
}

function github422(responseBody: unknown): CodegenieError {
  return new CodegenieError("github_post_failed", "GitHub review creation failed", {
    context: { httpStatus: 422, responseBody }
  });
}
