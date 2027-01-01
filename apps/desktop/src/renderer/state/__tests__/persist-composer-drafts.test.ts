// Draft persistence must degrade, not give up.
//
// The bug (found 2026-07-30 while adding chat-transcript attachments): a
// single staged attachment past the localStorage quota made the whole
// `setItem` throw, and the catch swallowed it. Since the snapshot is
// re-serialized fresh on every write, EVERY subsequent write failed too — so
// one big attachment silently stopped EVERY chat's draft from persisting for
// as long as it stayed staged, and the only symptom was the user's typed
// prompt vanishing on reload. The old comment claimed "the text portion still
// gets written on the next field change", which was never true.
//
// Transcripts made a multi-hundred-KB text attachment a routine thing rather
// than an accident, so the failure had to stop being silent-and-total.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadPersistedDrafts, schedulePersistDrafts, persistDraftsNow, recoverPendingAutoSend } from "../persist-composer-drafts";
import { setLiveChatDraft } from "../../features/agent/composer-live-drafts";
import { setLiveQueuedEdit } from "../../features/agent/live-queued-edits";
import { registerLiveEditDraft, pruneLiveEditDrafts } from "../../features/agent/edit-live-drafts";
import { editSeedSource } from "../../features/agent/edit-seed";
import type { WorkspaceState } from "../store";

const KEY = "zeros:composer-drafts:v1";

/** A localStorage stand-in whose setItem can be made to throw like a real
 *  quota failure, and which records every attempt so we can assert the retry. */
/** The module schedules through `window.setTimeout`; vitest runs in node. */
function installWindow() {
  vi.stubGlobal("window", {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

function installStorage(opts: { maxBytes?: number } = {}) {
  const store = new Map<string, string>();
  const attempts: string[] = [];
  const mock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      attempts.push(v);
      if (opts.maxBytes !== undefined && v.length > opts.maxBytes) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      store.set(k, v);
    },
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  };
  vi.stubGlobal("localStorage", mock);
  return { store, attempts };
}

function stateWith(text: string, attachmentBody: string): WorkspaceState {
  return {
    chatComposerDrafts: {
      "chat-1": {
        text,
        attachments: [
          {
            id: "att-1",
            name: "big.concise.txt",
            mimeType: "text/plain",
            size: attachmentBody.length,
            kind: "text",
            data: "",
            text: attachmentBody,
            validation: { ok: true },
          },
        ],
        json: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text },
                {
                  type: "attachment",
                  attrs: { attachmentId: "att-1", name: "big.concise.txt" },
                },
              ],
            },
          ],
        },
      },
    },
    editComposerDrafts: {},
  } as unknown as WorkspaceState;
}

/** schedulePersistDrafts debounces; flush it. */
async function flush() {
  await vi.advanceTimersByTimeAsync(600);
}

describe("persist-composer-drafts", () => {
  afterEach(() => pruneLiveEditDrafts(new Set()));
  beforeEach(() => {
    vi.useFakeTimers();
    vi.unstubAllGlobals();
    installWindow();
    setLiveChatDraft("chat-1", null);
    setLiveChatDraft("chat-2", null);
  });

  it("reports whether the complete destination draft is durable before a Create handoff can consume its source", () => {
    const state = stateWith("Keep the source draft if this cannot be saved", "x".repeat(4000));
    installStorage({ maxBytes: 1500 });
    expect(persistDraftsNow(state)).toBe(false);
    expect(loadPersistedDrafts().chats["chat-1"].attachments).toEqual([]);
    installStorage();
    expect(persistDraftsNow(state)).toBe(true);
    expect(loadPersistedDrafts().chats["chat-1"].attachments).toHaveLength(1);
  });

  it.each([
    { workspaceId: "personal", placement: "local" as const, organizationId: null },
    { workspaceId: "organization-local", placement: "local" as const, organizationId: "organization" },
    { workspaceId: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", placement: "cloud" as const, organizationId: "11111111-1111-4111-8111-111111111111" },
  ].flatMap(owner => ["legacy", "grouped"].map(shape => ({ owner, shape }))))("persists and recovers a live $shape reference-only draft for $owner.workspaceId", ({ owner, shape }) => {
    installStorage();
    const target = { ...owner, directoryId: "design", frame: "home.html", intent: "code" as const };
    const draft = { text: "", attachments: [], designFrame: shape === "legacy" ? target : [target, { ...target, frame: "pricing.html" }] };
    const state = { ...stateWith("", ""), chatComposerDrafts: {}, pendingAutoSend: { "chat-1": Date.now() }, parkedTurns: { "chat-1": [{ id: "a", ...draft }] } };
    setLiveChatDraft("chat-1", draft);
    persistDraftsNow(state);
    const saved = loadPersistedDrafts();
    expect(saved.chats["chat-1"]).toEqual(draft);
    expect(saved.parked["chat-1"]).toEqual([{ id: "a", ...draft }]);
    expect(recoverPendingAutoSend(saved, Date.now())).toEqual(state.pendingAutoSend);
  });

  it("keeps the draft behind a taken-back message across a quota retry and clearing the editor", () => {
    installStorage({ maxBytes: 1500 });
    const state = stateWith("Keep this", "x".repeat(4000));
    const beforeTakeBack = state.chatComposerDrafts["chat-1"];
    setLiveChatDraft("chat-1", { text: "Editing", attachments: [], beforeTakeBack });
    persistDraftsNow(state);
    expect(loadPersistedDrafts().chats["chat-1"]).toMatchObject({
      text: "Editing", beforeTakeBack: { text: "Keep this", attachments: [] },
    });
    setLiveChatDraft("chat-1", { text: "", attachments: [], beforeTakeBack });
    persistDraftsNow(state);
    expect(loadPersistedDrafts().chats["chat-1"]).toMatchObject({ text: "Keep this", attachments: [] });
  });

  it("persists explicit removal without recovering it as a reference payload", () => {
    installStorage();
    const state = { ...stateWith("", ""), chatComposerDrafts: {}, pendingAutoSend: { "chat-1": Date.now() } };
    setLiveChatDraft("chat-1", { text: "", attachments: [], designFrame: null });
    persistDraftsNow(state);
    const saved = loadPersistedDrafts();
    expect(saved.chats["chat-1"]?.designFrame).toBeNull();
    expect(recoverPendingAutoSend(saved, Date.now())).toEqual({});
  });

  it("retains Design references and their send arm when attachment quota fallback removes editor attachments", () => {
    installStorage({ maxBytes: 1500 });
    const target = { workspaceId: "local", directoryId: "design", frame: "home.html", intent: "code" as const };
    const composer = stateWith("", "x".repeat(4000));
    const state = { ...composer, chatComposerDrafts: {}, parkedTurns: { "chat-1": [{ id: "a", ...composer.chatComposerDrafts["chat-1"], designFrame: target }] },
      pendingAutoSend: { "chat-1": Date.now() } };
    persistDraftsNow(state);
    const saved = loadPersistedDrafts();
    expect(saved.parked["chat-1"][0].attachments).toEqual([]);
    expect(saved.parked["chat-1"][0].designFrame).toEqual(target);
    expect(recoverPendingAutoSend(saved, Date.now())).toEqual(state.pendingAutoSend);
  });

  it.each([{ designFrame: [] }, { designFrame: [{}] }, { designFrame: { frame: "home.html" } }])("does not recover an invalid empty reference $designFrame", ({ designFrame }) => {
    expect(recoverPendingAutoSend({ chats: {}, parked: { chat: [{ id: "a", text: "", attachments: [], designFrame: designFrame as never }] }, edits: {}, autoSend: { chat: Date.now() } }, Date.now())).toEqual({});
  });

  it("flushes the newest mounted draft without a workspace store update", async () => {
    installStorage();
    const state = stateWith("previously parked", "");
    schedulePersistDrafts(state);
    setLiveChatDraft("chat-1", { text: "typed while active", attachments: [], json: null });
    await flush();
    expect(loadPersistedDrafts().chats["chat-1"].text).toBe("typed while active");
  });

  it("flushes an open sent-message edit and its attachment without React unmount", () => {
    installStorage();
    const state = stateWith("chat draft", "");
    const draft = { text: "live edited text", newAttachments: state.chatComposerDrafts["chat-1"].attachments, keptOriginals: [], json: state.chatComposerDrafts["chat-1"].json };
    registerLiveEditDraft("chat-1:message-1", "chat-1", draft);
    persistDraftsNow(state);
    expect(loadPersistedDrafts().edits["chat-1:message-1"]).toEqual(draft);
    expect(loadPersistedDrafts().chats["chat-1"].text).toBe("chat draft");
  });

  it("does not restore an older stash after the live edit returned to its original", () => {
    installStorage();
    const state = stateWith("chat draft", "");
    state.editComposerDrafts["chat-1:message-1"] = { text: "old edit", newAttachments: [], keptOriginals: [] };
    registerLiveEditDraft("chat-1:message-1", "chat-1", null);
    persistDraftsNow(state);
    expect(loadPersistedDrafts().edits).toEqual({});
  });

  it("isolates message owners and ignores a deleted chat's mounted edit", () => {
    installStorage();
    const state = { ...stateWith("chat draft", ""), chats: [{ id: "chat-1" }] } as WorkspaceState;
    const draft = { text: "edit", newAttachments: [], keptOriginals: [] };
    registerLiveEditDraft("chat-1:message-1", "chat-1", draft);
    registerLiveEditDraft("chat-1:message-2", "chat-1", { ...draft, text: "other message" });
    registerLiveEditDraft("chat-2:message-1", "chat-2", draft);
    persistDraftsNow(state);
    expect(Object.keys(loadPersistedDrafts().edits)).toEqual(["chat-1:message-1", "chat-1:message-2"]);
    expect(loadPersistedDrafts().edits["chat-1:message-2"].text).toBe("other message");
  });

  it("keeps live drafts isolated and persists an actively cleared composer", () => {
    installStorage();
    const state = stateWith("old text", "");
    setLiveChatDraft("chat-1", { text: "", attachments: [], json: null });
    setLiveChatDraft("chat-2", { text: "other chat", attachments: [], json: null });
    persistDraftsNow(state);
    expect(loadPersistedDrafts().chats).toEqual({
      "chat-2": { text: "other chat", attachments: [], json: null },
    });
  });

  it("does not resurrect live drafts whose chat was deleted", () => {
    installStorage();
    const state = { ...stateWith("old text", ""), chats: [] };
    setLiveChatDraft("chat-2", { text: "deleted chat", attachments: [], json: null });
    persistDraftsNow(state);
    expect(loadPersistedDrafts().chats).not.toHaveProperty("chat-2");
  });

  it("writes the draft whole when it fits", async () => {
    const { store } = installStorage();
    schedulePersistDrafts(stateWith("my prompt", "small body"));
    await flush();

    const written = JSON.parse(store.get(KEY)!);
    expect(written.chats["chat-1"].text).toBe("my prompt");
    expect(written.chats["chat-1"].attachments).toHaveLength(1);
    expect(written.chats["chat-1"].attachments[0].text).toBe("small body");
    expect(written.chats["chat-1"].json).not.toBeNull();
  });

  it("persists file references without serializing their source blob", async () => {
    const { store, attempts } = installStorage({ maxBytes: 2_000 });
    const state = stateWith("inspect the file", "");
    const attachment = state.chatComposerDrafts["chat-1"].attachments[0];
    Object.assign(attachment, {
      kind: "file", name: "events.jsonl", delivery: "reference", size: 500_000_000,
      sourceFile: new Blob(["body stays out of localStorage"]),
      diskPath: ".context/local/attachments/att-1/events.jsonl",
    });
    schedulePersistDrafts(state);
    await flush();
    expect(attempts).toHaveLength(1);
    const raw = store.get(KEY)!;
    expect(raw).not.toContain("sourceFile");
    expect(raw).not.toContain("body stays out of localStorage");
    expect(loadPersistedDrafts().chats["chat-1"].attachments[0]).toMatchObject({ id: "att-1", delivery: "reference", size: 500_000_000 });
  });

  it("keeps the typed prompt when the attachment blows the quota", async () => {
    // The regression. Before the fix this wrote NOTHING and the user lost
    // their prompt on reload.
    const { store, attempts } = installStorage({ maxBytes: 2_000 });
    schedulePersistDrafts(stateWith("the prompt I care about", "x".repeat(50_000)));
    await flush();

    expect(attempts).toHaveLength(2); // full attempt, then the degraded retry
    const written = JSON.parse(store.get(KEY)!);
    expect(written.chats["chat-1"].text).toBe("the prompt I care about");
  });

  it("drops the attachment BODY and the doc that references it, together", async () => {
    // Dropping the bytes while keeping the editor JSON would restore a chip
    // with nothing behind it — a file the user believes they are sending and
    // the agent never receives. Lossy is fine; lying is not.
    const { store } = installStorage({ maxBytes: 2_000 });
    schedulePersistDrafts(stateWith("prompt", "y".repeat(50_000)));
    await flush();

    const draft = JSON.parse(store.get(KEY)!).chats["chat-1"];
    expect(draft.attachments).toEqual([]);
    expect(draft.json).toBeNull();
  });

  it("survives storage being unavailable entirely", async () => {
    // Private mode: even the degraded write throws. Must not escape.
    installWindow();
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {},
    });
    expect(() =>
      schedulePersistDrafts(stateWith("prompt", "z".repeat(50_000))),
    ).not.toThrow();
    await expect(flush()).resolves.toBeUndefined();
  });

  it("leaves an unrelated attachment-free draft completely untouched", async () => {
    // The degraded write OVERWRITES a previously-good snapshot, so anything it
    // strips unnecessarily is data the old catch-and-swallow would have kept.
    // A chat holding only typed text and @-mention pills didn't cause the
    // overflow and must not lose its editor document for it.
    const { store } = installStorage({ maxBytes: 3_000 });
    const state = stateWith("prompt", "q".repeat(50_000));
    (state as unknown as { chatComposerDrafts: Record<string, unknown> }).chatComposerDrafts[
      "chat-2"
    ] = {
      text: "no attachments here",
      attachments: [],
      json: { type: "doc", content: [{ type: "paragraph" }] },
    };
    schedulePersistDrafts(state);
    await flush();

    const written = JSON.parse(store.get(KEY)!);
    expect(written.chats["chat-1"].json).toBeNull(); // the culprit
    expect(written.chats["chat-2"].json).not.toBeNull(); // the bystander
    expect(written.chats["chat-2"].text).toBe("no attachments here");
  });

  it("drops keptOriginals too — they hold the biggest payloads", async () => {
    // keptOriginals are the ORIGINAL attachments of a message being edited,
    // and each thumbnailUri is a full base64 data: URL up to MAX_IMAGE_BYTES.
    // Keeping them meant the "degraded" retry could still be megabytes and
    // throw again, leaving nothing written at all — the exact outcome the
    // degrade exists to prevent.
    const { store, attempts } = installStorage({ maxBytes: 4_000 });
    const state = stateWith("prompt", "small");
    (state as unknown as { editComposerDrafts: Record<string, unknown> }).editComposerDrafts[
      "chat-1:msg-1"
    ] = {
      text: "my careful rewrite",
      newAttachments: [],
      keptOriginals: [
        {
          name: "shot.png",
          mimeType: "image/png",
          kind: "image",
          thumbnailUri: `data:image/png;base64,${"A".repeat(60_000)}`,
        },
      ],
      json: { type: "doc" },
    };
    schedulePersistDrafts(state);
    await flush();

    expect(attempts).toHaveLength(2);
    // The retry actually fit, which is the whole point.
    expect(store.has(KEY)).toBe(true);
    const written = JSON.parse(store.get(KEY)!);
    expect(written.edits["chat-1:msg-1"].keptOriginals).toEqual([]);
    expect(written.edits["chat-1:msg-1"].text).toBe("my careful rewrite");
  });

  it("round-trips a degraded draft on read", async () => {
    const { store } = installStorage({ maxBytes: 2_000 });
    schedulePersistDrafts(stateWith("prompt", "w".repeat(50_000)));
    await flush();
    expect(store.has(KEY)).toBe(true);

    const loaded = loadPersistedDrafts();
    expect(loaded.chats["chat-1"].text).toBe("prompt");
    expect(loaded.chats["chat-1"].attachments).toEqual([]);
  });

  // Closing the loop between the two halves. Degrading is only non-destructive
  // if the READER honours what the write kept — and the edit path did not: it
  // consulted `json` alone and, finding it nulled, re-seeded the composer from
  // the ORIGINAL message. The user's rewrite was not merely stripped of its
  // chips, it was replaced by the words they were editing away from.
  it("leaves a degraded EDIT stash restorable from its text", async () => {
    installStorage({ maxBytes: 2_000 });
    schedulePersistDrafts({
      chatComposerDrafts: {},
      editComposerDrafts: {
        "chat-1:msg-1": {
          text: "my careful rewrite",
          newAttachments: [],
          keptOriginals: [
            {
              name: "shot.png",
              mimeType: "image/png",
              kind: "image",
              thumbnailUri: `data:image/png;base64,${"A".repeat(60_000)}`,
            },
          ],
          json: { type: "doc" },
        },
      },
    } as unknown as WorkspaceState);
    await flush();

    const stash = loadPersistedDrafts().edits["chat-1:msg-1"];
    // The write dropped the document along with the bytes, as it must — the
    // attachment nodes in it would restore chips nothing can resolve.
    expect(stash.json).toBeNull();
    expect(stash.text).toBe("my careful rewrite");
    // …so the reader has to fall to the text, not through to the original.
    expect(editSeedSource(stash)).toBe("stash-text");
  });

  it("still prefers the document when the write was not degraded", async () => {
    installStorage();
    schedulePersistDrafts({
      chatComposerDrafts: {},
      editComposerDrafts: {
        "chat-1:msg-1": {
          text: "my careful rewrite",
          newAttachments: [],
          keptOriginals: [],
          json: { type: "doc", content: [] },
        },
      },
    } as unknown as WorkspaceState);
    await flush();

    expect(editSeedSource(loadPersistedDrafts().edits["chat-1:msg-1"])).toBe(
      "stash-json",
    );
  });

  it("never writes or restores a remote host's chat, edit or auto-send draft", () => {
    const { store } = installStorage();
    const scoped = "remote:host-1:ws-1:chat-9";
    const parked = (text: string) => ({ id: "a", ...draft(text) });
    const draft = (text: string) => ({ text, attachments: [] });
    const edit = { text: "edit", newAttachments: [], keptOriginals: [] };
    const queuedEdit = (text: string) => ({ messageId: "queued", said: "said", from: null, draft: draft(text) });
    const state = {
      chats: [
        { id: "chat-1", folder: "/Users/me/app" },
        { id: "chat-2", folder: "remote://host-1/ws-1" },
        { id: scoped, folder: "remote://host-1/ws-1" },
      ],
      chatComposerDrafts: { "chat-1": draft("local"), "chat-2": draft("remote folder"), [scoped]: draft("remote id") },
      editComposerDrafts: { "chat-1:m1": edit, "chat-2:m1": edit, [`${scoped}:m1`]: edit },
      pendingAutoSend: { "chat-1": 1, "chat-2": 2, [scoped]: 3 },
      parkedTurns: { "chat-1": [parked("parked")], "chat-2": [parked("remote parked")], [scoped]: [parked("remote id parked")] },
      queuedEdits: { "chat-1": queuedEdit("local"), "chat-2": queuedEdit("remote folder"), [scoped]: queuedEdit("remote id") },
    } as unknown as WorkspaceState;
    expect(persistDraftsNow(state)).toBe(true);
    const written = store.get(KEY) ?? "";
    expect(written).not.toMatch(/remote|chat-2/);
    expect(JSON.parse(written)).toEqual({
      chats: { "chat-1": draft("local") },
      edits: { "chat-1:m1": edit },
      autoSend: { "chat-1": 1 },
      parked: { "chat-1": [parked("parked")] },
      queuedEdits: { "chat-1": queuedEdit("local") },
    });

    store.set(KEY, JSON.stringify({
      chats: { "chat-1": draft("local"), [scoped]: draft("remote id"), "remote:bad": draft("malformed") },
      edits: { "chat-1:m1": edit, [`${scoped}:m1`]: edit },
      autoSend: { "chat-1": 1, [scoped]: 3 },
      parked: { "chat-1": [parked("parked")], [scoped]: [parked("remote id parked")] },
      queuedEdits: { "chat-1": queuedEdit("local"), [scoped]: queuedEdit("remote id") },
    }));
    expect(loadPersistedDrafts()).toEqual({
      chats: { "chat-1": draft("local") },
      edits: { "chat-1:m1": edit },
      autoSend: { "chat-1": 1 },
      parked: { "chat-1": [parked("parked")] },
      queuedEdits: { "chat-1": queuedEdit("local") },
    });
  });

  it("falls to the original message only when there is nothing to restore", () => {
    expect(editSeedSource(null)).toBe("original");
    expect(editSeedSource({ text: "", json: null })).toBe("original");
  });
});

describe("the queued message being changed in a chat", () => {
  const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  const edit = (text: string, attachments: unknown[] = []) => ({ messageId: "queued-1", said: "Use blue", from: doc("Use blue"), draft: { text, attachments, json: doc(text) } });
  const state = (queuedEdits: Record<string, unknown>, chatComposerDrafts: Record<string, unknown> = {}) =>
    ({ chatComposerDrafts, editComposerDrafts: {}, pendingAutoSend: {}, parkedTurns: {}, queuedEdits }) as unknown as WorkspaceState;
  const CLOUD_CHAT = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat";
  afterEach(() => setLiveQueuedEdit("chat-1", null));

  it("comes back with what was typed last, beside the chat's own draft", () => {
    installStorage();
    setLiveQueuedEdit("chat-1", { text: "Use light blue", attachments: [], json: doc("Use light blue") });
    persistDraftsNow(state({ "chat-1": edit("Use light") }, { "chat-1": { text: "Mine", attachments: [], json: null } }));
    expect(loadPersistedDrafts()).toMatchObject({ queuedEdits: { "chat-1": edit("Use light blue") }, chats: { "chat-1": { text: "Mine" } } });
  });

  it("is gone once it ended, even when the composer typed after that", () => {
    installStorage();
    setLiveQueuedEdit("chat-1", { text: "Late", attachments: [], json: null });
    persistDraftsNow(state({}));
    expect(loadPersistedDrafts().queuedEdits).toEqual({});
  });

  it("leaves the parts an older app reads as they were, and reads what such an app wrote", () => {
    const { store } = installStorage();
    persistDraftsNow(state({ "chat-1": edit("Use light blue") }, { "chat-1": { text: "Mine", attachments: [], json: null } }));
    const { queuedEdits: _new, ...older } = JSON.parse(store.get(KEY)!);
    expect(older).toEqual({ chats: { "chat-1": { text: "Mine", attachments: [], json: null } }, edits: {}, autoSend: {}, parked: {} });
    store.set(KEY, JSON.stringify(older));
    expect(loadPersistedDrafts()).toMatchObject({ queuedEdits: {}, chats: { "chat-1": { text: "Mine" } } });
  });

  it("ignores a record it can't read", () => {
    const { store } = installStorage();
    store.set(KEY, JSON.stringify({ parked: {}, queuedEdits: { a: null, b: { messageId: 1 }, c: { messageId: "m", said: "s", draft: { text: 1 } }, d: { messageId: "m", said: "s", from: 7, draft: { text: "ok", attachments: [] } } } }));
    expect(loadPersistedDrafts().queuedEdits).toEqual({ d: { messageId: "m", said: "s", from: null, draft: { text: "ok", attachments: [] } } });
  });

  it("goes above the draft of a cloud chat, whose waiting messages don't survive a restart", () => {
    installStorage();
    persistDraftsNow(state({ [CLOUD_CHAT]: edit("Use light blue") }, { [CLOUD_CHAT]: { text: "Mine", attachments: [], json: null } }));
    const loaded = loadPersistedDrafts();
    expect(loaded.queuedEdits).toEqual({});
    expect(loaded.chats[CLOUD_CHAT]).toMatchObject({ text: "Use light blue\n\nMine", json: { content: [...doc("Use light blue").content, { type: "paragraph" }, ...doc("Mine").content] } });
  });

  it("gives its words to the composer when its files don't fit, so saving can't take them off the message", () => {
    installStorage({ maxBytes: 2_000 });
    persistDraftsNow(state({ "chat-1": edit("Use light blue", [{ id: "a", name: "big.txt", kind: "text", text: "x".repeat(4_000) }]), "chat-2": edit("Only words") }));
    const loaded = loadPersistedDrafts();
    expect(Object.keys(loaded.queuedEdits)).toEqual(["chat-2"]);
    expect(loaded.chats["chat-1"]).toMatchObject({ text: "Use light blue", attachments: [] });
  });
});
