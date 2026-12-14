import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config/schema.js";
import { parseDiff } from "../src/git/diff-parser.js";
import { sanitizeGitHubCommentBody } from "../src/github/comment-sanitizer.js";
import { maybePublishToGitHub } from "../src/github/publisher.js";
import type {
  ExistingReviewThread,
  FinalFinding,
  GitHubClient,
  PullRequestMetadata,
  ReviewResult
} from "../src/types.js";
import { CodegenieError } from "../src/util/errors.js";
import { nullTelemetry } from "./helpers/git.js";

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
      failedHunks: 1,
      coverageByLevel: { deep: 0, normal: 1, light: 0, skip: 0 },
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
    expect(createdBodies[0]).toContain("**Partial review:** 2 hunks were not reviewed because budget was exhausted before dispatch.");
    expect(createdBodies[0]).toContain("Reviewed 1/3 hunks before stopping.");
    expect(createdBodies[0]).toContain("Verification incomplete for 1 candidate.");
    expect(createdBodies[0]).toContain("semantic composition skipped; deterministic fallback used");
  });

  it("approves a clean completed review only in approve mode", async () => {
    const created: Array<{ event: string; body: string }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review);
      }
    });
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });
    expect(record?.reviewEvent).toBe("APPROVE");
    expect(created[0]?.event).toBe("APPROVE");
    expect(created[0]?.body).toContain("Approved.");
    expect(created[0]?.body).toContain("codegenie:verdict=approve");
  });

  it("requests changes for findings and approves a clean review in approve mode", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) throw new Error("missing hunk");
    const created: Array<{ event: string }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review);
      }
    });
    await maybePublishToGitHub(reviewResult(finalFinding({ hunkId: hunk.id, line: 1 })), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff });
    expect(created[0]?.event).toBe("REQUEST_CHANGES");

    created.length = 0;
    await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff });
    expect(created[0]?.event).toBe("APPROVE");
  });

  it("names the open issues when approve mode requests changes with every inline comment suppressed", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) throw new Error("missing hunk");
    const created: Array<{ event: string; body: string }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review);
      }
    });
    const finding = finalFinding({ hunkId: hunk.id, line: 1 });
    await maybePublishToGitHub(reviewResult(finding), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve", summaryWhenNoFindings: false }
    }, nullTelemetry(), { github, diff, skipInlineComments: true });
    expect(created).toHaveLength(1);
    expect(created[0]?.event).toBe("REQUEST_CHANGES");
    expect(created[0]?.body).not.toMatch(/no open issues/iu);
    expect(created[0]?.body).toContain(finding.title);
  });

  it("keeps an untouched prior request open and settles a touched one", async () => {
    const diff = parseDiff(RAW_DIFF);
    const prior = "a".repeat(64);
    const head = "h".repeat(40);
    const reviews = [{
      id: "9",
      state: "CHANGES_REQUESTED",
      commitId: "c".repeat(40),
      submittedAt: "2026-01-01T00:00:00Z",
      body: `<!-- codegenie:verdict=approve;commit=${"c".repeat(40)};open=${prior}:src%2Fapp.ts:1:RIGHT -->`
    }];
    const blocked = fakeGithub({
      reviews,
      compared: [{ path: "src/app.ts", patchMissing: false, addedLines: [], deletedLines: [] }],
      createReview: async () => undefined
    });
    const blockedRecord = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github: blocked, diff });
    expect(blockedRecord?.reviewEvent).toBe("REQUEST_CHANGES");

    const settled = fakeGithub({
      reviews,
      compared: [{ path: "src/app.ts", patchMissing: false, addedLines: [1], deletedLines: [1] }],
      createReview: async () => undefined
    });
    const settledRecord = await maybePublishToGitHub(reviewResult(), { ...resolved(), pr: { ...pr(), headSha: head }, headSha: head }, {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github: settled, diff });
    expect(settledRecord?.reviewEvent).toBe("APPROVE");
  });

  it("keeps open issues from a comment review that still carries the verdict marker", async () => {
    const diff = parseDiff(RAW_DIFF);
    const prior = "b".repeat(64);
    const github = fakeGithub({
      reviews: [{
        id: "9",
        state: "COMMENTED",
        commitId: "c".repeat(40),
        submittedAt: "2026-01-01T00:00:00Z",
        body: `<!-- codegenie:verdict=approve;commit=${"c".repeat(40)};open=${prior}:src%2Fapp.ts:1:RIGHT -->`
      }],
      compared: [{ path: "src/app.ts", patchMissing: false, addedLines: [1], deletedLines: [] }],
      createReview: async () => undefined
    });
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff });
    expect(record?.reviewEvent).toBe("REQUEST_CHANGES");
  });

  it("carries a standing change request past a later markerless comment-mode review", async () => {
    const diff = parseDiff(RAW_DIFF);
    const prior = "d".repeat(64);
    const created: Array<{ event: string; body: string }> = [];
    const github = fakeGithub({
      reviews: [{
        id: "9",
        state: "CHANGES_REQUESTED",
        commitId: "c".repeat(40),
        submittedAt: "2026-01-01T00:00:00Z",
        body: `<!-- codegenie:verdict=approve;commit=${"c".repeat(40)};open=${prior}:src%2Fapp.ts:1:RIGHT -->`
      }, {
        id: "10",
        state: "COMMENTED",
        commitId: "c".repeat(40),
        submittedAt: "2026-01-02T00:00:00Z",
        body: "Comment-mode review without a verdict marker."
      }],
      compared: [{ path: "src/app.ts", patchMissing: false, addedLines: [], deletedLines: [] }],
      createReview: async (_number, review) => {
        created.push(review);
      }
    });
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff });
    expect(record?.reviewEvent).toBe("REQUEST_CHANGES");
    expect(created[0]?.body).toContain("Still open from the previous review");
    expect(created[0]?.body).toContain("src/app.ts:1");
  });

  it("posts COMMENT instead of APPROVE when prior reviews cannot be listed", async () => {
    const created: Array<{ event: string; body: string }> = [];
    const github = fakeGithub({
      listOwnReviews: async () => {
        throw new CodegenieError("github_post_failed", "rate limited");
      },
      createReview: async (_number, review) => {
        created.push(review);
      }
    });
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });
    expect(record?.reviewEvent).toBe("COMMENT");
    expect(created).toHaveLength(1);
    expect(created[0]?.event).toBe("COMMENT");
    expect(created[0]?.body.trim().length).toBeGreaterThan(0);
  });

  it("records an anchorless summary-only finding so a later clean run cannot approve over it", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) throw new Error("missing hunk");
    const { anchor: _anchor, ...unanchored } = finalFinding({ hunkId: hunk.id, line: 1, fingerprint: "9".repeat(64) });
    const summaryOnly: FinalFinding = { ...unanchored, publication: "summary-only" };
    const approve = { ...defaultConfig, github: { ...defaultConfig.github, reviewMode: "approve" as const } };

    const firstBodies: string[] = [];
    // The marker parser accepts only hex commit ids, so give the first run a hex head.
    const hexHead = { ...resolved(), pr: { ...pr(), headSha: "e".repeat(40) }, headSha: "e".repeat(40) };
    const first = await maybePublishToGitHub({ ...reviewResult(), summaryOnlyFindings: [summaryOnly], noFindings: false }, hexHead, approve, nullTelemetry(), {
      github: fakeGithub({ viewPr: async () => hexHead.pr, createReview: async (_number, review) => { firstBodies.push(review.body); } }),
      diff
    });
    expect(first?.reviewEvent).toBe("REQUEST_CHANGES");
    expect(firstBodies[0]).toContain(`${"9".repeat(64)}:src%2Fapp.ts:0:RIGHT`);

    const prior = [{ id: "9", state: "CHANGES_REQUESTED", commitId: "c".repeat(40), submittedAt: "2026-01-01T00:00:00Z", body: firstBodies[0] ?? "" }];
    const untouchedBodies: string[] = [];
    const untouched = await maybePublishToGitHub(reviewResult(), resolved(), approve, nullTelemetry(), {
      github: fakeGithub({ reviews: prior, compared: [], createReview: async (_number, review) => { untouchedBodies.push(review.body); } }),
      diff
    });
    expect(untouched?.reviewEvent).toBe("REQUEST_CHANGES");
    expect(untouchedBodies[0]).toContain("- `src/app.ts` was not changed since the last request");

    // Control: once the file changes and the finding is not raised again, the clean run approves.
    const changed = await maybePublishToGitHub(reviewResult(), resolved(), approve, nullTelemetry(), {
      github: fakeGithub({ reviews: prior, compared: [{ path: "src/app.ts", patchMissing: false, addedLines: [3], deletedLines: [] }] }),
      diff
    });
    expect(changed?.reviewEvent).toBe("APPROVE");
  });

  it("keeps a carried issue open when the compare is unavailable, e.g. after a force-push", async () => {
    const prior = "7".repeat(64);
    const github = fakeGithub({
      reviews: [{
        id: "9",
        state: "CHANGES_REQUESTED",
        commitId: "c".repeat(40),
        submittedAt: "2026-01-01T00:00:00Z",
        body: `<!-- codegenie:verdict=approve;commit=${"c".repeat(40)};open=${prior}:src%2Fapp.ts:1:RIGHT -->`
      }],
      createReview: async () => undefined
    });
    github.compareFiles = async () => {
      throw new CodegenieError("github_post_failed", "compare is diverged, not a fast-forward");
    };
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });
    expect(record?.reviewEvent).toBe("REQUEST_CHANGES");
  });

  it("settles an un-rebased carried line against its own commit on the next run", async () => {
    const diff = parseDiff(RAW_DIFF);
    const issueFp = "4".repeat(64);
    const c1 = "c".repeat(40);
    const runAHead = "e".repeat(40);
    const approve = { ...defaultConfig, github: { ...defaultConfig.github, reviewMode: "approve" as const } };
    // Run A: the compare from C1 is diverged (force-push), so the carried line cannot move onto run A's head.
    const runABodies: string[] = [];
    const runA = fakeGithub({
      viewPr: async () => ({ ...pr(), headSha: runAHead }),
      reviews: [{ id: "9", state: "CHANGES_REQUESTED", commitId: c1, submittedAt: "2026-01-01T00:00:00Z",
        body: `<!-- codegenie:verdict=approve;commit=${c1};open=${issueFp}:src%2Fapp.ts:4:RIGHT -->` }],
      createReview: async (_number, review) => { runABodies.push(review.body); }
    });
    runA.compareFiles = async () => {
      throw new CodegenieError("github_post_failed", "compare is diverged, not a fast-forward");
    };
    await maybePublishToGitHub(reviewResult(), { ...resolved(), pr: { ...pr(), headSha: runAHead }, headSha: runAHead }, approve, nullTelemetry(), { github: runA, diff });
    expect(runABodies[0]).toContain(`${issueFp}:src%2Fapp.ts:4:RIGHT:${c1}`);

    // Run B: run A's head deleted an unrelated old line 4, while nothing changed at the issue since C1.
    const comparedFrom: string[] = [];
    const runB = fakeGithub({
      reviews: [{ id: "10", state: "CHANGES_REQUESTED", commitId: runAHead, submittedAt: "2026-01-02T00:00:00Z", body: runABodies[0] ?? "" }]
    });
    runB.compareFiles = async (base) => {
      comparedFrom.push(base);
      return base === runAHead ? [{ path: "src/app.ts", patchMissing: false, addedLines: [], deletedLines: [4] }] : [];
    };
    const record = await maybePublishToGitHub(reviewResult(), resolved(), approve, nullTelemetry(), { github: runB, diff });
    expect(comparedFrom).toEqual([c1]);
    expect(record?.reviewEvent).toBe("REQUEST_CHANGES");
  });

  it("settles an issue raised by two prior reviews against the newer review's window", async () => {
    const diff = parseDiff(RAW_DIFF);
    const shared = "5".repeat(64);
    const c1 = "c".repeat(40);
    const c2 = "d".repeat(40);
    const bodies: string[] = [];
    const github = fakeGithub({
      reviews: [{
        id: "9", state: "CHANGES_REQUESTED", commitId: c1, submittedAt: "2026-01-01T00:00:00Z",
        body: `<!-- codegenie:verdict=approve;commit=${c1};open=${shared}:src%2Fapp.ts:1:RIGHT -->`
      }, {
        id: "11", state: "CHANGES_REQUESTED", commitId: c2, submittedAt: "2026-01-03T00:00:00Z", body: "Markerless change request from a failed lookup."
      }],
      comments: [{
        id: "c1", pullRequestReviewId: "11", path: "src/app.ts", line: 1, side: "RIGHT", author: "codebot",
        isCodegenie: true, fingerprint: shared, body: `<!-- codegenie:fingerprint=${shared};run=r -->`
      }],
      createReview: async (_number, review) => { bodies.push(review.body); }
    });
    // Line 1 changed between C1 and C2, before the newer review raised the issue again; nothing changed since C2.
    github.compareFiles = async (base) =>
      base === c1 ? [{ path: "src/app.ts", patchMissing: false, addedLines: [1], deletedLines: [1] }] : [];
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff });
    expect(record?.reviewEvent).toBe("REQUEST_CHANGES");
    expect(bodies[0]).toContain("src/app.ts:1");
  });

  it("does not approve a hunk-less push such as binary or mode-only changes", async () => {
    const result = reviewResult();
    const record = await maybePublishToGitHub({ ...result, coverage: { ...result.coverage, totalHunks: 0, reviewedHunks: 0 } }, resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github: fakeGithub(), diff: parseDiff(RAW_DIFF) });
    expect(record?.reviewEvent).toBe("COMMENT");
  });

  it("does not approve when the diff had hunks but none were reviewed", async () => {
    const result = reviewResult();
    const record = await maybePublishToGitHub({ ...result, coverage: { ...result.coverage, reviewedHunks: 0, skippedHunks: 1, excludedHunks: 1 } }, resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github: fakeGithub(), diff: parseDiff(RAW_DIFF) });
    expect(record?.reviewEvent).toBe("COMMENT");
  });

  it("omits the verdict marker when prior reviews cannot be listed", async () => {
    const created: Array<{ event: string; body: string }> = [];
    const github = fakeGithub({
      listOwnReviews: async () => {
        throw new CodegenieError("github_post_failed", "rate limited");
      },
      createReview: async (_number, review) => {
        created.push(review);
      }
    });
    await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });
    expect(created[0]?.event).toBe("COMMENT");
    expect(created[0]?.body).not.toContain("codegenie:verdict=");
  });

  it("carries a standing change request past a later failed-lookup review and its own inline issue", async () => {
    const diff = parseDiff(RAW_DIFF);
    const older = "1".repeat(64);
    const newer = "2".repeat(64);
    const github = fakeGithub({
      reviews: [{
        id: "9",
        state: "CHANGES_REQUESTED",
        commitId: "c".repeat(40),
        submittedAt: "2026-01-01T00:00:00Z",
        body: `<!-- codegenie:verdict=approve;commit=${"c".repeat(40)};open=${older}:src%2Fapp.ts:1:RIGHT -->`
      }, {
        id: "10",
        state: "COMMENTED",
        commitId: "d".repeat(40),
        submittedAt: "2026-01-02T00:00:00Z",
        body: "No open issues."
      }, {
        id: "11",
        state: "CHANGES_REQUESTED",
        commitId: "d".repeat(40),
        submittedAt: "2026-01-03T00:00:00Z",
        body: "Markerless change request from a failed lookup."
      }],
      comments: [{
        id: "c1",
        pullRequestReviewId: "11",
        path: "src/lib.ts",
        line: 7,
        side: "RIGHT",
        author: "codebot",
        isCodegenie: true,
        fingerprint: newer,
        body: `<!-- codegenie:fingerprint=${newer};run=r -->`
      }],
      createReview: async () => undefined
    });
    const created: string[] = [];
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), {
      github: { ...github, createReview: async (_number, review) => { created.push(review.body); } },
      diff
    });
    expect(record?.reviewEvent).toBe("REQUEST_CHANGES");
    expect(created[0]).toContain("src/app.ts:1");
    expect(created[0]).toContain("src/lib.ts:7");
    expect(created[0]).toContain(`${older}:src%2Fapp.ts:1:RIGHT`);
    expect(created[0]).toContain(`${newer}:src%2Flib.ts:7:RIGHT`);
  });

  it("falls back to COMMENT on an own-PR rejection of the final summary-only post", async () => {
    const diff = parseDiff(RAW_DIFF);
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) throw new Error("missing hunk");
    const findings = ["a", "b", "c"].map((char, index) =>
      finalFinding({ id: `f${index}`, hunkId: hunk.id, line: 1, fingerprint: char.repeat(64) })
    );
    const calls: Array<{ event: string; comments: number }> = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        calls.push({ event: review.event, comments: review.comments.length });
        if (review.comments.length > 0) {
          throw github422({ errors: [{ index: 0 }] });
        }
        if (review.event !== "COMMENT") {
          throw new CodegenieError("github_post_failed", "Can not request changes on your own pull request", {
            context: { httpStatus: 422, responseBody: { message: "Can not request changes on your own pull request" } }
          });
        }
      }
    });
    const record = await maybePublishToGitHub(reviewResult(...findings), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff });
    expect(calls).toEqual([
      { event: "REQUEST_CHANGES", comments: 3 },
      { event: "REQUEST_CHANGES", comments: 2 },
      { event: "REQUEST_CHANGES", comments: 1 },
      { event: "REQUEST_CHANGES", comments: 0 },
      { event: "COMMENT", comments: 0 }
    ]);
    expect(record?.status).toBe("summary_only_fallback");
    expect(record?.verdictFallback).toBe("own_pr");
    expect(record?.reviewEvent).toBe("COMMENT");
  });

  it("falls back to COMMENT when GitHub rejects a verdict on the author's own PR", async () => {
    const created: string[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review.event);
        if (review.event !== "COMMENT") {
          throw new CodegenieError("github_post_failed", "Can not approve your own pull request", {
            context: { httpStatus: 422, responseBody: { message: "Can not approve your own pull request" } }
          });
        }
      }
    });
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });
    expect(created).toEqual(["APPROVE", "COMMENT"]);
    expect(record?.verdictFallback).toBe("own_pr");
    expect(record?.reviewEvent).toBe("COMMENT");
  });

  it("falls back to COMMENT when the repository does not let GitHub Actions approve pull requests", async () => {
    const created: string[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review.event);
        if (review.event !== "COMMENT") {
          throw new CodegenieError("github_post_failed", "gh api failed", {
            context: { httpStatus: 422, responseBody: { message: "GitHub Actions is not permitted to approve pull requests." } }
          });
        }
      }
    });
    const record = await maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) });
    expect(created).toEqual(["APPROVE", "COMMENT"]);
    expect(record?.status).toBe("posted");
    expect(record?.verdictFallback).toBe("actions_not_permitted");
    expect(record?.reviewEvent).toBe("COMMENT");
  });

  it("does not treat an unrelated 422 on a summary-only verdict as a refusal", async () => {
    const created: string[] = [];
    const github = fakeGithub({
      createReview: async (_number, review) => {
        created.push(review.event);
        throw new CodegenieError("github_post_failed", "gh api failed", {
          context: { httpStatus: 422, responseBody: { message: "Validation Failed" } }
        });
      }
    });
    await expect(maybePublishToGitHub(reviewResult(), resolved(), {
      ...defaultConfig,
      github: { ...defaultConfig.github, reviewMode: "approve" }
    }, nullTelemetry(), { github, diff: parseDiff(RAW_DIFF) })).rejects.toThrow();
    expect(created.every((event) => event === "APPROVE")).toBe(true);
  });
});

function fakeGithub(
  opts: {
    comments?: ExistingReviewThread[];
    reviews?: import("../src/types.js").OwnPullRequestReview[];
    compared?: import("../src/types.js").ComparedFileLines[];
    viewPr?: GitHubClient["viewPr"];
    listOwnReviews?: GitHubClient["listOwnReviews"];
    createReview?: GitHubClient["createReview"];
  } = {}
): GitHubClient {
  return {
    viewPr: opts.viewPr ?? (async () => pr()),
    listOwnComments: async () => opts.comments ?? [],
    listOwnReviews: opts.listOwnReviews ?? (async () => opts.reviews ?? []),
    dismissReview: async () => undefined,
    compareFiles: async () => opts.compared ?? [],
    createReview: opts.createReview ?? (async () => undefined)
  };
}

function resolved() {
  return {
    mode: "github_pr" as const,
    repoRoot: "/repo",
    baseRef: "b".repeat(40),
    headRef: "h".repeat(40),
    mergeBase: "m".repeat(40),
    headSha: "h".repeat(40),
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
    headSha: "h".repeat(40)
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
