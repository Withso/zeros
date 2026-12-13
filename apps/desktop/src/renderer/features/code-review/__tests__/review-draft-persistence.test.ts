// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewDraftStore } from "../review-draft-store";
import {
  flushReviewDraftPersistence,
  forgetReviewDrafts,
  resetReviewDraftPersistenceForTests,
  reviewDraftPersistence,
} from "../review-draft-persistence";

const OWNER = JSON.stringify(["workspace-1", "local"]);
const OTHER = JSON.stringify(["workspace-2", "local"]);
const LINE = 'new:["src/a.ts","src/a.ts","additions",4,4,"abc"]';

/** A fresh store reading only what reached storage, as after a restart. */
function restart(owner = OWNER): ReviewDraftStore {
  flushReviewDraftPersistence();
  resetReviewDraftPersistenceForTests();
  return new ReviewDraftStore(undefined, reviewDraftPersistence(owner));
}

describe("persisted review drafts", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetReviewDraftPersistenceForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("brings unsent text back for the same workspace and line after a restart", () => {
    const store = new ReviewDraftStore(undefined, reviewDraftPersistence(OWNER));
    store.setBody(LINE, "A long review comment");
    const after = restart();
    expect(after.getSnapshot(LINE)).toMatchObject({
      body: "A long review comment",
      busy: false,
      error: null,
    });
    expect(after.getSnapshot(LINE)).toBe(after.getSnapshot(LINE));
    expect(after.getSnapshot('new:["src/a.ts","src/a.ts","additions",5,5,"abc"]').body).toBe("");
    expect(restart(OTHER).getSnapshot(LINE).body).toBe("");
  });

  it("writes on a debounce and flushes before unload", () => {
    vi.useFakeTimers();
    const store = new ReviewDraftStore(undefined, reviewDraftPersistence(OWNER));
    store.setBody(LINE, "Typed");
    expect(window.localStorage.getItem("zeros:review-drafts:v1")).toBeNull();
    window.dispatchEvent(new Event("beforeunload"));
    expect(window.localStorage.getItem("zeros:review-drafts:v1")).toContain("Typed");
    store.setBody(LINE, "Typed more");
    vi.advanceTimersByTime(500);
    expect(window.localStorage.getItem("zeros:review-drafts:v1")).toContain("Typed more");
  });

  it("clears the saved text when the comment is sent", async () => {
    const store = new ReviewDraftStore(undefined, reviewDraftPersistence(OWNER));
    store.setBody(LINE, "Send me");
    expect(await store.submit(LINE, async () => {})).toBe("submitted");
    expect(restart().getSnapshot(LINE).body).toBe("");
  });

  it("keeps the saved text when sending fails", async () => {
    const store = new ReviewDraftStore(undefined, reviewDraftPersistence(OWNER));
    store.setBody(LINE, "Offline draft");
    await store.submit(LINE, async () => {
      throw new Error("Offline");
    });
    expect(restart().getSnapshot(LINE).body).toBe("Offline draft");
  });

  it("clears the saved text on Cancel, including a draft not yet opened", () => {
    const store = new ReviewDraftStore(undefined, reviewDraftPersistence(OWNER));
    store.setBody(LINE, "Never mind");
    store.discard(LINE);
    expect(store.getSnapshot(LINE).body).toBe("");
    const after = restart();
    expect(after.getSnapshot(LINE).body).toBe("");

    reviewDraftPersistence(OWNER).set("reply:workspace:t1", "Reply");
    const fresh = restart();
    fresh.discard("reply:workspace:t1");
    expect(restart().getSnapshot("reply:workspace:t1").body).toBe("");
  });

  it("keeps only the newest drafts", () => {
    const persistence = reviewDraftPersistence(OWNER);
    for (let index = 0; index < 105; index++)
      persistence.set(`new:${index}`, `Draft ${index}`);
    const after = restart();
    expect(after.getSnapshot("new:0").body).toBe("");
    expect(after.getSnapshot("new:4").body).toBe("");
    expect(after.getSnapshot("new:5").body).toBe("Draft 5");
    expect(after.getSnapshot("new:104").body).toBe("Draft 104");
  });

  it("ignores malformed storage and forgets a deleted workspace", () => {
    window.localStorage.setItem("zeros:review-drafts:v1", "{not json");
    expect(restart().getSnapshot(LINE).body).toBe("");
    reviewDraftPersistence(OWNER).set(LINE, "Mine");
    reviewDraftPersistence(OTHER).set(LINE, "Theirs");
    forgetReviewDrafts("workspace-1");
    expect(restart().getSnapshot(LINE).body).toBe("");
    expect(restart(OTHER).getSnapshot(LINE).body).toBe("Theirs");
  });
});
