import { describe, expect, it } from "vitest";
import { formatVerdictMarker, parseVerdictMarker, type ReviewVerdict } from "../src/github/review-verdict.js";

const verdict: ReviewVerdict = {
  event: "REQUEST_CHANGES", commit: "a".repeat(40), reason: "findings",
  open: [{ fingerprint: "b".repeat(64), path: "src/file with space.ts", blob: "c".repeat(40) }]
};

describe("GitHub review markers", () => {
  it("round trips all fields", () => {
    expect(parseVerdictMarker(formatVerdictMarker(verdict))).toEqual(verdict);
  });

  it.each([
    (body: string) => body.replace("event=REQUEST_CHANGES", "event=APPROVE"),
    (body: string) => body.replace("reason=findings", "reason=other"),
    (body: string) => body.replace("verdict=v2", "verdict=v1"),
    (body: string) => body.replace("space.ts", "space%XX.ts"),
    (body: string) => body.replace("ccc", "zzc"),
    (body: string) => body + body
  ])("rejects malformed state instead of treating it as empty", (corrupt) => {
    expect(parseVerdictMarker(corrupt(formatVerdictMarker(verdict)))).toBeUndefined();
  });
});
