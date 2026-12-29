// @vitest-environment jsdom

// A page whose process is gone never runs beforeunload or pagehide. What the
// next page starts from is only what was already written while it lived.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatThread, ComposerDraft } from "../store";

const draft = (text: string): ComposerDraft => ({ text, attachments: [], json: null }) as ComposerDraft;
const chat = (id: string, folder: string) =>
  ({ id, folder, title: id, agentId: "claude", createdAt: 1, updatedAt: 1, messages: [] }) as unknown as ChatThread;

/** The app's own store and composer notes, as a freshly loaded page has them. */
async function loadPage() {
  vi.resetModules();
  const { useWorkspaceStore } = await import("../workspace-store");
  const { setLiveChatDraft } = await import("../../features/agent/composer-live-drafts");
  const { createComposerDrafts, createComposerDraftKey } = await import("../create-composer-drafts");
  return { store: useWorkspaceStore, type: setLiveChatDraft, create: createComposerDrafts, createKey: createComposerDraftKey };
}

let unloaded: ReturnType<typeof vi.fn<() => void>>;
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  unloaded = vi.fn<() => void>();
  for (const name of ["beforeunload", "pagehide"]) window.addEventListener(name, unloaded);
});
afterEach(() => {
  expect(unloaded).not.toHaveBeenCalled();
  for (const name of ["beforeunload", "pagehide"]) window.removeEventListener(name, unloaded);
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("the page that comes back after a crash", () => {
  it.each([
    ["Local", "/Users/dev/app", "chat-local"],
    ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", "chat-cloud"],
  ])("has the words typed into a %s chat without a pause, except the last half second", async (_name, folder, id) => {
    const before = await loadPage();
    before.store.setState({ chats: [chat(id, folder)] });
    for (const words of ["Now", "Now cover people", "Now cover people who sign in"]) {
      before.type(id, draft(words));
      await vi.advanceTimersByTimeAsync(300);
    }
    before.type(id, draft("Now cover people who sign in with an email link"));
    // Gone here, without a goodbye.
    vi.clearAllTimers();
    const after = await loadPage();
    expect(after.store.getState().chatComposerDrafts[id]?.text).toBe("Now cover people");
  });

  it("has the words typed without a pause for a workspace that doesn't exist yet", async () => {
    const before = await loadPage();
    const key = before.createKey({ owner: "local", project: "/project", placement: "local" });
    for (const words of ["Start", "Start a new", "Start a new page"]) {
      before.create.set(key, draft(words));
      await vi.advanceTimersByTimeAsync(300);
    }
    vi.clearAllTimers();
    const after = await loadPage();
    expect(after.create.get(key)?.draft.text).toBe("Start a new");
  });

  it("opens the same chat of the same workspace", async () => {
    const chats = [chat("chat-a", "/one"), chat("chat-b", "/one"), chat("chat-c", "/two")];
    const before = await loadPage();
    before.store.setState({ chats, activeChatId: "chat-b", activePage: "workspace", lastWorkspaceFolder: "/one", activeChatByFolder: { "/one": "chat-b" } } as never);
    await vi.advanceTimersByTimeAsync(300);
    vi.clearAllTimers();
    const after = await loadPage();
    expect(after.store.getState()).toMatchObject({ activeChatId: "chat-b", activePage: "workspace", lastWorkspaceFolder: "/one" });
  });
});
