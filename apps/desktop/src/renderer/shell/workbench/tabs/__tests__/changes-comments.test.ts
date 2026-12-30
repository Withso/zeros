// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewDraftStore } from "@/renderer/features/code-review/review-draft-store";
import type { CodeReviewThreadItem } from "@/renderer/features/code-review/review-thread-model";
import { setHideComments, setHideWhitespace, useHideWhitespace } from "../changes-view-preferences";
import { useChangesComments } from "../use-changes-comments";

const threads = ["a", "b", "c"].map((id): CodeReviewThreadItem => ({
  id, source: id === "a" ? "github" : "workspace", version: 1, resolved: false,
  anchor: { path: "a.ts", side: "new", startLine: 2, endLine: 2, revision: "r" },
  comments: [{ id, body: "Text", createdAt: 1, author: { id, name: id, kind: "human" } }],
}));

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  setHideComments(false);
  setHideWhitespace(false);
  vi.unstubAllGlobals();
});

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  cleanups.push(() => act(() => root.unmount()));
  let current!: ReturnType<typeof useChangesComments> & { whitespace: boolean };
  function Probe({ drafts, available, active }: { drafts: ReviewDraftStore; available: boolean; active: boolean }) {
    current = { ...useChangesComments({ threads, drafts, commentsAvailable: available }, active), whitespace: useHideWhitespace() };
    return null;
  }
  return {
    render(drafts: ReviewDraftStore, available = true, active = true) {
      act(() => root.render(createElement(Probe, { drafts, available, active })));
    },
    read: () => current,
  };
}

it("shares one setting across review owners, independent of whitespace and each owner's drafts", () => {
  const app = mount();
  const local = new ReviewDraftStore();
  const cloud = new ReviewDraftStore();
  local.setBody("reply:github:a", "Draft");
  local.setBody("edit:workspace:b:b", "Edit");
  app.render(local);
  expect(app.read().threads).toBe(threads);
  act(() => { setHideWhitespace(true); setHideComments(true); });
  expect(app.read().threads).toEqual(threads.slice(0, 2));
  expect(localStorage.getItem("zeros:changes-hide-comments:v1")).toBe("1");
  app.render(cloud);
  expect(app.read().threads).toEqual([]);
  app.render(cloud, false);
  expect(app.read().hideComments).toBe(false);
  app.render(local);
  act(() => local.discard("reply:github:a"));
  expect(app.read().threads).toEqual([threads[1]]);
  act(() => setHideComments(false));
  expect(app.read().threads).toBe(threads);
  expect(app.read().whitespace).toBe(true);
  expect(localStorage.getItem("zeros:changes-hide-comments:v1")).toBeNull();
});

it.each(["new:file", "reply:github:a"])("keeps failed %s visible and reveals all only on successful post", async (key) => {
  const app = mount();
  const drafts = new ReviewDraftStore();
  drafts.setBody(key, "Post");
  app.render(drafts);
  act(() => setHideComments(true));
  await act(async () => { await drafts.submit(key, async () => { throw new Error("Offline"); }); });
  expect(app.read().hideComments).toBe(true);
  expect(drafts.hasDraft(key)).toBe(true);
  await act(async () => { await drafts.submit(key, async () => {}); });
  expect(app.read().threads).toBe(threads);
  expect(app.read().hideComments).toBe(false);
});

it("keeps an open reply and ignores late posts from a hidden viewer", async () => {
  const app = mount();
  const drafts = new ReviewDraftStore();
  drafts.requestFocus("reply:github:a");
  drafts.takeFocus("reply:github:a");
  app.render(drafts);
  act(() => setHideComments(true));
  expect(app.read().threads).toEqual([threads[0]]);
  drafts.setBody("reply:github:a", "Reply");
  const pending = drafts.submit("reply:github:a", async () => {});
  app.render(drafts, true, false);
  await pending;
  app.render(drafts);
  expect(app.read().threads).toEqual([]);
});
