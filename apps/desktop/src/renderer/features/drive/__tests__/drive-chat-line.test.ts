// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { DriveChatChange } from "../../../platform/drive";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const engine = vi.hoisted(() => ({
  on: true,
  changed: new Set<() => void>(),
  chatChanges: vi.fn(),
  undoChange: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("../../../platform/drive", () => ({ drive: {
  chatChanges: engine.chatChanges,
  undoChange: engine.undoChange,
  subscribe: (refresh: () => void) => { engine.changed.add(refresh); return () => engine.changed.delete(refresh); },
} }));
vi.mock("../../settings/internal-features", () => ({ useInternalFeatureActive: () => engine.on }));
vi.mock("../../../state/use-projects", () => ({ useProjectForFolder: () => ({ id: "project" }) }));
vi.mock("../../../state/store", () => ({ useWorkspaceDispatch: () => () => {} }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { warning: engine.warning } }));

let DriveChatLine: typeof import("../drive-chat-line").DriveChatLine;
let host: HTMLElement, root: Root;
type Shown = { chatId: string; turns: string[]; active?: boolean };
const show = ({ chatId, turns, active = true }: Shown) => act(async () => root.render(
  createElement("div", null, turns.map((turnId) => createElement("p", { key: `${chatId}:${turnId}` },
    createElement(DriveChatLine, { chatId, turnId, folder: "/w", active }))))));
const text = () => [...host.querySelectorAll("p")].map((line) => line.textContent);
const press = (name: string) => act(async () => {
  [...host.querySelectorAll("button")].find((button) => button.textContent === name)!.click();
  await new Promise((resolve) => setTimeout(resolve));
});
const change = (turnId: string, more: Partial<DriveChatChange> = {}) =>
  ({ turnId, fileId: "picture", path: "map.png", before: "v1", after: "v2", kind: "changed" as const, ...more });

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  engine.on = true;
  engine.changed.clear();
  engine.chatChanges.mockResolvedValue({ available: true, changes: [change("one"), change("two", { fileId: "b", path: "b.md" }), change("two", { fileId: "c", path: "c.md" })] });
  ({ DriveChatLine } = await import("../drive-chat-line"));
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(async () => root.unmount()));

it("asks once for a chat, and once more after a change", async () => {
  await show({ chatId: "chat", turns: ["one", "two", "three"] });
  expect(text()).toEqual(["Changed map.png in the DriveUndo", "Changed 2 files in the DriveUndo", ""]);
  expect(engine.chatChanges.mock.calls).toEqual([[{ chatId: "chat" }]]);
  expect(engine.changed.size).toBe(1);

  // An answer's changes land a moment after it ended.
  engine.chatChanges.mockResolvedValue({ available: true, changes: [change("three")] });
  await act(async () => engine.changed.forEach((refresh) => refresh()));
  expect(engine.chatChanges).toHaveBeenCalledTimes(2);
  expect(text()).toEqual(["", "", "Changed map.png in the DriveUndo"]);
});

it("hears what changed while the chat was away", async () => {
  await show({ chatId: "chat", turns: ["one"] });
  await show({ chatId: "chat", turns: ["one"], active: false });
  expect(engine.changed.size).toBe(0);
  await show({ chatId: "chat", turns: ["one"] });
  expect(engine.chatChanges).toHaveBeenCalledTimes(2);
});

// A picture can't be put together from three versions, so each step has to name the newest one.
it("undoes, redoes and undoes again from the version the last step made", async () => {
  let head = 2;
  engine.undoChange.mockImplementation(async ({ fileId, before, after }: DriveChatChange) => after === `v${head}`
    ? { available: true, change: { fileId, path: "map.png", before: after, after: `v${++head}`, kind: "changed" } }
    : { available: false, reason: "conflict", before });
  await show({ chatId: "chat", turns: ["one"] });
  await press("Undo");
  expect(text()).toEqual(["Undid the change to map.pngRedo"]);
  await press("Redo");
  await press("Undo");
  expect(engine.undoChange.mock.calls.map(([sent]) => [sent.before, sent.after])).toEqual([["v1", "v2"], ["v2", "v3"], ["v3", "v4"]]);
  expect(text()).toEqual(["Undid the change to map.pngRedo"]);
  expect(engine.warning).not.toHaveBeenCalled();
});

it("still says so after another chat was open", async () => {
  engine.undoChange.mockResolvedValue({ available: true, change: { fileId: "picture", path: "map.png", before: "v2", after: "v3", kind: "changed" } });
  await show({ chatId: "chat", turns: ["one"] });
  await press("Undo");
  await show({ chatId: "other", turns: ["one"] });
  expect(text()).toEqual(["Changed map.png in the DriveUndo"]);
  await show({ chatId: "chat", turns: ["one"] });
  expect(text()).toEqual(["Undid the change to map.pngRedo"]);
});

it("leaves a file alone that somebody changed since", async () => {
  engine.undoChange.mockImplementation(async ({ fileId }: DriveChatChange) => fileId === "b"
    ? { available: false, reason: "conflict" }
    : { available: true, change: { fileId, path: "c.md", before: "v2", after: "v3", kind: "changed" } });
  await show({ chatId: "chat", turns: ["two"] });
  await press("Undo");
  expect(engine.warning).toHaveBeenCalledWith("b.md stayed as it is", expect.anything());
  expect(text()).toEqual(["Undid the change to c.mdRedo"]);
});

it("asks the engine nothing while the Drive is off or the chat is hidden", async () => {
  engine.on = false;
  await show({ chatId: "chat", turns: ["one"] });
  engine.on = true;
  await show({ chatId: "chat", turns: ["two"], active: false });
  expect(text()).toEqual([""]);
  expect(engine.chatChanges).not.toHaveBeenCalled();
  expect(engine.changed.size).toBe(0);
});
