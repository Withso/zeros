// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { myUserId } from "../../../platform/team-sharing-state";
import { useSessionsStore } from "../../agent/sessions-store";
import { listWorkspaceFileListing } from "../../../platform/git";
import { invalidateWorkspaceFiles, loadWorkspaceFileListing, peekWorkspaceFiles, resetWorkspaceFilesCacheForTests } from "../../../shell/workspace-files-cache";
import { DOCK_CHAT, openDock } from "./dock-fixtures";

vi.mock("../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceFileListing: vi.fn() }));
vi.mock("../../../platform/team-sharing-state", async original => ({ ...await original<object>(), myUserId: vi.fn(() => "acct_me") }));
const list = vi.mocked(listWorkspaceFileListing);
const target = parseRemoteScopedId(DOCK_CHAT)!, folder = remoteWorkspaceKey(target);
let dock: Awaited<ReturnType<typeof openDock>>;
afterEach(() => { dock?.close(); resetWorkspaceFilesCacheForTests(); list.mockReset(); vi.mocked(myUserId).mockReset(); });
const box = () => dock.parent.querySelector<HTMLElement & { editor: Editor }>("[role=textbox]")!;
const key = async (key: string) => {
  await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  await dock.settle();
};
const menu = () => document.querySelector('[data-composer-suggestions="@"]');
const selected = () => menu()?.querySelector('[aria-selected="true"]')?.textContent;

it("loads once through an invalidation, ranks in the workspace and sends the full project subpath", async () => {
  let finish!: (files: string[]) => void;
  list.mockImplementationOnce(() => new Promise(resolve => { finish = files => resolve({ files }); }));
  dock = await openDock({});
  await dock.type("@");
  expect(menu()?.textContent).toContain("Loading files");
  invalidateWorkspaceFiles(folder);
  for (const letter of "order-total") await dock.type(letter);
  expect(list).toHaveBeenCalledExactlyOnceWith(folder);
  await act(async () => finish(["packages/store/src/order-total.ts", "packages/store/src/other.ts"]));
  await dock.settle();
  expect(selected()).toContain("order-total.ts");
  await key("Enter");
  expect(dock.sent).not.toHaveBeenCalled();
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(1);
  const text = "`packages/store/src/order-total.ts` ";
  expect(dock.bridge.queues.drafts.get(DOCK_CHAT)?.text).toBe(text);
  await dock.press("Send message");
  expect(dock.sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, expect.objectContaining({ text }));
});

it("keeps the selected file on refresh, finds a new file on reopen, and drops the list when access changes", async () => {
  let finish!: (files: string[]) => void;
  list.mockResolvedValueOnce({ files: ["total.ts", "totals.ts"] })
    .mockImplementationOnce(() => new Promise(resolve => { finish = files => resolve({ files }); }))
    .mockResolvedValueOnce({ files: ["new.ts"] });
  dock = await openDock({});
  await loadWorkspaceFileListing(folder);
  await dock.type("@tot");
  await key("ArrowDown");
  expect(selected()).toContain("totals.ts");
  await act(async () => finish([...Array.from({ length: 12 }, (_, i) => "tot" + i), "total.ts", "totals.ts"]));
  expect(selected()).toContain("totals.ts");
  expect(menu()?.querySelectorAll("[role=option]")[1]?.getAttribute("aria-selected")).toBe("true");
  await key("Escape");
  await dock.type(" @new");
  await dock.settle();
  expect(selected()).toContain("new.ts");
  expect(list).toHaveBeenCalledTimes(3);
  await dock.connection(false, true);
  expect(peekWorkspaceFiles(folder)).toEqual(["new.ts"]);
  await act(async () => dock.bridge.apply({ kind: "access", hostId: target.hostId, changed: [target.workspaceId], removed: [] }));
  expect(peekWorkspaceFiles(folder)).toBeNull();
  expect(menu()).toBeNull();
});

it("shows the cap even without matches, and leaves typing alone when the host cannot list", async () => {
  list.mockResolvedValueOnce({ files: ["cart/total.ts"], truncated: true });
  dock = await openDock({});
  await dock.type("@cart");
  await dock.settle();
  expect(menu()?.textContent).toContain("Showing the first 20,000 files");
  expect(menu()?.textContent).toContain("Folder");
  await dock.type("zzz");
  expect(menu()?.textContent).toBe("Showing the first 20,000 files");
  await key("Escape");
  resetWorkspaceFilesCacheForTests();
  list.mockRejectedValueOnce(new Error("unavailable"));
  await dock.type(" @no");
  await dock.settle();
  expect(menu()).toBeNull();
  await dock.type("thing");
  expect(dock.box()).toBe("@cartzzz @nothing");
  expect(list).toHaveBeenCalledTimes(2);
});

it.each(["@x.md", "a b.md", '"q".md', "-flag.md", "東京.md", "one` @two.md"])("sends %s as a single mention", async name => {
  list.mockResolvedValue({ files: [name] });
  dock = await openDock({});
  await dock.type("@");
  await dock.settle();
  await key("Enter");
  const text = dock.bridge.queues.drafts.get(DOCK_CHAT)?.text;
  expect(text).toBe(name.includes("`") ? "`` " + name + " `` " : "`" + name + "` ");
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(1);
  expect(menu()).toBeNull();
  await dock.press("Send message");
  expect(dock.sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, expect.objectContaining({ text }));
});

it("restores a picked name as a single pill in a queued edit, leaving other code alone", async () => {
  list.mockResolvedValue({ files: ["cart/a` @two.md"] });
  dock = await openDock({});
  await dock.type("Keep `code` and @cart/a");
  await dock.settle();
  await key("Enter");
  const text = dock.bridge.queues.drafts.get(DOCK_CHAT)!.text;
  expect(text).toBe("Keep `code` and `` cart/a` @two.md `` ");
  await dock.press("Send message");
  dock.queue({ messages: [{ operationId: "op", state: "unsent", cut: false, sender: null, text }] });
  await dock.draw();
  await dock.press("Edit");
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(1);
  expect(dock.box()).toBe(text);
});

it("does not send or move the caret while a cold menu owns Enter, and ignores a late reply after Escape", async () => {
  let finish!: () => void;
  list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ files: ["late.ts"] }); }));
  dock = await openDock({});
  await dock.type("@");
  await key("Enter");
  expect(dock.sent).not.toHaveBeenCalled();
  await key("Escape");
  await act(async () => finish());
  expect(menu()).toBeNull();
  await dock.type("manual");
  await dock.press("Send message");
  expect(dock.sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, expect.objectContaining({ text: "@manual" }));
});

it("uses only a saved list while away and can recall a picked folder with ArrowUp", async () => {
  dock = await openDock({});
  await dock.connection(false, true);
  await dock.type("@no");
  expect(menu()).toBeNull();
  expect(list).not.toHaveBeenCalled();
  await key("Escape");
  await dock.connection(true);
  list.mockResolvedValue({ files: ["cart/file.ts"] });
  await loadWorkspaceFileListing(folder);
  await dock.connection(false, true);
  await dock.type(" @cart");
  await dock.settle();
  expect(selected()).toContain("Folder");
  await key("Enter");
  expect(list).toHaveBeenCalledTimes(1);
  const text = "@no `cart/` ";
  expect(dock.box()).toBe(text);
  await dock.press("Send message");
  await act(async () => useSessionsStore.setState({ sessions: { [DOCK_CHAT]: { messages: [
    { id: "mine", kind: "text", role: "user", text, createdAt: 1 },
  ] } } as never }));
  await key("ArrowUp");
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(1);
  expect(dock.box()).toBe(text);
});

it("closes a cold menu immediately on disconnect and ignores a reply after access changes", async () => {
  let finish!: () => void;
  list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ files: ["late.ts"] }); }));
  dock = await openDock({});
  await dock.type("@");
  expect(menu()?.textContent).toContain("Loading files");
  await dock.connection(false, true);
  expect(menu()).toBeNull();
  await act(async () => dock.bridge.apply({ kind: "access", hostId: target.hostId, changed: [], removed: [target.workspaceId] }));
  await act(async () => finish());
  expect(peekWorkspaceFiles(folder)).toBeNull();
  expect(menu()).toBeNull();
});

it("preserves the draft during a queued edit and keeps the pick after a refused save", async () => {
  list.mockResolvedValue({ files: ["total.ts"] });
  dock = await openDock({ queue: { messages: [{ operationId: "op", state: "unsent", cut: false, sender: null, text: "See" }] } });
  await dock.type("Later @tot");
  await key("Enter");
  await dock.press("Edit");
  await dock.type(" @tot");
  await dock.settle();
  await key("Enter");
  expect(dock.sent).not.toHaveBeenCalled();
  dock.sent.mockRejectedValueOnce(new Error("not available"));
  await key("Enter");
  expect(dock.sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, { do: "save", operationId: "op", text: "See `total.ts` " });
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(1);
  await key("Enter");
  expect(dock.box()).toBe("Later `total.ts` ");
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(1);
});

it.each([
  { first: "ask @one", last: " @two", name: "someone @two.md", prefix: "ask @one ", escape: true },
  { first: "See @one", last: " @two", name: "one @two.md", prefix: "See " },
  { first: "@./one", last: " @two", name: "one @two.md", prefix: "" },
  { first: "@one", last: " @to", name: "one @two.md", prefix: "" },
  { first: "@one", last: " @two", name: "two.md", prefix: "@one " },
])("sends $prefix before $name after $first and $last", async ({ first, last, name, prefix, escape }) => {
  list.mockResolvedValue({ files: [name] });
  dock = await openDock({});
  await dock.type(first);
  expect(menu()).not.toBeNull();
  if (escape) await key("Escape");
  for (const letter of last) await dock.type(letter);
  expect(selected()).toContain(name);
  await key("Enter");
  await dock.press("Send message");
  expect(dock.sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, expect.objectContaining({ text: prefix + "`" + name + "` " }));
});

it("keeps picked names for the same account after reconnecting", async () => {
  list.mockResolvedValue({ files: ["mine.md"] });
  dock = await openDock({});
  await dock.type("@mine");
  await key("Enter");
  const text = dock.box();
  await dock.press("Send message");
  await dock.connection(false, true);
  await dock.connection(true);
  dock.queue({ messages: [{ operationId: "mine", state: "unsent", cut: false, sender: null, text }] });
  await dock.draw();
  await dock.press("Edit");
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(1);
  await key("Escape");
  vi.mocked(myUserId).mockReturnValue("acct_other");
  await dock.press("Edit");
  expect(box().querySelectorAll("[data-mention-pill]")).toHaveLength(0);
  expect(dock.box()).toBe(text);
});

it("waits for a fresh spaced name even when the saved list has no matches", async () => {
  let finish!: () => void;
  list.mockResolvedValueOnce({ files: ["old.ts"] }).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ files: ["new file.ts"] });
  }));
  dock = await openDock({});
  await loadWorkspaceFileListing(folder);
  await dock.type("@new");
  await dock.type(" file");
  await act(async () => finish());
  await dock.settle();
  expect(selected()).toContain("new file.ts");
  expect(list).toHaveBeenCalledTimes(2);
});
