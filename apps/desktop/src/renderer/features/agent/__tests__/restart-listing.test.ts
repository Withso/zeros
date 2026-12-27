// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AvailableCommand } from "@zeros/protocol/agent-events";
import type { ComposerEditorApi } from "../composer-editor/use-composer-editor";

const files = vi.hoisted(() => ({ commands: [] as object[], skills: [] as object[] }));
vi.mock("@/renderer/state/workspace-store", () => ({ useBrowserPickerSelection: () => null }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: async () => [] }));
vi.mock("../../../platform/agent-command-catalog", async original => ({ ...await original<object>(), fetchAgentCommandCatalog: async () => files.commands }));
vi.mock("../../../platform/skill-catalog", async original => ({ ...await original<object>(), fetchSkillCatalog: async () => files.skills }));
import { agentCommandCatalog } from "../../../platform/agent-command-catalog";
import { skillCatalog } from "../../../platform/skill-catalog";
import { useComposerEditor } from "../composer-editor/use-composer-editor";

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const own = { name: "restart", description: "Restart the dev server", kind: "command" as const };
let root: Root, api: ComposerEditorApi;
const ran = vi.fn<(name: string) => boolean>(() => true);

function Composer({ cwd = "/repo", agentId = "claude", chat = true, listed = [] }: { cwd?: string; agentId?: string; chat?: boolean; listed?: AvailableCommand[] }) {
  api = useComposerEditor({ agentId, agentName: agentId, agentSupportsImage: true, modelId: null, cwd, originUrl: null, availableCommands: listed,
    placeholder: "Message", onSubmit: () => {}, stageIntoContextGraph: false, ...(chat ? { onSlashCommand: ran } : {}) });
  return createElement(Fragment, null, api.editorContent, api.suggestionPopup);
}
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });
async function type(text: string, props: Parameters<typeof Composer>[0] = {}) {
  await act(async () => root.render(createElement(Composer, props)));
  await settle();
  await act(async () => { api.editor!.commands.focus(); api.editor!.commands.insertContent(text); });
  await settle();
}
const rows = () => [...document.querySelectorAll<HTMLElement>("[role=option]")].map(row => row.textContent ?? "").filter(row => row.includes("/restart"));
const enter = async () => {
  act(() => { api.editor!.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle();
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, { getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() } });
  Element.prototype.scrollIntoView = () => {};
  files.commands = []; files.skills = [];
  agentCommandCatalog.clear(); skillCatalog.clear(); ran.mockClear();
  document.body.innerHTML = "<div></div>";
  root = createRoot(document.body.firstElementChild!);
});
afterEach(() => { act(() => root.unmount()); });

it("offers /restart in a Local Claude chat", async () => {
  await type("/rest");
  expect(rows()).toEqual([expect.stringContaining("Restart Claude and resume this conversation")]);
});

it.each([
  ["another agent", { agentId: "codex" }],
  ["another agent", { agentId: "cursor" }],
  ["another agent", { agentId: "opencode" }],
  ["a cloud chat", { cwd: CLOUD }],
  ["a composer with no chat behind it", { chat: false }],
])("doesn't offer it with %s (%#)", async (_label, props) => {
  await type("/rest", props);
  expect(rows()).toEqual([]);
});

it("inserts a pick and runs the whole name", async () => {
  await type("/rest");
  await enter();
  expect(ran).not.toHaveBeenCalled();
  expect(api.editor!.getText()).toBe("/restart ");
  act(() => { api.editor!.commands.clearContent(); });
  await type("/restart");
  await enter();
  expect(ran).toHaveBeenCalledExactlyOnceWith("restart");
});

it.each([
  ["command, once Claude lists it", { listed: [own] }, {}],
  ["command, before Claude runs", {}, { commands: [own] }],
  ["skill, before Claude runs", {}, { skills: [{ id: "restart", name: "restart", description: own.description, path: "/repo/.claude/skills/restart/SKILL.md" }] }],
])("offers only the person's own %s", async (_label, props, found) => {
  Object.assign(files, found);
  await type("/rest", props);
  expect(rows()).toEqual([expect.stringContaining(own.description)]);
});
