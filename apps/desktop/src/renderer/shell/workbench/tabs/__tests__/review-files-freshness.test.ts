import { describe, expect, it } from "vitest";
import { REVIEW_FILES_FRESH_MS, reviewFilesStillFresh } from "../review-files-freshness";

const head = "a".repeat(40), base = "b".repeat(40), now = 10_000_000;
const old = now - REVIEW_FILES_FRESH_MS - 1;
const cached = { retained: { headSha: head, baseSha: base }, meta: { refreshKey: 0, at: old }, diffGeneration: 0, now };

describe("reviewFilesStillFresh", () => {
  it("keeps a published diff while its head is the PR's known head, however old the read", () => {
    expect(reviewFilesStillFresh({ ...cached, publishedDiff: true, prHeadSha: head })).toBe(true);
    expect(reviewFilesStillFresh({ ...cached, publishedDiff: true, reviewHeadSha: head, reviewBaseSha: base })).toBe(true);
  });

  it("re-reads when the head or base moved", () => {
    expect(reviewFilesStillFresh({ ...cached, meta: { refreshKey: 0, at: now }, publishedDiff: true, prHeadSha: "c".repeat(40) })).toBe(false);
    expect(reviewFilesStillFresh({ ...cached, meta: { refreshKey: 0, at: now }, publishedDiff: true, reviewBaseSha: "c".repeat(40) })).toBe(false);
    expect(reviewFilesStillFresh({ ...cached, publishedDiff: true, prHeadSha: head, prBaseSha: "c".repeat(40) })).toBe(false);
    expect(reviewFilesStillFresh({ ...cached, publishedDiff: true, prHeadSha: head, prBaseSha: base })).toBe(true);
  });

  it("ages out a diff with no known head, and a local base diff", () => {
    expect(reviewFilesStillFresh({ ...cached, publishedDiff: true })).toBe(false);
    expect(reviewFilesStillFresh({ ...cached, meta: { refreshKey: 0, at: now - 1 }, publishedDiff: true })).toBe(true);
    expect(reviewFilesStillFresh({ ...cached, publishedDiff: false, prHeadSha: head })).toBe(false);
  });

  it("re-reads after Retry (no meta), a new refresh generation, or with nothing cached", () => {
    expect(reviewFilesStillFresh({ ...cached, meta: undefined, publishedDiff: true, prHeadSha: head })).toBe(false);
    expect(reviewFilesStillFresh({ ...cached, diffGeneration: 1, publishedDiff: true, prHeadSha: head })).toBe(false);
    expect(reviewFilesStillFresh({ ...cached, retained: undefined, publishedDiff: true, prHeadSha: head })).toBe(false);
  });
});
