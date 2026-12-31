// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const h = vi.hoisted(() => ({ bridge: null as unknown, listeners: new Set<() => void>(), said: [] as string[], released: [] as string[], asks: { prompt: null as object | null, plan: null as string | null, answered: [] as unknown[] } }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../remote-approvals", () => ({ RemoteApprovals: () => null, useAskedPlan: () => h.asks.plan, useRemoteAsk: () => ({ prompt: h.asks.prompt, answer: async (_prompt: unknown, answer: unknown) => { h.asks.answered.push(answer); return true; } }) }));
vi.mock("../handout-approval", () => ({ useHandoutAsks: () => false }));
vi.mock("../../../shared/ui/primitives/elements", async original => {
  const say = (text: string) => { h.said.push(text); };
  return { ...await original<object>(), toast: Object.assign(say, { info: say, error: say, success: say, warning: say }) };
});
import type { AttachmentPiece, MessageFile } from "../../../../../shared/remote-attachment-contract";
import { mainFiles } from "../../../harnesses/main-files";
import { RemoteAttachments, type FileMoved } from "../../../platform/bridge/remote-attachments";
import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { withFiles } from "../../../platform/bridge/remote-message-files";
import { RemoteChatDrafts, type RemoteDraft } from "../../../platform/bridge/remote-chat-drafts";
import type { RemotePromptAction, RemoteQueueView } from "../../../platform/bridge/remote-chat-queues";
import { blobBase64 } from "../../../shared/lib/blob-base64";
import { newRemoteChat } from "../../../state/remote-new-chats";
import { useWorkspaceStore } from "../../../state/store";
import { resetFileAttachmentTransfersForTests } from "../../agent/file-attachment-transfer";
import { retainedAttachmentSourceIds } from "../../agent/attachment-source-retention";
import { useSessionsStore } from "../../agent/sessions-store";
import { SentContent } from "../../agent/composer-editor/sent-content";
import { clearPendingFileDeliveriesForTesting, deliverFilesToChat } from "../../agent/composer-file-attachment-delivery";
import { clearPendingTextAttachmentsForTesting, deliverTextAttachmentToChat } from "../../agent/composer-text-attachment-delivery";
import { setSendKey } from "../../settings/send-key";
import { RemoteChatDock } from "../remote-chat-dock";
import { sendFromBox } from "../box-sends";
import { useRemoteBox, type RemoteBox } from "../remote-box-deliveries";
import { forgetSources, recallSources } from "../remote-file-sources";
import { createDrafts } from "../remote-create-drafts";
import { storeBytes } from "./stored-bytes";

const HOST = "33333333-3333-4333-8333-333333333333", WORKSPACE = "44444444-4444-4444-8444-444444444444", CHAT = "55555555-5555-4555-8555-555555555555";
const target = { hostId: HOST, workspaceId: WORKSPACE }, folder = remoteWorkspaceKey(target), chatId = remoteScopedId(target, CHAT);
const EMPTY: RemoteQueueView = { messages: [], failed: [], paused: null, pausedHere: false, turnId: null };
const kept = (n: number, name = "plan.png", mimeType = "image/png"): MessageFile => ({ attachmentId: `66666666-6666-4666-8666-${String(n).padStart(12, "0")}`, name, mimeType, size: 3 });

/** What stays when the app is quit: this device's own storage, and the files that are on that computer. */
const world = () => ({ disk: {} as Record<string, RemoteDraft>, there: new Map<string, string>(), connected: true, takesFiles: true, saidBefore: undefined as boolean | undefined, view: EMPTY, acted: [] as RemotePromptAction[], did: [] as string[], asked: [] as string[], slow: null as Promise<void> | null, full: false, /** Main can't open what it keeps yet. */ locked: null as Promise<void> | null,
  /** Its computer has not answered yet. */ answers: null as Promise<void> | null, /** Why this Mac takes no file. */ mine: null as string | null, main: undefined as ReturnType<typeof mainFiles> | undefined, taking: null as Promise<void> | null, tell: (_moved: FileMoved): void => {}, back: () => {} });
type World = ReturnType<typeof world>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // jsdom reads a file only this way.
  Object.assign(Blob.prototype, { arrayBuffer(this: Blob) { return blobBase64(this).then(base64 => Uint8Array.from(Buffer.from(base64, "base64")).buffer); } });
  resetFileAttachmentTransfersForTests();
  clearPendingTextAttachmentsForTesting();
  clearPendingFileDeliveriesForTesting();
  useWorkspaceStore.setState({ pendingComposerAppend: null });
  h.said.length = 0;
  h.asks = { prompt: null, plan: null, answered: [] };
});
afterEach(() => { vi.useRealTimers(); });

/** The app from its start on. */
async function open(w: World, chat: object = { id: chatId, folder, agentId: "claude", title: "Menu" }) {
  const drafts = new RemoteChatDrafts(async (chatKey, action) => {
    if (action.do === "draft") { await w.locked; return w.disk[chatKey] ?? { text: null }; }
    w.disk[chatKey] = { text: action.text, ...(action.files && { files: action.files }) };
    return null;
  }, (_chatKey, files) => recallSources(attachments, target, files));
  // The window starts anew. What main keeps stays.
  const main = w.main ??= mainFiles({
    connected: () => w.connected, tell: moved => { w.tell(moved); },
    operate: async (_place, operation, params) => {
      await w.slow;
      const { attachmentId, name = "", size = 0, offset = 0, base64 = "" } = params as Partial<AttachmentPiece> & { attachmentId: string }, answer = (result: object) => ({ ok: true, result: { attachmentId, ...result } });
      if (operation === "chats.detach") { w.did.push(`detach ${w.there.get(attachmentId)}`); w.there.delete(attachmentId); return answer({ detached: true }); }
      if (w.full) return { ok: false, reason: "failed", error: { code: "no-space", message: "" } };
      if (w.there.has(attachmentId)) return answer({ state: "attached" });
      if (!base64 && size) return answer({ state: "receiving", received: offset });
      w.there.set(attachmentId, name);
      w.did.push(`attach ${name}`);
      return answer({ state: "attached" });
    },
  });
  main.restart();
  const attachments = new RemoteAttachments({
    connected: () => w.connected, name: () => "studio",
    files: async (place, action) => {
      await w.taking;
      if (w.mine) throw new RemoteRefusedError(w.mine);
      return (await main.files(place, action).then(answer => { if (!answer.ok) throw new RemoteRefusedError(answer.reason!); return answer; })).result;
    },
    has: async (_target, attachmentId) => { w.asked.push(attachmentId); return w.there.has(attachmentId); },
  });
  w.tell = moved => attachments.told(moved);
  w.back = () => { main.back(); attachments.connected(HOST); };
  h.bridge = {
    host: () => ({ name: "studio", grant: { repositories: {} } }), connected: () => w.connected, takesFiles: () => w.saidBefore ?? w.takesFiles, readTakesFiles: async () => { if (w.connected) return w.takesFiles; throw new Error("no answer"); }, attachments, rows: { subscribe: () => () => {}, view: () => [] },
    operate: async (_to: unknown, operation: string, params: { chat?: { title?: string } }) => { w.did.push(`${operation} ${params.chat?.title}`); return { ok: true, result: {} }; },
    queues: {
      drafts, subscribe: (_chat: string, listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); }, view: () => w.view, choice: () => undefined,
      beginChange: async (_chat: string, { text, files = [] }: { text: string; files?: MessageFile[] }) => ({ text, files }), leaveChange: (_chat: string, id: string) => { h.released.push(id); },
      act: async (_chat: string, action: RemotePromptAction) => {
        // As main does: first the files of a changed message, then the change.
        if (action.do === "change" && action.files?.length) await attachments.bring(target, action.files);
        w.acted.push(action);
        await w.answers;
      },
    },
    agentLists: { subscribe: () => () => {}, answered: () => true, refresh: async () => {},
      view: () => list },
  };
  return show(w, drafts, chat);
}
/** The chat on screen, until the person leaves it or quits the app. */
async function show(w: World, drafts: RemoteChatDrafts, chat: object) {
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  let shown = true;
  const leave = async () => { if (shown) act(() => root.unmount()); shown = false; parent.remove(); };
  const quit = async () => { if (shown) await drafts.save(); await leave(); };
  onTestFinished(quit);
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: chat as never })));
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  const box = () => (parent.querySelector("[role=textbox]") as unknown as { editor: Editor }).editor, named = (name: string) => parent.querySelector<HTMLElement>(`[aria-label="${name}"]`);
  const type = async (text: string) => { await act(async () => { box().commands.insertContent({ type: "text", text }); }); };
  const pick = async (...files: File[]) => {
    const input = parent.querySelector("input[type=file]")!;
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  const send = async () => { await act(async () => named("Send message")!.click()); await settle(); };
  const pill = (name: string) => { const [found] = [...parent.querySelectorAll<HTMLElement>("[data-attachment-pill]")].filter(one => one.textContent === name); return found && { busy: found.getAttribute("aria-busy") === "true", wrong: found.className.includes("border-yellow") }; };
  const pills = () => [...parent.querySelectorAll("[data-attachment-pill]")].map(pill => pill.textContent);
  const change = async (next: Partial<World>) => {
    const back = next.connected && !w.connected;
    Object.assign(w, next);
    await act(async () => { if (back) w.back(); for (const listener of [...h.listeners]) listener(); });
    await settle();
  };
  await settle();
  return { parent, drafts, box, type, pick, send, pill, pills, named, settle, change, quit, leave, again: () => show(w, drafts, chat) };
}
const list = { agents: [{ provider: "claude", allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", unavailable: [], models: [{ id: "opus", name: "Claude Opus 5.6" }] }], checkedAt: 1 };
const file = (name: string, type: string, bytes = "abc") => new File([bytes], name, { type });

it("follows the send key of this Mac: Enter adds a line and ⌘Enter sends", async () => {
  setSendKey("mod-enter");
  onTestFinished(() => setSendKey("enter"));
  const w = world(), at = await open(w);
  const press = (init: KeyboardEventInit = {}) => act(async () => { at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })); });
  await at.type("Look");
  await press();
  await at.type("again");
  await at.settle();
  expect([w.acted, at.named("Send message")!.getAttribute("aria-keyshortcuts")]).toEqual([[], "Control+Enter"]);
  await press({ ctrlKey: true });
  await at.settle();
  expect(w.acted).toMatchObject([{ do: "save", text: "Look\nagain" }]);
});

it("keeps a file in the box through one more letter and the app's end, and sends it with the message", async () => {
  const w = world(), before = await open(w);
  await before.pick(file("plan.png", "image/png"));
  await before.settle();
  await before.type("Look at this");
  await before.quit();
  const [[id]] = [...w.there] as [[string, string]];
  expect(w.disk[chatId]).toEqual({ text: expect.stringContaining("Look at this"), files: [{ attachmentId: id, name: "plan.png", mimeType: "image/png", size: 3 }] });

  // Without a connection another letter still loses nothing.
  w.connected = false;
  const away = await open(w);
  expect(away.pills()).toEqual(["plan.png"]);
  await away.type("!");
  // It lies on this Mac too, so nobody has to be asked for it.
  await away.change({ connected: true });
  expect(w.asked).toEqual([]);
  await away.quit();
  expect(w.disk[chatId]?.files).toHaveLength(1);

  w.connected = true;
  const after = await open(w);
  expect(after.pills()).toEqual(["plan.png"]);
  await after.send();
  expect(w.acted).toEqual([{ do: "save", operationId: expect.any(String), text: "Look at this!", files: [{ attachmentId: id, name: "plan.png", mimeType: "image/png", size: 3 }] }]);
  expect([after.pills(), after.drafts.get(chatId), w.did]).toEqual([[], undefined, ["attach plan.png"]]);
});

it("lets a message go while its file is on its way or its computer isn't there, and sends one without a word", async () => {
  const w = { ...world(), connected: false }, at = await open(w);
  await at.pick(file("notes.md", "text/markdown"));
  await at.settle();
  expect([at.pills(), at.pill("notes.md"), h.said]).toEqual([["notes.md"], { busy: false, wrong: false }, []]);
  await at.send();
  expect([w.acted, at.pills(), [...w.there]]).toMatchObject([[{ do: "save", text: "", files: [{ name: "notes.md", mimeType: "text/markdown" }] }], [], []]);
  let arrive = () => {};
  await at.change({ connected: true });
  expect([...w.there.values()]).toEqual(["notes.md"]);

  w.slow = new Promise(resolve => { arrive = resolve; });
  await at.pick(file("film.mov", "video/quicktime"));
  await at.settle();
  // How far it is shows in the box only.
  expect(at.pill("film.mov")).toEqual({ busy: true, wrong: false });
  await at.send();
  expect([w.acted.length, at.pills(), [...w.there.values()]]).toEqual([2, [], ["notes.md"]]);
  arrive();
  await at.settle();
  expect([...w.there.values()]).toEqual(["notes.md", "film.mov"]);
});

it("keeps the message in the box while this Mac takes no file, and says why", async () => {
  const w: World = { ...world(), connected: false, mine: "no-space-here" }, at = await open(w);
  await at.pick(file("plan.png", "image/png"));
  await at.type("Match this");
  await at.send();
  const full = "There is no space left on this Mac. Make some room there, then try again.";
  expect([w.acted, h.said, at.pills(), at.box().getText().trim(), at.pill("plan.png")]).toEqual([[], [full], ["plan.png"], "Match this", { busy: false, wrong: true }]);
  w.mine = "files-full";
  await at.send();
  expect([w.acted, h.said.at(-1)]).toEqual([[], "1 GB of files already waits on this Mac. Send or delete some first."]);
  w.mine = null;
  await at.send();
  expect([w.acted, at.pills()]).toMatchObject([[{ do: "save", text: "Match this", files: [{ name: "plan.png" }] }], []]);
});

it("knows a message that is on its way when the person leaves its chat and comes back, and sends it once", async () => {
  const w = world(), at = await open(w);
  let arrive = () => {};
  // A large file takes a moment before this Mac has it.
  w.taking = new Promise(resolve => { arrive = resolve; });
  await at.pick(file("plan.png", "image/png"));
  await at.type("Look at this");
  await at.send();
  await at.leave();
  const back = await at.again();
  expect([back.pills(), !!back.named("Submitting")]).toEqual([["plan.png"], true]);
  await act(async () => { back.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  arrive();
  await back.settle();
  expect([w.acted, back.pills(), back.box().getText(), back.drafts.get(chatId)]).toMatchObject([[{ text: "Look at this" }], [], "", undefined]);

  // Nobody is there when it goes.
  w.taking = new Promise(resolve => { arrive = resolve; });
  await back.pick(file("notes.md", "text/markdown"));
  await back.send();
  await back.leave();
  arrive();
  await back.settle();
  const later = await back.again();
  expect([w.acted.length, later.pills(), later.drafts.get(chatId)]).toEqual([2, [], undefined]);
});

it("begins a new chat with a file alone, without making up a name for it", async () => {
  const w = world(), at = await open(w, newRemoteChat(folder));
  await at.pick(file("plan.png", "image/png"));
  await at.send();
  expect([w.did, w.acted]).toMatchObject([["attach plan.png", "chats.upsert undefined"], [{ do: "save", text: "", files: [{ name: "plan.png" }] }]]);
});

it("has no files for a computer that takes none, and any for one that isn't connected", async () => {
  const w = world(), at = await open(w);
  const paste = async () => {
    const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { types: ["Files"], items: [], files: [file("a.png", "image/png")], getData: () => "" } });
    await act(async () => { at.parent.querySelector("[role=textbox]")!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect(!!at.named("Add attachment")).toBe(true);
  await at.change({ connected: false });
  // The button stays where it is while a connection comes and goes.
  expect(!!at.named("Add attachment")).toBe(true);
  expect(await paste()).toBe(true);
  await at.settle();
  expect(at.pills()).toEqual(["a.png"]);
  await act(async () => { at.box().commands.clearContent(true); });
  await at.change({ connected: true, takesFiles: false });
  expect(!!at.named("Add attachment")).toBe(false);
  expect(await paste()).toBe(true);
  expect([h.said, at.pills()]).toEqual([["This isn't available in a workspace on another computer yet."], []]);
});

it("pastes a line letter by letter, also where files can go along", async () => {
  const w = world(), at = await open(w), line = "  if (a   <  b) zeros://workspace/one";
  const clipboardData = { types: ["text/plain", "text/html"], items: [], files: [], getData: (type: string) => type === "text/plain" ? line : `<b>if (a</b> <i>&lt; b)</i>` };
  await act(async () => { at.box().view.dom.dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData })); });
  await at.send();
  expect(w.acted).toMatchObject([{ do: "save", text: line }]);
});

it("keeps the message in the box when a file can't go, and says why", async () => {
  const w = world(), at = await open(w), large = file("film.mov", "video/quicktime");
  Object.defineProperty(large, "size", { value: 100_000_001 });
  await at.pick(large);
  await at.type("Watch this");
  await at.send();
  expect([w.acted, w.did, h.said]).toEqual([[], [], ['"film.mov" wasn\'t sent — File exceeds the 100 MB limit for another computer.']]);
  expect(at.pills()).toEqual(["film.mov"]);
  await act(async () => { at.box().commands.clearContent(true); });
  await at.pick(...Array.from({ length: 51 }, (_, n) => file(`${n}.txt`, "text/plain")));
  await at.send();
  expect([w.acted, h.said.at(-1)]).toEqual([[], "A message to another computer can have up to 50 files."]);
});

it("says that its computer has no space left for a file in the box, and doesn't answer a plan with a message that can't go", async () => {
  const w = { ...world(), full: true }, before = await open(w);
  await before.pick(file("plan.png", "image/png"));
  await before.settle();
  expect([h.said, before.pill("plan.png")]).toEqual([["“plan.png” isn’t attached"], { busy: false, wrong: true }]);
  h.asks = { prompt: { requestId: "1" }, plan: "# Stop after a minute", answered: [] };
  await before.leave();
  const at = await before.again();
  await at.type("Match this");
  await at.send();
  expect([w.acted, h.asks.answered, h.said.at(-1), at.pills()]).toEqual([[], [], "There is no space left on studio. Make some room there, then try again.", ["plan.png"]]);
  w.full = false;
  await at.send();
  expect([w.did, w.acted, h.asks.answered.length]).toMatchObject([["attach plan.png"], [{ do: "save", text: "Match this" }], 1]);
});

it("saves no waiting message that was written on while this Mac still took its file", async () => {
  const w = { ...world(), view: { ...EMPTY, messages: [{ operationId: CHAT, text: "One plan", cut: false, sender: null, state: "unsent" as const }] } }, at = await open(w);
  let arrive = () => {};
  w.taking = new Promise(resolve => { arrive = resolve; });
  await act(async () => at.named("Edit")!.click());
  await at.pick(file("plan.png", "image/png"));
  await act(async () => at.named("Save queued message")!.click());
  await at.type(" more");
  arrive();
  await at.settle();
  expect([w.acted, at.pills()]).toEqual([[], ["plan.png"]]);
  await act(async () => at.named("Save queued message")!.click());
  await at.settle();
  expect(w.acted).toMatchObject([{ do: "save", operationId: CHAT, text: expect.stringContaining("more"), files: [{ name: "plan.png" }] }]);
});

describe("a message that waits on its computer and is changed", () => {
  // The box takes the focus back, and jsdom draws nothing.
  beforeEach(() => { for (const kind of [Element, Range, Text]) Object.assign(kind.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() }); });
  const waiting = () => ({ ...world(), view: { ...EMPTY, can: ["change" as const], messages: [[CHAT, "One plan"], [WORKSPACE, "Second"]].map(([operationId, text]) => ({ operationId: operationId!, text: text!, cut: false, sender: null, state: "waiting" as const })) } });
  type At = Awaited<ReturnType<typeof open>>;
  const then = async (at: At, work: () => void) => { await act(async () => work()); await at.settle(); };
  const change = (at: At, n: number) => then(at, () => at.parent.querySelectorAll<HTMLElement>('[aria-label="Edit"]')[n]!.click());
  const leave = (at: At) => then(at, () => at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  const save = (at: At) => then(at, () => at.named("Save queued message")!.click());
  /** The first one, with a file that is still on its way as it is saved. */
  async function saved() {
    const w = waiting(), at = await open(w);
    let arrive = () => {};
    w.slow = new Promise(resolve => { arrive = resolve; });
    await change(at, 0);
    await at.pick(file("large.png", "image/png"));
    await at.settle();
    await save(at);
    return { w, at, arrive: async () => { arrive(); await at.settle(); await at.settle(); } };
  }

  it("keeps what is written while its file is on its way there, and goes with that once it is saved again", async () => {
    const { w, at, arrive } = await saved();
    await at.type(" and these words too");
    await arrive();
    expect([w.acted, at.box().getText(), at.pills(), h.said]).toEqual([[], expect.stringMatching(/One plan +and these words too/), ["large.png"], ["Queued message changed while saving"]]);
    await save(at);
    expect(w.acted).toMatchObject([{ do: "change", operationId: CHAT, text: expect.stringContaining("and these words too"), files: [{ name: "large.png" }] }]);
  });

  it("stays as it was when the person leaves it before its file is there, and so does what is written for the next one", async () => {
    const { w, at, arrive } = await saved();
    await leave(at);
    await change(at, 1);
    await at.type(" with new words");
    // The first one still waits for its file. That is nothing to this one.
    await save(at);
    expect(w.acted).toEqual([{ do: "change", operationId: WORKSPACE, text: "Second with new words" }]);
    await arrive();
    expect([w.acted.length, h.said, at.box().getText()]).toEqual([1, [], ""]);
  });

  it("is saved once, though another one that was left is done meanwhile", async () => {
    const { w, at, arrive } = await saved();
    let answer = () => {};
    w.answers = new Promise(resolve => { answer = resolve; });
    await leave(at);
    await change(at, 1);
    await at.type(" with new words");
    await save(at);
    await arrive();
    await save(at);
    answer();
    await at.settle();
    expect([w.acted, at.box().getText()]).toEqual([[{ do: "change", operationId: WORKSPACE, text: "Second with new words" }], ""]);
  });

  it("takes a file while its computer is away when it still waits here, as nothing has to be there first", async () => {
    const w = { ...waiting(), connected: false };
    w.view.messages[0]!.state = "unsent" as never;
    const at = await open(w);
    await change(at, 0);
    await at.pick(file("plan.png", "image/png"));
    await at.settle();
    await save(at);
    expect([w.acted, h.said]).toEqual([[{ do: "save", operationId: CHAT, text: "One plan", files: [expect.objectContaining({ name: "plan.png" })] }], []]);
  });

  it.each(["Save queued message", "Send now"])("leaves the next one and the box alone when its computer answers late: %s", async button => {
    const w = waiting(), { released } = h;
    Object.assign(w.view, { can: ["change", "steer"], turnId: "77777777-7777-4777-8777-777777777777" });
    const at = await open(w);
    let answer = () => {};
    w.answers = new Promise(resolve => { answer = resolve; });
    await at.type("My draft");
    await change(at, 0);
    await at.type(" now");
    await then(at, () => at.named(button)!.click());
    await leave(at);
    await change(at, 1);
    released.length = 0;
    await at.type(" with new words");
    answer();
    await at.settle();
    expect([w.acted[0], at.box().getText(), released]).toEqual([{ do: "change", operationId: CHAT, text: "One plan now" }, "Second with new words", []]);
    await leave(at);
    expect([at.box().getText(), released]).toEqual(["My draft", [WORKSPACE]]);
  });

  it("leaves in the box what is written while its computer has not answered yet, in front of the draft", async () => {
    const w = waiting(), at = await open(w);
    let answer = () => {};
    w.answers = new Promise(resolve => { answer = resolve; });
    await at.type("My draft");
    await change(at, 0);
    await at.type(" now");
    const listeners = () => (at.box() as unknown as { callbacks: { transaction: unknown[] } }).callbacks.transaction.length, before = listeners();
    await save(at);
    await at.type(" And the next thing");
    answer();
    await at.settle();
    expect(listeners()).toBe(before);
    expect([w.acted, at.box().getText({ blockSeparator: "|" }), at.drafts.get(chatId)?.text]).toEqual([[{ do: "change", operationId: CHAT, text: "One plan now" }], "And the next thing|My draft", "And the next thing\nMy draft"]);
  });
});

it("takes a file away again once it is out of the box, but not one that a waiting message has while it is changed", async () => {
  const w = world();
  for (const n of [1, 2]) w.there.set(kept(n).attachmentId, `kept ${n}`);
  w.view = { ...EMPTY, messages: [{ operationId: CHAT, text: "Two plans", cut: false, sender: null, state: "unsent", files: [kept(1), kept(2, "notes.md", "text/markdown")] }] };
  const at = await open(w);
  await at.pick(file("wrong.png", "image/png"));
  await at.settle();
  vi.useFakeTimers();
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(60); });
  await act(async () => { at.box().commands.clearContent(true); });
  // Undo, or cut and paste, needs it still.
  await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
  expect(w.did).toEqual(["attach wrong.png"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(w.did).toEqual(["attach wrong.png", "detach wrong.png"]);

  await act(async () => at.named("Edit")!.click());
  await settle();
  expect(at.pills()).toEqual(["plan.png", "notes.md"]);
  await act(async () => at.named("Remove plan.png")!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  expect(w.did).toHaveLength(2);
  await act(async () => at.named("Save queued message")!.click());
  await settle();
  expect(w.acted).toEqual([{ do: "save", operationId: CHAT, text: "Two plans", files: [kept(2, "notes.md", "text/markdown")] }]);
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  expect(w.did.slice(2)).toEqual(["detach kept 1"]);
});

it("leaves a file where it is while the box of another chat holds it", async () => {
  const w = world(), at = await open(w), elsewhere = remoteScopedId(target, WORKSPACE);
  await at.pick(file("plan.png", "image/png"));
  await at.settle();
  const [[id]] = [...w.there] as [[string, string]];
  // Copied there as a pill.
  at.drafts.set(elsewhere, "See this", [{ ...kept(1), attachmentId: id }]);
  vi.useFakeTimers();
  await act(async () => { at.box().commands.clearContent(true); await vi.advanceTimersByTimeAsync(6_000); });
  expect([at.pills(), w.did]).toEqual([[], ["attach plan.png"]]);
});

it("keeps the files of a message that came back, to send it again and to change it first", async () => {
  const w = world(), files = [kept(1)];
  w.there.set(files[0]!.attachmentId, "plan.png");
  w.view = { ...EMPTY, failed: [{ operationId: CHAT, text: "Look", files }] };
  const at = await open(w);
  await act(async () => [...at.parent.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click());
  await at.settle();
  expect(w.acted).toEqual([{ do: "save", operationId: expect.not.stringMatching(CHAT), text: "Look", files }, { do: "dismiss", operationId: CHAT }]);
  await act(async () => at.named("Edit")!.click());
  await at.settle();
  expect([at.pills(), at.box().getText(), at.drafts.get(chatId)]).toEqual([["plan.png"], "Look", { text: "Look", files }]);
});

it("says that a file is gone beside the message that waits for it, and not beside one that came back", async () => {
  const failed = [{ operationId: kept(8).attachmentId, text: "Look" }], messages = [{ operationId: CHAT, text: "Match this", cut: false, sender: null, state: "unsent" as const, files: [kept(1)] }];
  const at = await open({ ...world(), connected: false, view: { ...EMPTY, messages, failed, problem: "file-gone" } });
  expect(at.parent.textContent!.split("Its file is no longer on this Mac. Attach it again.")).toHaveLength(2);
  expect(at.parent.querySelector("[data-turn-failure-card]")!.textContent).not.toContain("Its file");
});

it("asks for the name of a waiting message's file once, however often the messages change", async () => {
  const w = world(), waits = (text: string) => ({ ...EMPTY, messages: [{ operationId: CHAT, text, cut: false, sender: null, state: "unsent" as const, files: [kept(1)] }] });
  w.view = waits("Match this");
  const at = await open(w), asked = vi.spyOn(w.main!, "files");
  await at.change({ view: waits("Match that") });
  await at.change({ view: waits("Match both") });
  expect(asked).not.toHaveBeenCalled();
});

it("goes by what the computer says now, in a chat with nothing to choose too, and until then by what it said last", async () => {
  const w = { ...world(), connected: false, saidBefore: false }, app = await open(w);
  expect(app.named("Add attachment")).toBeNull();
  await app.change({ connected: true });
  expect(app.named("Add attachment")).not.toBeNull();
  await app.quit();

  // One that took files and no longer does.
  const older = await open({ ...world(), connected: false, saidBefore: true, takesFiles: false });
  expect(older.named("Add attachment")).not.toBeNull();
  await older.change({ connected: true });
  expect(older.named("Add attachment")).toBeNull();
});

it("finds the files of a first message on this device, when the app ended before they were on their computer", async () => {
  const w = world(), files = [kept(1), kept(2, "notes.md", "text/markdown"), kept(3, "lost.png")], bytes = storeBytes();
  w.disk[chatId] = { text: "Look at these", files };
  for (const n of [1, 2]) bytes.set(kept(n + 6).attachmentId, new Blob(["abc"]));
  createDrafts.move({ account: "me", hostId: HOST, repositoryId: "web" }, chatId, files.map((file, n) => ({ ...file, sourceRecoveryId: kept(n + 7).attachmentId })));
  onTestFinished(() => createDrafts.clear());
  const at = await open(w);
  expect([...w.there.values()]).toEqual(["plan.png", "notes.md"]);
  // They are on their computer. The third one is on neither.
  expect([bytes.size, retainedAttachmentSourceIds()]).toEqual([0, [kept(9).attachmentId]]);
  await at.send();
  expect([w.acted, h.said.at(-1), at.pills()]).toEqual([[], "This file isn’t on that computer. Attach it again.", ["plan.png", "notes.md", "lost.png"]]);
  await act(async () => at.named("Remove lost.png")!.click());
  expect(createDrafts.size()).toBe(0);
  await at.send();
  expect(w.acted).toMatchObject([{ do: "save", text: "Look at these", files: files.slice(0, 2) }]);
});

it("brings the person's own prompts back with ↑, with the files that are still on that computer, and saves none as a draft", async () => {
  for (const kind of [Element, Range, Text]) Object.assign(kind.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  const w = world(), plan = kept(1), gone = kept(2, "gone.png");
  w.there.set(plan.attachmentId, plan.name);
  const wrote = (operationId: string, text: string, files: MessageFile[] = [], accountId?: string) =>
    withFiles({ id: operationId, kind: "text" as const, role: "user" as const, text, createdAt: 1, sender: { operationId, controllerId: "mac", name: "Mac", ...(accountId && { accountId }) } }, files);
  useSessionsStore.setState({ sessions: { [chatId]: { messages: [
    wrote("1", "Look at this", [plan]), wrote("2", "And this", [gone]), wrote("3", "A teammate's", [], "acct_other"), wrote("4", "Open a pull request."),
  ] } } as never });
  onTestFinished(() => useSessionsStore.setState({ sessions: {} }));
  const at = await open(w);
  const press = async (key: string) => { await act(async () => { at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); }); await at.settle(); };
  await press("ArrowUp");
  expect([at.box().getText().trim(), at.pills()]).toEqual(["And this", []]);
  await press("ArrowUp");
  expect([at.box().getText().trim(), at.pills()]).toEqual(["Look at this", ["plan.png"]]);
  expect([at.drafts.get(chatId), h.said, w.did]).toEqual([undefined, [], []]);
  await press("ArrowDown");
  await press("ArrowDown");
  expect([at.box().getText(), at.pills()]).toEqual(["", []]);

  await press("ArrowUp");
  await press("ArrowUp");
  await at.type(" again");
  expect(at.drafts.get(chatId)).toEqual({ text: expect.stringContaining("Look at this again"), files: [plan] });
  await at.send();
  expect(w.acted).toEqual([{ do: "save", operationId: expect.any(String), text: "Look at this again", files: [plan] }]);
  expect(w.did).toEqual([]);
});

/** What a terminal's "Add to chat" hands over. */
const log = (label = "npm test", text = "$ npm test\n1 failed") => ({ sourceKey: `terminal:${crypto.randomUUID()}`, name: "terminal-output.txt", text, label });
const append = (text: string, chat = chatId) => act(async () => useWorkspaceStore.setState({ pendingComposerAppend: { id: crypto.randomUUID(), text, chatId: chat, source: "manual", preserveFocus: true } }));

it("takes a terminal's text as a file that looks as in a Local chat, and sends it with the message", async () => {
  const w = world(), at = await open(w);
  await act(async () => deliverTextAttachmentToChat(chatId, log()));
  await at.settle();
  expect([at.pills(), w.did]).toEqual([["npm test"], ["attach terminal-output.txt"]]);
  // Back from another chat it is still called what it was.
  await at.leave();
  const back = await at.again();
  expect(back.pills()).toEqual(["npm test"]);
  await back.quit();

  // And after the app's end.
  forgetSources();
  const after = await open(w), [[id]] = [...w.there] as [[string, string]];
  expect(after.pills()).toEqual(["npm test"]);
  await after.type("Why does this fail?");
  await after.send();
  expect(w.acted).toEqual([{ do: "save", operationId: expect.any(String), text: "Why does this fail?", files: [{ attachmentId: id, name: "terminal-output.txt", mimeType: "text/plain", size: 19 }] }]);
});

it("puts such a text behind words that are selected in the box, and loses none of them", async () => {
  const w = world(), at = await open(w);
  await at.type("Fix the login and the menu");
  act(() => { at.box().commands.selectAll(); });
  await act(async () => deliverTextAttachmentToChat(chatId, log()));
  await at.settle();
  expect([at.pills(), at.box().getText().trim(), at.drafts.get(chatId)?.text.trim()]).toEqual([["npm test"], "Fix the login and the menu", "Fix the login and the menu"]);
});

it("calls the text of a waiting message what it was when that is changed after the app's end", async () => {
  const w = { ...world(), connected: false }, before = await open(w);
  await act(async () => deliverTextAttachmentToChat(chatId, log()));
  await before.send();
  const [{ files }] = w.acted as unknown as [{ files: MessageFile[] }];
  await before.quit();
  forgetSources();
  w.view = { ...EMPTY, messages: [{ operationId: CHAT, text: "", cut: false, sender: null, state: "unsent", files }] };
  const after = await open(w);
  await act(async () => after.named("Edit")!.click());
  await after.settle();
  expect(after.pills()).toEqual(["npm test"]);
});

it("lets the person take such a text out again", async () => {
  const w = world(), at = await open(w);
  await act(async () => deliverTextAttachmentToChat(chatId, log()));
  await at.settle();
  vi.useFakeTimers();
  await act(async () => at.named("Remove terminal-output.txt")!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  expect([at.pills(), at.drafts.get(chatId), w.did]).toEqual([[], undefined, ["attach terminal-output.txt", "detach terminal-output.txt"]]);
});

it("keeps what comes for another chat until that one is open, and gives it to that one once", async () => {
  const w = world(), elsewhere = remoteScopedId(target, WORKSPACE), at = await open(w);
  await act(async () => {
    deliverTextAttachmentToChat(elsewhere, log());
    deliverFilesToChat(elsewhere, { id: "frames", files: [file("frame 1.jpg", "image/jpeg"), file("frame 2.jpg", "image/jpeg")] });
  });
  await append("src/cart/total.ts:L20-22", elsewhere);
  await at.settle();
  expect([at.pills(), at.box().getText()]).toEqual([[], ""]);
  await at.leave();
  const other = await show(w, at.drafts, { id: elsewhere, folder, agentId: "claude", title: "Other" });
  expect([other.pills(), other.box().getText()]).toEqual([["npm test", "frame 1.jpg+1"], expect.stringContaining("src/cart/total.ts:L20-22")]);
  await other.leave();
  const again = await show(w, at.drafts, { id: elsewhere, folder, agentId: "claude", title: "Other" });
  expect(again.pills()).toEqual(["npm test", "frame 1.jpg", "frame 2.jpg"]);
});

/** Pictures of a page, and behind them the words that belong to them. */
const notes = (pictures: number) => [...Array.from({ length: pictures }, (_, index) => file(`h2-${index + 1}.png`, "image/png")), file("annotate-notes.txt", "text/plain")];

it("sends pictures with the words behind them while its computer isn't there, and they get there in that order", async () => {
  const w = { ...world(), connected: false }, at = await open(w);
  await act(async () => { deliverFilesToChat(chatId, { id: "notes", files: notes(49) }); });
  await at.settle();
  await at.type("Like this");
  await at.send();
  const names = w.acted.flatMap(action => "files" in action ? action.files?.map(({ name }) => name) ?? [] : []);
  expect([h.said, at.pills(), w.did, names.length, names[0], names.at(-1)]).toEqual([[], [], [], 50, "h2-1.png", "annotate-notes.txt"]);
  await at.change({ connected: true });
  expect(w.did).toEqual(names.map(name => `attach ${name}`));
});

it("keeps the words behind more pictures than a message can have, when the chat is left", async () => {
  const w = world(), at = await open(w);
  await act(async () => { deliverFilesToChat(chatId, { id: "notes", files: notes(50) }); });
  await at.settle();
  await at.send();
  expect([h.said, w.acted]).toEqual([["A message to another computer can have up to 50 files."], []]);
  await at.quit();
  const names = w.disk[chatId]!.files!.map(({ name }) => name);
  expect([names.length, names[0], names.slice(-2)]).toEqual([50, "h2-1.png", ["h2-49.png", "annotate-notes.txt"]]);
});

it("gives a text to the box while its computer isn't there, and only once", async () => {
  const w = { ...world(), connected: false }, at = await open(w);
  await act(async () => deliverTextAttachmentToChat(chatId, log()));
  await at.settle();
  expect([at.pills(), w.did]).toEqual([["npm test"], []]);
  await at.change({ connected: true });
  expect([at.pills(), w.did]).toEqual([["npm test"], ["attach terminal-output.txt"]]);
  await at.change({ connected: false });
  await at.change({ connected: true });
  expect(at.pills()).toEqual(["npm test"]);
});

it("takes lines of a file as text, also away from its computer and where that takes no files", async () => {
  const w = { ...world(), connected: false, takesFiles: false }, at = await open(w);
  await append("src/cart/total.ts:L20-22");
  expect(useWorkspaceStore.getState().pendingComposerAppend).toBeNull();
  await at.settle();
  await at.send();
  await at.type("Look at");
  await append("src/<p>a.ts:L1");
  await at.settle();
  await at.send();
  expect([w.acted, h.said]).toMatchObject([[{ do: "save", text: "src/cart/total.ts:L20-22" }, { do: "save", text: expect.stringMatching(/^Look at\n+src\/<p>a\.ts:L1$/) }], []]);
});

/** What the popup over selected words in the chat gets. */
async function popup() {
  let box: RemoteBox | undefined;
  const root = createRoot(document.createElement("div")), Probe = () => { box = useRemoteBox(chatId); return null; };
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => root.render(createElement(Probe)));
  return () => box;
}

it("adds words of the chat to the box, and only while that shows and its computer takes files", async () => {
  const w = world(), at = await open(w), box = await popup();
  let added = false;
  await act(async () => { added = box()!.add("selection", "It's called withRetry now.", "It's called withRetry now."); });
  await at.settle();
  expect([added, at.pills(), [...w.there.values()]]).toMatchObject([true, ["It's called withRetry now."], [expect.stringMatching(/\.txt$/)]]);
  await at.change({ connected: false });
  await act(async () => { added = box()!.add("selection", "Another", "Another"); });
  expect([added, at.pills().length, h.said]).toEqual([true, 2, []]);
  await at.leave();
  expect(box()).toBeUndefined();
  const older = await open({ ...world(), takesFiles: false });
  expect(box()).toBeUndefined();
  await older.leave();
});

it("offers nothing over selected words while the person may only read there", async () => {
  const w = world(), at = await open(w), box = await popup(), read = h.bridge as object;
  const may = (...rights: string[]) => { h.bridge = { ...read, host: () => ({ name: "studio", grant: { repositories: { web: rights } } }), rows: { subscribe: () => () => {}, view: () => [{ ...target, repository: { repositoryId: "web" } }] } }; return at.change({}); };
  expect(box()).toBeDefined();
  await may("read");
  await act(async () => { deliverTextAttachmentToChat(chatId, log()); });
  await append("src/a.ts:L1");
  await at.settle();
  expect([box(), !!at.parent.querySelector("[data-remote-no-agents]"), at.pills(), w.did]).toEqual([undefined, true, [], []]);
  // What came for the chat meanwhile waits for the right to come back.
  await may("read", "run-agent");
  expect([!!box(), at.pills(), at.box().getText().trim(), w.did]).toEqual([true, ["npm test"], "src/a.ts:L1", ["attach terminal-output.txt"]]);
});

it("sends a reply at once beside what stands in the box, and a long quote as a file", async () => {
  const w = world(), at = await open(w), box = await popup();
  await at.type("Not done yet");
  let went = false;
  await act(async () => { went = await box()!.reply("Three tries", "Make it five"); });
  expect([went, w.acted, at.box().getText(), at.drafts.get(chatId)?.text]).toEqual([true, [{ do: "save", operationId: expect.any(String), text: "> Three tries\n\nMake it five" }], "Not done yet", "Not done yet"]);
  await act(async () => { went = await box()!.reply("a line of words ".repeat(2_000), "Shorter"); });
  expect([went, w.acted[1], at.pills()]).toMatchObject([true, { text: expect.stringMatching(/Shorter$/), files: [{ mimeType: "text/plain", size: 32_000 }] }, []]);
  // Away both wait here, each with what it has.
  await at.change({ connected: false });
  await act(async () => { went = await box()!.reply("a line of words ".repeat(2_000), "Shorter"); });
  expect([went, w.acted.length, w.acted[2]!, h.said]).toMatchObject([true, 3, { files: [{ size: 32_000 }] }, []]);
  await act(async () => { went = await box()!.reply("Three tries", "Make it six"); });
  expect([went, w.acted.length, at.box().getText()]).toEqual([true, 4, "Not done yet"]);
});

it("holds a reply back while the agent asks something, and answers a waiting plan with it", async () => {
  h.asks.prompt = { requestId: "1" };
  const w = world(), at = await open(w), box = await popup();
  let went = true;
  await act(async () => { went = await box()!.reply("Three tries", "Make it five"); });
  expect([went, w.acted, h.asks.answered, h.said.length]).toEqual([false, [], [], 1]);
  await at.leave();
  h.asks.plan = "# Stop after a minute";
  await at.again();
  await act(async () => { went = await box()!.reply("Three tries", "Make it five"); });
  expect([went, w.acted.length, h.asks.answered]).toEqual([true, 1, [{ decision: "deny" }]]);
});

/** "First" with its picture, which this Mac takes only on `arrive`. */
async function sending(w: World) {
  let arrive!: () => void;
  const at = await open(w);
  w.taking = new Promise(resolve => { arrive = resolve; });
  await at.pick(file("plan.png", "image/png"));
  await at.type("First");
  await at.send();
  expect(w.acted).toEqual([]);
  return { at, arrive: () => act(async () => { arrive(); w.taking = null; await new Promise(resolve => setTimeout(resolve, 60)); }) };
}
const said = (w: World) => w.acted.map(action => action.do === "save" ? [action.text, ...action.files?.map(({ name }) => name) ?? []] : action);

it("sends nothing twice when something is added and typed while the message before still goes", async () => {
  const w = world(), { at, arrive } = await sending(w);
  await act(async () => { deliverTextAttachmentToChat(chatId, log()); });
  await at.type("and why?");
  await arrive();
  expect([said(w), at.box().getText().trim(), at.pills()]).toEqual([[["First", "plan.png"]], "and why?", ["npm test"]]);
  expect(at.drafts.get(chatId)).toMatchObject({ text: expect.stringMatching(/^\s*and why\?$/), files: [{ name: "terminal-output.txt" }] });
  await at.send();
  expect([said(w), at.box().getText(), at.pills(), w.did]).toEqual([[["First", "plan.png"], ["and why?", "terminal-output.txt"]], "", [], ["attach plan.png", "attach terminal-output.txt"]]);
});

it("keeps what was typed while a message still went, though the person has left that chat", async () => {
  const w = world(), { at, arrive } = await sending(w);
  await at.type(" and why?");
  await at.leave();
  await arrive();
  expect([said(w), at.drafts.get(chatId)]).toEqual([[["First", "plan.png"]], { text: "and why?" }]);
  // And once the person is back, with the message still going.
  const later = world(), { at: then, arrive: go } = await sending(later);
  await then.type(" and why?");
  await then.leave();
  const back = await then.again();
  await back.type("Also: ");
  await go();
  expect([said(later), back.box().getText().replace(/\s+/g, " "), back.pills(), back.drafts.get(chatId)?.text.replace(/\s+/g, " ")]).toEqual([[["First", "plan.png"]], "Also: and why?", [], "Also: and why?"]);
});

it("keeps new words whole that begin as the ones that are still going", async () => {
  const w = world(), at = await open(w), { view } = at.box();
  let arrive!: () => void;
  (h.bridge as { queues: { act: unknown } }).queues.act = async (_chat: string, action: RemotePromptAction) => { await new Promise<void>(resolve => { arrive = resolve; }); w.acted.push(action); };
  await at.type("First");
  await at.send();
  await act(async () => { while (view.state.doc.content.size > 2) { const end = view.state.doc.content.size - 1; view.dispatch(view.state.tr.delete(end - 1, end)); } });
  for (const letter of "Find the other bug") await at.type(letter);
  arrive();
  await at.settle();
  expect([said(w), at.box().getText(), at.drafts.get(chatId)?.text]).toEqual([[["First"]], "Find the other bug", "Find the other bug"]);
});

/** A message of words alone, which is on its way until `arrive`. `write`: takes all of it out, and types letter by letter. */
async function words(w: World, text: string) {
  const at = await open(w), { queues } = h.bridge as { queues: { act: unknown } };
  let arrive!: (goes: boolean) => void;
  queues.act = async (_chat: string, action: RemotePromptAction) => { if (!await new Promise<boolean>(resolve => { arrive = resolve; })) throw new RemoteRefusedError("unavailable"); w.acted.push(action); };
  const go = async (goes = true) => { arrive(goes); await at.settle(); };
  await at.type(text);
  await at.send();
  return { at, go, drafts: at.drafts };
}
const letters = async (at: { type(text: string): Promise<void> }, text: string) => { for (const letter of text) await at.type(letter); };
const wipe = (at: Awaited<ReturnType<typeof open>>) => act(async () => { const { view } = at.box(); while (view.state.doc.content.size > 2) { const end = view.state.doc.content.size - 1; view.dispatch(view.state.tr.delete(end - 1, end)); } });
/** Behind what stands there. A box begins with its caret in front. */
const behind = async (at: Awaited<ReturnType<typeof open>>, text: string) => { await act(async () => { at.box().commands.setTextSelection(at.box().state.doc.content.size); }); await letters(at, text); };
const front = (at: Awaited<ReturnType<typeof open>>, text: string) => act(async () => { at.box().commands.insertContentAt(1, { type: "text", text }); });

const CAME: [string, string, (at: Awaited<ReturnType<typeof open>>) => Promise<void>, string][] = [
  ["a new word that holds the sent one", "ok", async at => { await wipe(at); await letters(at, "look at this"); }, "look at this"],
  ["one in front of the sent word", "ok", async at => { await front(at, "look at this, "); }, "look at this,"],
  ["new words that begin as the sent ones", "First", async at => { await wipe(at); await letters(at, "First of all"); }, "First of all"],
];
it.each(CAME)("keeps %s when the person leaves the chat before the message is out", async (_what, sent, write, left) => {
  // Nobody is there when it goes.
  const w = world(), gone = await words(w, sent);
  await write(gone.at);
  await gone.at.leave();
  await gone.go();
  expect([said(w), gone.drafts.get(chatId)?.text.trim()]).toEqual([[[sent]], left]);
  const later = await gone.at.again();
  expect(later.box().getText().trim()).toBe(left);
  await later.leave();

  // Back before it is out, twice, with more that is written there.
  const o = world(), back = await words(o, sent);
  await write(back.at);
  await back.at.leave();
  const once = await back.at.again();
  await behind(once, " ok First");
  await once.leave();
  const twice = await once.again();
  await behind(twice, "!");
  await back.go();
  const all = `${left} ok First!`, plain = (text = "") => text.replace(/\s+/g, " ").trim();
  expect([said(o), plain(twice.box().getText()), plain(back.drafts.get(chatId)?.text)]).toEqual([[[sent]], all, all]);
  // And the next one from there, with nothing of the one before.
  await twice.send();
  await wipe(twice);
  await letters(twice, `${all}!`);
  await twice.leave();
  await back.go();
  expect([plain((said(o).at(-1) as string[])[0]), back.drafts.get(chatId)?.text]).toEqual([all, `${all}!`]);
});

const LEFT: [string, (at: Awaited<ReturnType<typeof open>>, w: World) => Promise<void>, string | undefined][] = [
  // What the box shows then is no draft, so the draft stays what it was.
  ["while a waiting message is changed", async at => {
    await behind(at, " and Second");
    await at.change({ view: { ...EMPTY, messages: [{ operationId: CHAT, text: "One plan", cut: false, sender: null, state: "unsent" }] } });
    await act(async () => at.named("Edit")!.click());
    await at.type("!");
    expect(at.box().getText()).toContain("One plan");
  }, "and Second"],
  ["while an old message shows", async at => {
    await wipe(at);
    await act(async () => { at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
    expect(at.box().getText()).toBe("First of all");
  }, undefined],
];
it.each(LEFT)("keeps the draft when the chat is left %s", async (_when, does, draft) => {
  for (const kind of [Element, Range, Text]) Object.assign(kind.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  useSessionsStore.setState({ sessions: { [chatId]: { messages: [{ id: "a", kind: "text", role: "user", text: "First of all", createdAt: 1 }] } } as never });
  onTestFinished(() => useSessionsStore.setState({ sessions: {} }));
  for (const back of [false, true]) {
    const w = world(), { at, go, drafts } = await words(w, "First");
    await does(at, w);
    await at.leave();
    const next = back ? await at.again() : undefined;
    if (next) expect(next.box().getText()).toBe(draft ? `First ${draft}` : "");
    await go();
    expect([said(w).at(-1), drafts.get(chatId)?.text.trim(), next?.box().getText().trim()]).toEqual([["First"], draft, back ? draft ?? "" : undefined]);
    await next?.leave();
  }
});

it("keeps all of the draft that somebody else changed after the chat was left", async () => {
  // An earlier start's comes late, as where main couldn't open it yet.
  const w = world(), late = await words(w, "First");
  await late.at.leave();
  late.drafts.set(chatId, "Earlier\n\nFirst");
  const back = await late.at.again();
  expect(back.box().getText({ blockSeparator: "\n" })).toBe("Earlier\n\nFirst");
  await behind(back, " of all");
  await back.leave();
  await late.go();
  expect([said(w), late.drafts.get(chatId)]).toEqual([[["First"]], { text: "Earlier\n\nFirst of all" }]);

  // Another person signs in. Nothing of the one before comes back.
  for (const opens of [false, true]) {
    const o = world(), { at, go, drafts } = await words(o, "First");
    await letters(at, " of all");
    await at.leave();
    drafts.clear();
    const next = opens ? await at.again() : undefined;
    if (next) await letters(next, "Mine");
    await go();
    expect([said(o), drafts.get(chatId)]).toEqual([[["First"]], opens ? { text: "Mine" } : undefined]);
    await next?.leave();
  }
});

const escape = async (at: Awaited<ReturnType<typeof open>>) => {
  await act(async () => { at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await at.settle();
};

it.each(["types on", "leaves a waiting message"])("loses nothing of an earlier start's draft when the person %s while its file is looked up", async does => {
  for (const kind of [Element, Range, Text]) Object.assign(kind.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  forgetSources();
  let unlock!: () => void, found!: () => void;
  const w: World = { ...world(), locked: new Promise<void>(resolve => { unlock = resolve; }), disk: { [chatId]: { text: "Earlier words", files: [kept(1)] } }, view: { ...EMPTY, messages: [{ operationId: CHAT, text: "One plan", cut: false, sender: null, state: "unsent" }] } };
  w.there.set(kept(1).attachmentId, "plan.png");
  const at = await open(w), changes = does !== "types on";
  await at.type("H");
  if (changes) await act(async () => at.named("Edit")!.click());
  await at.settle();
  w.taking = new Promise(resolve => { found = resolve; });
  unlock();
  await at.settle();
  if (changes) await escape(at);
  await at.type("i");
  found();
  await at.settle();
  await at.settle();
  expect([at.box().getText({ blockSeparator: "\n" }), at.pills()]).toEqual([expect.stringMatching(/^Earlier words\s+Hi$/), ["plan.png"]]);
  await at.quit();
  expect(w.disk[chatId]).toEqual({ text: expect.stringMatching(/^Earlier words\s+Hi$/), files: [kept(1)] });
});

describe("a draft of an earlier start that comes late, while a waiting message is changed", () => {
  /** "First" is on its way, "One plan" in the box, and "Earlier" comes just now. `since`: written before that, and "First" is out by then. */
  async function late(since = "", typed = since, files: File[] = []) {
    for (const kind of [Element, Range, Text]) Object.assign(kind.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
    let unlock!: () => void;
    const w = { ...world(), locked: new Promise<void>(resolve => { unlock = resolve; }), disk: { [chatId]: { text: "Earlier", files: [kept(1)] } }, view: { ...EMPTY, messages: [{ operationId: CHAT, text: "One plan", cut: false, sender: null, state: "unsent" as const }] } };
    w.there.set(kept(1).attachmentId, "plan.png");
    const { at, go, drafts } = await words(w, "First");
    if (typed) await letters(at, typed);
    if (since) await act(async () => { deliverTextAttachmentToChat(chatId, log()); });
    if (files.length) await act(async () => { deliverFilesToChat(chatId, { id: "notes", files }); });
    await act(async () => at.named("Edit")!.click());
    await at.settle();
    expect(at.box().getText()).toBe("One plan");
    if (since) await go();
    unlock();
    await at.settle();
    const draft = () => { const { text = "", files } = drafts.get(chatId) ?? {}; return [text.trim(), files?.map(({ name }) => name)]; };
    expect([at.box().getText(), draft()]).toEqual(["One plan", [`Earlier\n\n${since.trim() || `First${typed}`}`, ["plan.png", ...since ? ["terminal-output.txt"] : [], ...files.map(({ name }) => name)]]]);
    return { w, at, go, draft, shows: (box = at) => [box.box().getText({ blockSeparator: "\n" }).trim(), box.pills()] };
  }

  it("stays when the person leaves the chat before the message is out, and only what was sent goes", async () => {
    const { w, at, go, draft, shows } = await late();
    await at.leave();
    await go();
    expect([said(w), draft()]).toEqual([[["First"]], ["Earlier", ["plan.png"]]]);
    expect(shows(await at.again())).toEqual(["Earlier", ["plan.png"]]);
  });

  it.each([["", ""], [" and why?", "\n\nand why?"]])("stays alone when the chat is left and opened again before the message is out, with %j written since", async (since, left) => {
    for (const leaves of [false, true]) {
      const { w, at, go, draft, shows } = await late("", since);
      await at.leave();
      const back = await at.again();
      expect([shows(back), draft()]).toEqual([[`Earlier\n\nFirst${since}`, ["plan.png"]], [`Earlier\n\nFirst${since}`, ["plan.png"]]]);
      if (leaves) await back.leave();
      await go();
      expect([said(w), draft()]).toEqual([[["First"]], [`Earlier${left}`, ["plan.png"]]]);
      const now = leaves ? await at.again() : back;
      expect(shows(now)).toEqual([`Earlier${left}`, ["plan.png"]]);
      await now.leave();
    }
  });

  it.each([["", ""], [" and why?", "\n\nand why?"]])("doesn't bring back what was sent once that message is left, with %j written since", async (since, left) => {
    const { w, at, go, draft, shows } = await late("", since);
    await go();
    // Also when the app ends now.
    expect([said(w), draft()]).toEqual([[["First"]], [`Earlier${left}`, ["plan.png"]]]);
    await escape(at);
    expect([shows(), draft()]).toEqual([[`Earlier${left}`, ["plan.png"]], [`Earlier${left}`, ["plan.png"]]]);
    await behind(at, " Now");
    expect(draft()[0]).toMatch(/^Earlier[^]*\sNow$/);
  });

  it("keeps the words behind the pictures when there are more files than a message can have", async () => {
    const { at, go, draft } = await late("", " and why?", notes(49));
    const kept = () => { const names = draft()[1] as string[]; return [names.length, names[0], names.slice(-2)]; };
    await go();
    expect(kept()).toEqual([50, "plan.png", ["h2-48.png", "annotate-notes.txt"]]);
    // The same once the box has them all.
    await escape(at);
    expect(kept()).toEqual([50, "plan.png", ["h2-48.png", "annotate-notes.txt"]]);
  });

  it("keeps its own picture, also in front of as many texts as a message can have", async () => {
    const { go, draft } = await late("", " and why?", Array.from({ length: 50 }, (_, index) => file(`${index + 1}.txt`, "text/plain")));
    await go();
    const names = draft()[1] as string[];
    expect([names.length, names[0], names.at(-1)]).toEqual([50, "plan.png", "49.txt"]);
  });

  it("keeps all of it when that message doesn't go", async () => {
    const { w, at, go, draft, shows } = await late();
    await go(false);
    expect([said(w), draft()]).toEqual([[], ["Earlier\n\nFirst", ["plan.png"]]]);
    await escape(at);
    expect(shows()).toEqual(["Earlier\n\nFirst", ["plan.png"]]);
  });

  it("comes into the box when that message is left, and only what was sent goes", async () => {
    const { w, at, go, draft, shows } = await late();
    await escape(at);
    expect([shows(), draft()]).toEqual([["Earlier\n\nFirst", ["plan.png"]], ["Earlier\n\nFirst", ["plan.png"]]]);
    await go();
    expect([said(w), shows(), draft()]).toEqual([[["First"]], ["Earlier", ["plan.png"]], ["Earlier", ["plan.png"]]]);
  });

  it("stands in front of what was written since, when the message was out by then", async () => {
    const { w, at, draft, shows } = await late(" and why?");
    await escape(at);
    expect([said(w), shows(), draft()]).toEqual([[["First"]], ["Earlier\n\nand why?", ["plan.png", "npm test"]], ["Earlier\n\nand why?", ["plan.png", "terminal-output.txt"]]]);
    await behind(at, " Now");
    expect(draft()[0]).toMatch(/^Earlier\n\nand why\?\s+Now$/);
  });

  it("stands in front of what was written for a message that is gone", async () => {
    const { at, go, draft, shows } = await late();
    await behind(at, "!");
    await at.change({ view: EMPTY });
    expect([shows(), draft()]).toEqual([["Earlier\n\nOne plan!\nFirst", ["plan.png"]], ["Earlier\n\nOne plan!\nFirst", ["plan.png"]]]);
    await go();
    expect(draft()).toEqual(["Earlier\n\nOne plan!", ["plan.png"]]);
  });
});

it("still has the files of the draft when the chat was left while a waiting message is changed", async () => {
  const w = { ...world(), view: { ...EMPTY, messages: [{ operationId: CHAT, text: "One plan", cut: false, sender: null, state: "unsent" as const }] } }, { at, arrive } = await sending(w);
  await act(async () => at.named("Edit")!.click());
  await at.leave();
  const back = await at.again();
  w.mine = "files-full";
  await arrive();
  expect([said(w), back.box().getText().trim(), back.pills(), back.drafts.get(chatId)?.files]).toMatchObject([[], "First", ["plan.png"], [{ name: "plan.png" }]]);
});

it("holds all of it in a box that was opened again when the message doesn't go, and follows no longer", async () => {
  const w = world(), { at, arrive } = await sending(w);
  await at.type(" and why?");
  await at.leave();
  const back = await at.again();
  await behind(back, " Now.");
  w.mine = "files-full";
  await arrive();
  const follow = vi.spyOn(SentContent.prototype, "follow");
  onTestFinished(() => follow.mockRestore());
  await behind(back, "!");
  expect([said(w), back.box().getText().trim(), back.pills(), follow.mock.calls.length]).toEqual([[], "First and why? Now.!", ["plan.png"], 0]);
  expect(back.drafts.get(chatId)).toMatchObject({ text: expect.stringMatching(/^\s*First and why\? Now\.!$/), files: [{ name: "plan.png" }] });
});

it("keeps a file that came since, in its place, also when the chat is left and opened again", async () => {
  const w = world(), { at, arrive } = await sending(w);
  await at.type(" See");
  await act(async () => { deliverTextAttachmentToChat(chatId, log()); });
  await at.type("there");
  await at.leave();
  const back = await at.again(), before = back.box().getText();
  expect([before.replace(/\s+/g, " ").trim(), back.pills()]).toEqual(["First See there", ["plan.png", "npm test"]]);
  await arrive();
  expect([said(w), back.box().getText().replace(/\s+/g, " ").trim(), back.pills()]).toEqual([[["First", "plan.png"]], "See there", ["npm test"]]);
  expect(back.box().getJSON().content?.[0]?.content?.map(({ type }) => type)).toEqual(["text", "attachment", "text"]);
  expect(back.drafts.get(chatId)).toMatchObject({ text: expect.stringMatching(/^See\s+there$/), files: [{ name: "terminal-output.txt" }] });
});


it("keeps what is written in a chat whose first message still goes from Create", async () => {
  const w = world(), first = await open(w), { drafts } = first, files = [kept(1)];
  await first.leave();
  w.there.set(files[0]!.attachmentId, "plan.png");
  for (const [writes, left] of [[" of all: and why?", "of all: and why?"], ["", undefined]] as const) {
    drafts.set(chatId, "First", files);
    let arrive!: (went: boolean) => void;
    const sent = sendFromBox(drafts, chatId, true, () => new Promise(resolve => { arrive = resolve; }));
    const at = await first.again();
    expect([at.box().getText().trim(), at.pills(), !!at.named("Submitting")]).toEqual(["First", ["plan.png"], true]);
    if (writes) await behind(at, writes);
    await act(async () => { arrive(true); await sent; });
    expect([at.box().getText(), at.pills(), drafts.get(chatId)]).toEqual([left ?? "", [], left && { text: left }]);
    await at.leave();
    drafts.set(chatId, "");
  }
});

it("follows what is typed only while a message goes, also when it can't", async () => {
  const w = world(), { at, arrive } = await sending(w), follow = vi.spyOn(SentContent.prototype, "follow");
  onTestFinished(() => follow.mockRestore());
  await at.type(" and why?");
  expect(follow).toHaveBeenCalled();
  w.mine = "files-full";
  await arrive();
  follow.mockClear();
  await at.type(" Now.");
  expect([said(w), at.box().getText().replace(/\s+/g, " ").trim(), follow.mock.calls.length]).toEqual([[], "First and why? Now.", 0]);
});

it("empties a box that was opened again while its message still went", async () => {
  const w = world(), { at, arrive } = await sending(w);
  await at.leave();
  const again = await at.again();
  expect([again.box().getText().trim(), again.pills()]).toEqual(["First", ["plan.png"]]);
  await arrive();
  expect([said(w), again.box().getText(), again.pills(), again.drafts.get(chatId)]).toEqual([[["First", "plan.png"]], "", [], undefined]);
});

it("leaves a waiting message or an earlier one alone that the box shows once a message is out", async () => {
  const waiting = { ...world(), view: { ...EMPTY, messages: [{ operationId: CHAT, text: "One plan", cut: false, sender: null, state: "unsent" as const }] } }, first = await sending(waiting);
  await act(async () => first.at.named("Edit")!.click());
  await first.at.settle();
  await first.arrive();
  expect([said(waiting), first.at.box().getText(), first.at.drafts.get(chatId)]).toEqual([[["First", "plan.png"]], "One plan", undefined]);
  await first.at.leave();

  // Also in a box that was opened again meanwhile.
  const later = { ...world(), view: waiting.view }, second = await sending(later);
  await second.at.leave();
  const again = await second.at.again();
  await act(async () => again.named("Edit")!.click());
  await second.arrive();
  expect([said(later), again.box().getText()]).toEqual([[["First", "plan.png"]], "One plan"]);
  await again.leave();

  useSessionsStore.setState({ sessions: { [chatId]: { messages: [{ id: "a", kind: "text", role: "user", text: "Earlier words", createdAt: 1 }] } } as never });
  onTestFinished(() => useSessionsStore.setState({ sessions: {} }));
  const w = world(), at = await open(w), { queues } = h.bridge as { queues: { act: (...input: unknown[]) => Promise<void> } }, save = queues.act;
  let arrive!: () => void;
  queues.act = async (...input) => { await new Promise<void>(resolve => { arrive = resolve; }); await save(...input); };
  await at.type("First");
  await at.send();
  await act(async () => { at.box().chain().selectAll().deleteSelection().run(); });
  await act(async () => { at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
  await at.settle();
  expect(at.box().getText()).toBe("Earlier words");
  await act(async () => arrive());
  await at.settle();
  // Nobody has changed it, so it is no draft yet.
  expect([said(w), at.box().getText(), at.drafts.get(chatId)]).toEqual([[["First"]], "Earlier words", undefined]);
});

it.each<[string, Partial<RemoteQueueView>, (at: Awaited<ReturnType<typeof open>>) => Promise<void>, string]>([
  ["a message that came back", { failed: [{ operationId: CHAT, text: "First of all" }] }, async at => { await act(async () => at.named("Edit")!.click()); }, "First of all"],
  ["an earlier message that was changed", {}, async at => {
    await act(async () => { at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
    await at.type(", again");
  }, "First of all, again"],
  ["what was written for a waiting message that is gone", { messages: [{ operationId: CHAT, text: "Not the First", cut: false, sender: null, state: "unsent" }] }, async at => {
    await act(async () => at.named("Edit")!.click());
    await at.type(" one");
    await at.change({ view: EMPTY });
    expect(at.box().getText().trim()).toBe("Not the First one\n\nFirst");
  }, "Not the First one"],
])("keeps %s, which came into the box while a message still went", async (_what, view, comes, words) => {
  for (const kind of [Element, Range, Text]) Object.assign(kind.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  useSessionsStore.setState({ sessions: { [chatId]: { messages: [{ id: "a", kind: "text", role: "user", text: "First of all", createdAt: 1 }] } } as never });
  onTestFinished(() => useSessionsStore.setState({ sessions: {} }));
  const w = { ...world(), view: { ...EMPTY, ...view } }, at = await open(w), { queues } = h.bridge as { queues: { act: (chat: string, action: RemotePromptAction) => Promise<void> } }, take = queues.act;
  let arrive!: () => void;
  const held = new Promise<void>(resolve => { arrive = resolve; });
  queues.act = async (chat, action) => { if (action.do === "save") await held; await take(chat, action); };
  await at.type("First");
  await at.send();
  if (!view.messages) await act(async () => { at.box().chain().selectAll().deleteSelection().run(); });
  await comes(at);
  await at.settle();
  expect(said(w)).not.toContainEqual(["First"]);
  await act(async () => arrive());
  await at.settle();
  expect(said(w)).toContainEqual(["First"]);
  // The box and its draft say the same, so nothing is lost when the person leaves.
  expect([at.box().getText(), at.drafts.get(chatId)]).toEqual([words, { text: words }]);
  await at.leave();
  expect((await at.again()).box().getText()).toBe(words);
});

it("leaves only what came since in the draft behind a waiting message that is changed meanwhile", async () => {
  const w = { ...world(), view: { ...EMPTY, messages: [{ operationId: CHAT, text: "One plan", cut: false, sender: null, state: "unsent" as const }] } }, { at, arrive } = await sending(w);
  await at.type(" and why?");
  await act(async () => { at.box().commands.insertContentAt(1, " First of all:"); });
  await act(async () => at.named("Edit")!.click());
  await at.settle();
  expect(at.box().getText()).toBe("One plan");
  await arrive();
  expect([at.box().getText(), at.drafts.get(chatId)?.text.trim()]).toEqual(["One plan", "First of all: and why?"]);
  await act(async () => { at.box().view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await at.settle();
  expect([said(w), at.box().getText().trim(), at.pills(), at.drafts.get(chatId)?.text.trim(), at.drafts.get(chatId)?.files]).toEqual([[["First", "plan.png"]], "First of all: and why?", [], "First of all: and why?", undefined]);
});
