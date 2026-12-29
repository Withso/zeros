// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const HOST = "33333333-3333-4333-8333-333333333333", WORKSPACE = "44444444-4444-4444-8444-444444444444", OTHER = "55555555-5555-4555-8555-555555555555";
const h = vi.hoisted(() => ({ github: vi.fn(), back: vi.fn(), reading: null as Promise<void> | null, page: undefined as (() => void) | undefined, bridge: null as never, listeners: new Set<() => void>(), open: vi.fn(async () => true), toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../features/team/control-plane", async original => {
  const real = await original<typeof import("../../../features/team/control-plane")>();
  return { ...real, controlPlane: { ...real.controlPlane, remoteGithubSources: h.github } };
});
vi.mock("../../../features/remote-hosts/use-machine-page", async original => ({ ...await original<object>(), useMachinePage: () => h.page }));
vi.mock("../../shell-tabs-actions", async original => ({ ...await original<object>(), goBackInShellHistory: h.back }));
// A part of a file that the box still reads, such as the frames of a video.
vi.mock("../../../features/agent/composer-editor", async original => {
  const real = await original<typeof import("../../../features/agent/composer-editor")>();
  return { ...real, useComposerEditor: (options: Parameters<typeof real.useComposerEditor>[0]) => {
    const editor = real.useComposerEditor(options);
    return { ...editor, hasPendingAttachmentReads: () => !!h.reading || editor.hasPendingAttachmentReads(), waitForAttachmentReads: () => h.reading ?? editor.waitForAttachmentReads() };
  } };
});
vi.mock("../../../features/remote-hosts/open-remote-workspace", () => ({ openRemoteWorkspace: h.open }));
vi.mock("../../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: h.toast }));

import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { ATTACHMENT_LIMITS } from "../../../../../shared/remote-attachment-contract";
import { RemoteAttachments } from "../../../platform/bridge/remote-attachments";
import { RemoteChatDrafts, type RemoteDraft } from "../../../platform/bridge/remote-chat-drafts";
import { getFileAttachmentProgress, resetFileAttachmentTransfersForTests } from "../../../features/agent/file-attachment-transfer";
import { retainedAttachmentSourceIds } from "../../../features/agent/attachment-source-retention";
import { sendingFrom } from "../../../features/remote-hosts/box-sends";
import { storeBytes } from "../../../features/remote-hosts/__tests__/stored-bytes";
import type { RemoteCallResult } from "../../../features/remote-hosts/remote-create";
import { createDrafts, RemoteCreateDrafts } from "../../../features/remote-hosts/remote-create-drafts";
import { forgetTyped, retainCreates } from "../../../features/remote-hosts/remote-create-here";
import { setModelPreference } from "../../../features/agent/model-preferences";
import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { setDefaultAgentId } from "../../../features/settings/default-agent";
import { setSendKey } from "../../../features/settings/send-key";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { CreateComputerPage } from "../create-computer-page";
import { createSourceTabStorageKey } from "../create-source-tab";
import { peekCreateFromSourceRequest, requestCreateFromSource, resetCreateFromSourceRequestForTests } from "../create-source-request";
import { remoteRepositories } from "../use-computer-create";
import { resetComputerSourcesForTests } from "../../../features/remote-hosts/computer-sources";
import { githubIssuesCache } from "../../../state/read-caches";
import { ControlPlaneError } from "../../../features/team/control-plane";
import type { HostUpdate } from "@zeros/protocol/remote-host-update";
import { MachineUpdate } from "../../../features/settings/machine-update";
import { clearTeamStore } from "../../../features/team/team-store";

const EVERYTHING = ["read", "edit", "create-workspace", "commit-local", "run-agent", "terminal"];
const agent = (provider: string, change = {}) => ({ provider, allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", unavailable: [], ...change });
type Call = { operation: string; params: Record<string, unknown>; destination: unknown };
/** One computer: what it was asked, and what it answers. */
function computer() {
  const calls: Call[] = [], saved: unknown[] = [], statuses: RemoteCallResult[] = [];
  const agents = [agent("claude", { signIn: "signed-out" }), agent("opencode", { models: [{ id: "fast", name: "Fast" }], permissionModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] })];
  const rows = [{ key: `remote://${HOST}/${OTHER}`, hostId: HOST, github: "Acme/Web", repository: { repositoryId: "web", name: "web" }, access: {} }];
  let host = { hostId: HOST, pairing: "p", name: "studio", connected: true, repositoryLabels: { tools: "tools" }, grant: { repositories: { web: EVERYTHING, tools: EVERYTHING } as Record<string, string[]> } };
  const answers: Record<string, (call: Call) => RemoteCallResult> = {
    "workspace.create": () => ({ ok: true, operationId: "op-1", result: { workspaceId: WORKSPACE } }),
    "chats.upsert": ({ params }) => ({ ok: true, operationId: "op-2", result: { chat: params.chat } }),
  };
  /** `bytes`: a file as that computer got it. `disk`: what this device keeps sealed of a chat's box. */
  const files = { takes: false, connected: true, there: new Map<string, string>(), slow: null as Promise<void> | null, refuses: null as string | null, disk: {} as Record<string, RemoteDraft> };
  const bridge = {
    takesFiles: () => files.takes, readTakesFiles: async () => files.takes, connected: () => files.connected,
    attachments: new RemoteAttachments({
      connected: () => files.connected, name: () => "studio",
      attach: async (_target, { attachmentId, offset, size, base64 }) => {
        await files.slow;
        if (files.refuses) throw new RemoteRefusedError(files.refuses);
        if (!base64 && size) return { attachmentId, state: "receiving", received: offset };
        files.there.set(attachmentId, Buffer.from(base64, "base64").toString());
        return { attachmentId, state: "attached" };
      },
      detach: async () => {}, has: async (_target, attachmentId) => files.there.has(attachmentId),
    }),
    hostUpdate: { show: vi.fn(async (): Promise<HostUpdate | "none"> => "none"), start: vi.fn(async () => {}), cancel: vi.fn(async () => {}) },
    host: () => host, rows: { subscribe: () => () => {}, view: () => rows, refresh: vi.fn(async () => {}) },
    githubProjects: vi.fn(async (): Promise<Record<string, string>> => ({})),
    agentLists: { subscribe: () => () => {}, view: () => list, refresh: async () => {} }, agents: async () => list,
    queues: { drafts: new RemoteChatDrafts(async (chatKey, action) => {
      if (action.do === "draft") return files.disk[chatKey] ?? { text: null };
      const { do: _, ...draft } = action;
      files.disk[chatKey] = draft;
      return null;
    }), act: vi.fn(async (_key: string, action: unknown) => { saved.push(action); }) },
    checkout: vi.fn(async () => ({ local: { names: ["main", "topic"], truncated: false }, remote: { names: ["origin/HEAD", "origin/main", "origin/next"], truncated: false } })),
    operate: async (destination: unknown, operation: string, params: Record<string, unknown>) => { const call = { destination, operation, params }; calls.push(call); return (answers[operation] ?? (() => ({ ok: true })))(call); },
    checkStatus: vi.fn(async () => statuses.shift() ?? { ok: false, reason: "uncertain" }), retry: vi.fn(async () => answers["workspace.create"]!(calls[0]!)),
  };
  const list = { agents, checkedAt: 1 };
  h.bridge = bridge as never;
  const change = async (more: object) => { host = { ...host, ...more }; await act(async () => { for (const listener of [...h.listeners]) listener(); }); await settle(); };
  const connect = (connected: boolean, paused?: true) => change({ connected, ...(paused && { paused }) });
  return { files, calls, saved, statuses, agents, rows, host, answers, bridge, change, connect, sent: () => calls.map(call => call.operation) };
}
let c: ReturnType<typeof computer>;
const settle = () => act(async () => { for (let n = 0; n < 12; n++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  for (const mock of [h.open, ...Object.values(h.toast)]) mock.mockClear();
  h.github.mockReset();
  localStorage.removeItem(createSourceTabStorageKey);
  resetComputerSourcesForTests();
  githubIssuesCache.clear();
  resetCreateFromSourceRequestForTests();
  createDrafts.clear();
  retainCreates(new Set());
  // What one test reads in Settings is another account's in the next.
  clearTeamStore();
  c = computer();
});
const machine = { hostId: HOST, pairing: "p", name: "studio", connected: true };
async function show(at = { active: true }) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  let gone = false;
  const leave = () => { if (!gone) act(() => root.unmount()); gone = true; parent.remove(); };
  onTestFinished(leave);
  const render = async (active: boolean) => {
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(CreateComputerPage, {
      account: "me", machine, active, projects: [{ id: "website", name: "Website", repoRoot: "/code/website", repoSlug: "website", addedAt: 1, originUrl: "git@github.com:acme/web.git" }], picker: null }))));
    await settle();
  };
  await render(at.active);
  return Object.assign(leave, { render });
}
const box = () => document.querySelector<HTMLElement & { editor: Editor }>("[role=textbox]")!;
const prompt = () => ({ value: box().editor.getText({ blockSeparator: "\n" }), disabled: !box().editor.isEditable });
const write = async (text: string) => { await act(async () => { box().editor.chain().selectAll().insertContent({ type: "text", text }).run(); }); };
const press = async (key: string, init: KeyboardEventInit = {}) => { await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); }); await settle(); };
/** It says nothing while it works. */
const create = () => document.querySelector<HTMLButtonElement>("[data-create-submit]")!;
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(element => element.textContent === text || element.getAttribute("aria-label") === text);
const click = async (text: string) => { const found = button(text); if (!found) throw new Error(`No ${text}`); await act(async () => found.click()); await settle(); };
const menu = async (label: string) => {
  await act(async () => { button(label)!.focus(); button(label)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  return [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
};
/** A row's name, without the letter of its icon. */
const nameOf = (item: Element) => item.querySelector(".truncate")?.textContent;
/** A closed menu hands the focus back a moment later, which would close the next one. */
const closed = (label: string) => vi.waitFor(async () => { await settle(); expect(document.activeElement).toBe(button(label)); });
/** The line under the box, as on Local's Create page. */
const line = () => document.querySelector("[role=status]")?.textContent ?? "";
const offered = () => document.querySelector("[role=status] button")?.textContent ?? "";
/** What a file says of itself comes as in every box, and so does what happens after the page. */
const notice = () => { const [text, more] = h.toast.error.mock.calls.at(-1) ?? []; return [text, (more as { action?: { label: string } } | undefined)?.action?.label]; };
const said = () => line().slice(0, line().length - offered().length);
const off = () => button("Create")!.getAttribute("aria-disabled") === "true";
/** Where the workspace begins, and what it merges into. */
const from = () => document.querySelector<HTMLButtonElement>("[data-create-source-trigger]"), into = () => document.querySelector<HTMLButtonElement>("[data-create-target-trigger]");
const open = async (menu: HTMLButtonElement | null) => { await act(async () => menu!.click()); await settle(); };
/** The rows of the open menu, without the tabs. */
const choices = () => [...document.querySelectorAll<HTMLElement>("[role=dialog] [role=tabpanel] button, [role=dialog] [role=option]")];
const choose = async (text: string) => {
  const row = choices().find(element => element.textContent!.includes(text));
  if (!row) throw new Error(`No ${text} among ${choices().map(element => element.textContent).join(", ")}`);
  await act(async () => row.click());
  await settle();
};
const begins = () => { const { agentId: _, ...rest } = c.calls.find(call => call.operation === "workspace.create")!.params; return rest; };
const chatKey = () => `remote:${HOST}:${WORKSPACE}:${(c.calls[1]!.params.chat as { chatId: string }).chatId}`;

it("makes the workspace and its chat, gives the first message to that chat's queue and opens it", async () => {
  await show();
  expect(button("Choose project")!.textContent).toBe("tools");
  const [, website] = await menu("Choose project");
  await act(async () => website!.click());
  expect(button("Choose project")!.textContent).toBe("Website");
  await write("Fix the menu");
  await click("Create");
  expect(c.calls.map(({ operation, destination, params }) => [operation, destination, params])).toMatchObject([
    ["workspace.create", { kind: "repository", repositoryId: "web" }, { agentId: "opencode" }], ["chats.upsert", { kind: "workspace", workspaceId: WORKSPACE }, { chat: { agentId: "opencode" } }]]);
  expect(c.saved).toMatchObject([{ do: "save", text: "Fix the menu" }]);
  expect(h.open).toHaveBeenCalledExactlyOnceWith(chatKey());
  expect(createDrafts.size()).toBe(0);
});

it("stays busy with its text until the new workspace is on screen", async () => {
  let opened!: () => void;
  h.open.mockImplementationOnce(() => new Promise<boolean>(resolve => { opened = () => resolve(true); }));
  await show();
  await write("Fix the menu");
  await click("Create");
  expect(c.saved).toHaveLength(1);
  expect([prompt().value, create().disabled]).toEqual(["Fix the menu", true]);
  await press("Enter");
  expect(c.sent()).toEqual(["workspace.create", "chats.upsert"]);
  opened();
  await settle();
  expect(createDrafts.size()).toBe(0);
});

it("sends the first message with the mode shown, and keeps it for the chat", async () => {
  await show();
  await click("Permission mode: Default").catch(async () => click([...document.querySelectorAll("button")].find(element => /default/i.test(element.getAttribute("aria-label") ?? ""))!.getAttribute("aria-label")!));
  await write("Plan it");
  await click("Create");
  expect(c.calls.at(-1)).toMatchObject({ operation: "AGENT_SET_MODE", params: { modeId: "plan" } });
  expect(c.saved).toMatchObject([{ text: "Plan it", modeId: "plan" }]);
});

it("starts in the mode it shows where nobody picked another", async () => {
  Object.assign(c.agents[1]!, { startModeId: "plan" });
  await show();
  expect([...document.querySelectorAll("button")].some(element => element.getAttribute("aria-label") === "Permission mode: Plan")).toBe(true);
  await write("Plan it");
  await click("Create");
  expect(c.calls.at(-1)).toMatchObject({ operation: "AGENT_SET_MODE", params: { modeId: "plan" } });
  expect(c.saved).toMatchObject([{ text: "Plan it", modeId: "plan" }]);
});

it("follows a lost answer up by its own id, never makes a second workspace, and keeps the text", async () => {
  c.answers["workspace.create"] = () => ({ ok: false, reason: "uncertain", operationId: "op-1" });
  await show();
  await write("Fix the menu");
  await click("Create");
  expect(c.bridge.checkStatus).toHaveBeenCalledExactlyOnceWith(HOST, "op-1");
  expect(line()).toContain("No answer came back. studio may have made the workspace.");
  expect(prompt().value).toBe("Fix the menu");
  expect([off(), !!button("Check again")]).toEqual([true, true]);
  await click("Create");
  expect(c.sent()).toEqual(["workspace.create"]);
  // What it said before is not true any more.
  await c.connect(false);
  expect(line()).toContain("Waiting for studio.");
  c.statuses.push({ ok: true, result: { state: "succeeded", result: { workspaceId: WORKSPACE } } });
  let answer!: () => void;
  const upsert = c.bridge.operate, held = new Promise<void>(resolve => { answer = resolve; });
  c.bridge.operate = async (...call) => { await held; return upsert(...call); };
  await c.connect(true);
  // It goes on by itself now: nothing here may throw away the workspace that exists.
  expect([line(), button("Start over")]).toEqual(["", undefined]);
  expect(create().disabled).toBe(true);
  answer();
  await settle();
  expect(c.sent()).toEqual(["workspace.create", "chats.upsert"]);
  expect(c.saved).toMatchObject([{ text: "Fix the menu" }]);
  expect(h.open).toHaveBeenCalledOnce();
  // Said once, where the person looks.
  expect([h.toast.error.mock.calls, h.toast.info.mock.calls]).toEqual([[], []]);
});

it("says that an answer is missing where the person is, when Create isn't on screen", async () => {
  c.answers["workspace.create"] = () => ({ ok: false, reason: "uncertain", operationId: "op-1" });
  const leave = await show();
  await click("Create");
  leave();
  await c.connect(false);
  expect(h.toast.info).toHaveBeenCalledExactlyOnceWith("Waiting for studio. It may have made the workspace.", expect.anything());
});

it("sends the same create again only when asked, once the computer says it never came", async () => {
  const made = c.answers["workspace.create"]!;
  c.answers["workspace.create"] = () => ({ ok: false, reason: "uncertain", operationId: "op-1" });
  c.statuses.push({ ok: true, result: { state: "unconfirmed" } });
  await show();
  await click("Create");
  expect(line()).toContain("studio never got this.");
  expect(c.bridge.retry).not.toHaveBeenCalled();
  c.answers["workspace.create"] = made;
  await click("Try again");
  expect(c.bridge.retry).toHaveBeenCalledExactlyOnceWith(HOST, "op-1");
  expect(c.sent()).toEqual(["workspace.create", "chats.upsert"]);
});

it("says why the computer refused and keeps the text for another try", async () => {
  const made = c.answers["workspace.create"]!;
  c.answers["workspace.create"] = () => ({ ok: false, reason: "failed", operationId: "op-1", error: { code: "workspace-limit" } });
  await show();
  await write("Fix the menu");
  const again = vi.spyOn(c.bridge.agentLists, "refresh");
  await click("Create");
  expect(said()).toContain("You have reached the number of workspaces");
  expect(prompt().value).toBe("Fix the menu");
  // What refused it may have changed its agents too.
  expect(again.mock.calls).toEqual([[HOST]]);
  c.answers["workspace.create"] = made;
  await click("Create");
  expect(c.saved).toMatchObject([{ text: "Fix the menu" }]);
});

it("never stays silent: whatever comes back stands under the box with the text still in it, and Create goes on from there", async () => {
  const SPACE = "There is no space left on studio. Make some room there, then try again.";
  const failed = (code: string) => () => ({ ok: false, reason: "failed", operationId: "op-1", error: { code } });
  const nothing = /didn’t work|may have made the workspace|No answer|never got this/;
  const cases: Array<[operation: string, answer: () => RemoteCallResult, says: string | RegExp]> = [
    ["workspace.create", failed("no-space"), SPACE], ["workspace.create", failed("something-new"), "That didn’t work. Try again."],
    ["workspace.create", () => ({ ok: false, reason: "something-newer", started: false }), "That didn’t work. Try again."],
    ["workspace.create", () => ({ ok: false, reason: "failed", operationId: "op-1" }), nothing], ["workspace.create", () => { throw new Error("gone"); }, nothing],
    ["workspace.create", () => ({ ok: true, operationId: "op-1", result: {} }), nothing], ["chats.upsert", failed("no-space"), SPACE], ["chats.upsert", failed("something-new"), "That didn’t work. Try again."],
  ];
  for (const [operation, answer, says] of cases) {
    c = computer();
    retainCreates(new Set());
    const works = c.answers[operation]!;
    c.answers[operation] = answer;
    const leave = await show();
    await write("Fix the menu");
    await click("Create");
    expect([said(), prompt().value, button("Create")!.getAttribute("aria-busy") ?? "false"]).toEqual([typeof says === "string" ? says : expect.stringMatching(says), "Fix the menu", "false"]);
    expect([h.toast.error.mock.calls, h.toast.info.mock.calls]).toEqual([[], []]);
    if (typeof says === "string") {
      c.answers[operation] = works;
      await click("Create");
      expect([c.saved, line()]).toMatchObject([[{ text: "Fix the menu" }], ""]);
    }
    leave();
    createDrafts.delete({ account: "me", hostId: HOST, repositoryId: "tools" });
  }
});

it("says why a create was refused where the person is, when they went on meanwhile", async () => {
  let answer!: (result: RemoteCallResult) => void;
  c.bridge.operate = () => new Promise(resolve => { answer = resolve; });
  const leave = await show();
  await write("Fix the menu");
  await click("Create");
  leave();
  answer({ ok: false, reason: "failed", operationId: "op-1", error: { code: "no-space" } });
  await settle();
  expect(h.toast.error).toHaveBeenCalledExactlyOnceWith("There is no space left on studio. Make some room there, then try again.", expect.anything());
  // It's still there when they come back.
  await show();
  expect([said(), prompt().value, off()]).toEqual(["There is no space left on studio. Make some room there, then try again.", "Fix the menu", false]);
});

it("doesn't ask for a sign-in when an agent couldn't be checked, looks again when asked, and says what is in the way", async () => {
  const unchecked = agent("opencode", { signIn: "unverified", unavailable: ["unverified"] }), missing = agent("codex", { runtime: null, signIn: "unavailable", unavailable: ["not-installed"] });
  c.agents.splice(0, c.agents.length, unchecked as never, missing as never);
  const asked: unknown[] = [];
  let full = true;
  c.bridge.agents = (async (_host: string, params: unknown) => {
    asked.push(params);
    if (full) throw new RemoteRefusedError("no-space");
    c.agents.splice(0, c.agents.length, agent("opencode") as never);
    return { agents: c.agents, checkedAt: 2 };
  }) as never;
  h.page = vi.fn();
  onTestFinished(() => { h.page = undefined; });
  await show();
  await write("Fix the menu");
  expect([said(), offered(), off()]).toEqual(["Couldn’t check OpenCode on studio.", "Retry", true]);
  await click("Retry");
  expect([asked, said(), offered(), off()]).toEqual([[{ refresh: true }], "There is no space left on studio. Make some room there, then try again.", "Retry", true]);
  full = false;
  await click("Retry");
  expect([line(), off()]).toEqual(["", false]);
  await click("Create");
  expect(c.saved).toMatchObject([{ text: "Fix the menu" }]);
});

it("asks for the agents when it is shown and when somebody comes back to the window, not while another tab is in front", async () => {
  const refresh = vi.fn(async () => {}), listeners = new Set<() => void>();
  let list = { agents: [agent("opencode", { signIn: "signed-out", unavailable: ["signed-out"] })], checkedAt: 1 };
  Object.assign(c.bridge.agentLists, { refresh, view: () => list, subscribe: (_host: string, listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } });
  const leave = await show();
  expect([refresh.mock.calls, said()]).toEqual([[[HOST]], "Sign in an agent on studio first."]);
  refresh.mockImplementationOnce(async () => { list = { agents: [agent("opencode") as never], checkedAt: 2 }; for (const listener of listeners) listener(); });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await settle();
  expect([refresh.mock.calls.length, line(), off()]).toEqual([2, "", false]);
  leave();
  window.dispatchEvent(new Event("focus"));
  await show({ active: false });
  window.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("is busy from the press on, not only once the computer has answered", async () => {
  let answer!: () => void;
  const agents = c.bridge.agents;
  Object.assign(c.bridge, { agents: async (...given: Parameters<typeof agents>) => { await new Promise<void>(resolve => { answer = resolve; }); return agents(...given); } });
  await show();
  await write("Fix the menu");
  await click("Create");
  const submit = document.querySelector<HTMLButtonElement>("[data-create-submit]")!;
  expect([submit.disabled, submit.textContent, c.calls]).toEqual([true, "", []]);
  answer();
  await settle();
  expect(c.sent()).toEqual(["workspace.create", "chats.upsert"]);
});

it("isn't busy for good when somebody leaves it while it asks for the agents", async () => {
  const answers: (() => void)[] = [], list = c.bridge.agentLists.view(), submit = () => document.querySelector<HTMLButtonElement>("button[type=submit], [data-create-submit]")!;
  let known = false;
  Object.assign(c.bridge.agentLists, { view: () => known ? list : undefined, refresh: () => new Promise<void>(resolve => { answers.push(resolve); }) });
  const { render } = await show();
  await write("Fix the menu");
  await click("Create");
  expect(submit().disabled).toBe(true);
  await render(false);
  known = true;
  for (const answer of answers) answer();
  await settle();
  await render(true);
  expect([submit().disabled, prompt().value, c.calls]).toEqual([false, "Fix the menu", []]);
});

it("goes on with the workspace it has when only the chat was refused", async () => {
  const made = c.answers["chats.upsert"]!;
  c.answers["chats.upsert"] = () => ({ ok: false, reason: "isolation-unavailable", started: false });
  await show();
  await write("Fix the menu");
  await click("Create");
  expect(said()).toContain("Only people this computer’s administrator trusts");
  expect([prompt().value, offered(), off()]).toEqual(["Fix the menu", "Open workspace", false]);
  c.answers["chats.upsert"] = made;
  await write("Fix the menu and the tab");
  await click("Create");
  expect(c.sent()).toEqual(["workspace.create", "chats.upsert", "chats.upsert"]);
  expect(c.saved).toMatchObject([{ text: "Fix the menu and the tab" }]);
});

it("gives the message to the agent, model and mode on screen when it tries again", async () => {
  c.agents.push(agent("codex", { models: [{ id: "deep", name: "Deep" }], permissionModes: [{ id: "auto", name: "Auto" }] }));
  const made = c.answers["chats.upsert"]!;
  c.answers["chats.upsert"] = () => ({ ok: false, reason: "failed", operationId: "op-2", error: { code: "agent-unavailable" } });
  await show();
  await write("Fix the menu");
  await click("Create");
  expect(said()).toBe("That agent can’t start on studio now.");
  c.answers["chats.upsert"] = made;
  await click("Model: OpenCode, Default model");
  await act(async () => document.querySelector<HTMLElement>('[data-model-key="codex:deep"]')!.click());
  await settle();
  await click("Create");
  expect(c.sent().filter(operation => operation !== "AGENT_SET_MODEL")).toEqual(["workspace.create", "chats.upsert", "chats.upsert"]);
  expect(c.calls.filter(call => call.operation === "chats.upsert").at(-1)!.params.chat).toMatchObject({ agentId: "codex" });
  expect(c.saved).toMatchObject([{ text: "Fix the menu", modelId: "deep" }]);
});

it("reads the agents again when Create is pressed without them, and says so when it can't", async () => {
  const { agentLists } = c.bridge, listed = agentLists.view;
  agentLists.view = () => undefined as never;
  await show();
  await write("Fix the menu");
  await click("Create");
  expect(said()).not.toBe("");
  expect([c.sent(), prompt().value]).toEqual([[], "Fix the menu"]);
  agentLists.refresh = async () => { agentLists.view = listed; };
  await click("Create");
  expect(c.sent()).toEqual(["workspace.create", "chats.upsert"]);
  expect(c.saved).toMatchObject([{ text: "Fix the menu" }]);
});

it("puts the message in the chat's box when this device can't keep it, or it isn't to be sent", async () => {
  await show();
  await write("Fix the menu");
  c.bridge.queues.act.mockRejectedValueOnce(new Error("storage-locked"));
  await click("Create");
  expect(c.bridge.queues.drafts.get(chatKey())).toEqual({ text: "Fix the menu" });
  await write("Later");
  await press("Enter", { altKey: true });
  expect(c.bridge.queues.drafts.get(`remote:${HOST}:${WORKSPACE}:${(c.calls.at(-1)!.params.chat as { chatId: string }).chatId}`)).toEqual({ text: "Later" });
  expect(c.saved).toEqual([]);
});

it("finishes while the person is elsewhere, without moving them", async () => {
  let answer!: (result: RemoteCallResult) => void;
  const operate = c.bridge.operate;
  c.bridge.operate = async (destination, operation, params) => {
    if (operation === "workspace.create") await new Promise(resolve => { answer = resolve as never; });
    return operate(destination, operation, params);
  };
  const leave = await show();
  await write("Fix the menu");
  await click("Create");
  leave();
  answer({ ok: true });
  await settle();
  expect(c.saved).toHaveLength(1);
  expect(h.open).not.toHaveBeenCalled();
  expect(h.toast.success).toHaveBeenCalledExactlyOnceWith("Workspace created on studio", expect.anything());
});

it("greys out what the computer can't do, with why", async () => {
  c.host.grant.repositories.web = ["read", "create-workspace"];
  c.host.grant.repositories.hidden = ["read"];
  await show();
  const repositories = await menu("Choose project");
  // In one without agents an empty workspace can still be made.
  expect(repositories.map(item => [nameOf(item), item.getAttribute("aria-disabled")])).toEqual([["tools", null], ["Website", null]]);
  await act(async () => repositories[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await closed("Choose project");
  await click("Model: OpenCode, Default model");
  const rows = [...document.querySelectorAll<HTMLElement>("[data-model-key]")];
  expect(rows.map(row => [row.dataset.modelKey, row.hasAttribute("data-model-unavailable")])).toEqual([["claude:", true], ["opencode:", false], ["opencode:fast", false]]);
  expect(rows[0]!.querySelector("[title]")!.getAttribute("title")).toBe("Not signed in there");
  // This Mac's own favorites and Settings have no part in it.
  expect(document.querySelector("[data-model-favorite], [data-model-picker-footer]")).toBeNull();
  await act(async () => rows[2]!.click());
  expect(button("Model: OpenCode, Fast")).toBeDefined();
  // No workspace of it can answer for its branches yet.
  expect([from()!.textContent, from()!.getAttribute("aria-disabled")]).toEqual(["Default branch", "true"]);
  await open(from());
  await act(async () => requestCreateFromSource(null));
  await settle();
  expect(document.querySelector("[aria-label='Create from source'][role=dialog]")).toBeNull();
});

it("keeps the repository, model and mode picked when the person comes back to it", async () => {
  const leave = await show();
  const [, website] = await menu("Choose project");
  await act(async () => website!.click());
  await closed("Choose project");
  await click("Model: OpenCode, Default model");
  await act(async () => document.querySelector<HTMLElement>('[data-model-key="opencode:fast"]')!.click());
  await click([...document.querySelectorAll("button")].find(element => /default/i.test(element.getAttribute("aria-label") ?? ""))!.getAttribute("aria-label")!);
  await write("Plan it");
  leave();
  await show();
  expect([button("Choose project")!.textContent, !!button("Model: OpenCode, Fast"), prompt().value]).toEqual(["Website", true, "Plan it"]);
  await click("Create");
  expect(c.saved).toMatchObject([{ text: "Plan it", modeId: "plan", modelId: "fast" }]);
});

const withCodex = () => {
  onTestFinished(() => { createDrafts.clear(); localStorage.clear(); });
  c.agents.push(agent("codex", { models: [{ id: "deep", name: "Deep", efforts: ["low", "high"], speeds: ["fast"] }], permissionModes: [{ id: "auto", name: "Auto" }, { id: "bypass", name: "Bypass" }] }));
};
const pickDeep = async () => {
  await click("Model: OpenCode, Default model");
  await act(async () => document.querySelector<HTMLElement>('[data-model-key="codex:deep"]')!.click());
  await click("Model: Codex, Deep High");
  await act(async () => document.querySelector<HTMLElement>("[data-model-fast-switch]")!.click());
};
/** The app starts again: what was picked is gone, and what is on the disk is left. */
const appEnds = () => { createDrafts.flush(); retainCreates(new Set()); };

it("keeps the model picked with a text after the app's end, without its mode, until the workspace is made", async () => {
  withCodex();
  const leave = await show();
  await pickDeep();
  await write("Plan it");
  await click([...document.querySelectorAll("button")].find(element => /auto/i.test(element.getAttribute("aria-label") ?? ""))!.getAttribute("aria-label")!);
  leave();
  appEnds();
  expect(localStorage.getItem("zeros:remote-create-drafts:v1")).not.toContain("bypass");
  expect(new RemoteCreateDrafts(localStorage).all()).toEqual([{ text: "Plan it", choice: { agent: "codex", modelId: "deep", effort: "high", speed: "fast" } }]);
  const again = await show();
  expect(button("Model: Codex, Deep High Fast")).toBeDefined();
  await click("Create");
  expect(c.saved).toMatchObject([{ text: "Plan it", modelId: "deep", effort: "high", speed: "fast" }]);
  expect(c.saved).not.toMatchObject([{ modeId: "bypass" }]);
  again();
  await show();
  expect([!!button("Model: OpenCode, Default model"), prompt().value]).toEqual([true, ""]);
});

it("goes to the default when the agent of a kept text can't start any more, or its model is gone", async () => {
  withCodex();
  const leave = await show();
  await pickDeep();
  await write("Plan it");
  leave();
  appEnds();
  const codex = c.agents.at(-1)!;
  for (const now of [{ ...codex, signIn: "signed-out" }, { ...codex, models: [{ id: "new", name: "New" }] }]) {
    c.agents[c.agents.length - 1] = now;
    const away = await show();
    expect([!!button("Model: OpenCode, Default model"), prompt().value]).toEqual([true, "Plan it"]);
    away();
  }
});

it("creates with a model's effort and Fast as they are on the button", async () => {
  c.agents.push(agent("codex", { models: [{ id: "deep", name: "Deep", efforts: ["low", "high"], speeds: ["fast"] }], permissionModes: [{ id: "auto", name: "Auto" }] }));
  const leave = await show();
  await click("Model: OpenCode, Default model");
  await act(async () => document.querySelector<HTMLElement>('[data-model-key="codex:deep"]')!.click());
  await click("Model: Codex, Deep High");
  await act(async () => document.querySelector<HTMLElement>("[data-model-fast-switch]")!.click());
  await write("Plan it");
  leave();
  await show();
  expect(button("Model: Codex, Deep High Fast")).toBeDefined();
  await click("Create");
  expect(c.calls.filter(call => call.operation === "AGENT_SET_MODEL").map(call => call.params)).toEqual([{ chatId: expect.any(String), modelId: "deep", effort: "high", speed: "fast" }]);
  expect(c.saved).toEqual([{ do: "save", operationId: expect.any(String), text: "Plan it", modeId: null, modelId: "deep", effort: "high", speed: "fast" }]);
});

it("creates with the person's own agent and model, until they pick another", async () => {
  c.agents.push(agent("codex", { models: [{ id: "gpt-6.1-sol", name: "Sol", efforts: ["low", "high"], speeds: ["fast"] }] }));
  setDefaultAgentId("codex");
  setModelPreference("codex", "gpt-6.1-sol", { effort: "low", fast: true });
  onTestFinished(() => localStorage.clear());
  await show();
  expect(button("Model: Codex, Sol Low Fast")).toBeDefined();
  // As changed in a chat meanwhile.
  await act(async () => setModelPreference("codex", "gpt-6.1-sol", { effort: "high", fast: false }));
  expect(button("Model: Codex, Sol High")).toBeDefined();
  await write("Plan it");
  await click("Create");
  expect(c.saved).toEqual([{ do: "save", operationId: expect.any(String), text: "Plan it", modeId: null, modelId: "gpt-6.1-sol", effort: "high" }]);
});

it("forgets what one account typed only when that account forgets the computer", () => {
  const typed = (account: string) => ({ account, hostId: HOST, repositoryId: "web" });
  const texts = () => ["ann", "ben"].map(account => createDrafts.get(typed(account))?.text);
  const studio = [{ hostId: HOST }];
  forgetTyped("ann", studio);
  createDrafts.set(typed("ann"), { text: "Ann's plan" });
  // Ann signs out and Ben, who has no computer, signs in: with or without a word from main between.
  forgetTyped("ann", null);
  forgetTyped("ben", []);
  forgetTyped("ann", studio);
  forgetTyped("ben", []);
  expect(texts()).toEqual(["Ann's plan", undefined]);
  // Main's list for Ben can come while this window still knows Ann.
  forgetTyped("ann", null);
  forgetTyped("ann", []);
  expect(texts()).toEqual(["Ann's plan", undefined]);
  createDrafts.set(typed("ben"), { text: "Ben's plan" });
  forgetTyped("ann", studio);
  forgetTyped("ann", []);
  expect(texts()).toEqual([undefined, "Ben's plan"]);
  createDrafts.clear();
});

it("creates nothing while the computer is offline", async () => {
  await show();
  await write("Fix the menu");
  await c.connect(false);
  expect(off()).toBe(true);
  await press("Enter");
  expect(line()).toContain("studio is offline.");
  await c.connect(false, true);
  expect([off(), line()?.includes("Paused by Zeros."), line()?.includes("offline")]).toEqual([true, true, false]);
  expect(c.calls).toEqual([]);
  expect(prompt().value).toBe("Fix the menu");
});

const UPDATING = "studio is updating. You can create here again in a moment.", OFFLINE = "studio is offline. Connect it in Settings, Machines.";
const newer: HostUpdate = { version: "0.4.1", available: "0.4.2", state: "updating" };
/** Somebody reads in Settings what the computer says of its own update, and goes on to Create. */
async function seenInSettings(state: HostUpdate["state"], { meanwhile, on = machine }: { meanwhile?: () => Promise<void>; on?: typeof machine } = {}) {
  c.bridge.hostUpdate.show.mockResolvedValue({ ...newer, state });
  const parent = document.createElement("div"), root = createRoot(parent);
  document.body.appendChild(parent);
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(MachineUpdate, { machine: on, computer: on.name, surfaceActive: true }))));
  await settle();
  await meanwhile?.();
  act(() => root.unmount());
  parent.remove();
}
/** An app that was left connected connects again by itself. */
const left = () => c.change({ reconnects: true });
/** The clocks of the page go on by themselves, and jump when a test says so. */
const clocks = () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true }); onTestFinished(() => { vi.useRealTimers(); }); };

it.each(["waiting", "updating"] as const)("says that a computer last seen %s is updating, and goes on by itself with what was typed", async state => {
  await left();
  await seenInSettings(state);
  await show();
  await write("Fix the menu");
  expect(line()).toBe("");
  await c.connect(false);
  expect([line(), off()]).toEqual([UPDATING, true]);
  await press("Enter");
  expect(c.calls).toEqual([]);
  await c.connect(true);
  expect([line(), off(), prompt()]).toEqual(["", false, { value: "Fix the menu", disabled: false }]);
  // It has come back since, so what it said before says nothing about the next time.
  await c.connect(false);
  expect([line(), prompt().value]).toEqual([OFFLINE, "Fix the menu"]);
});

it("says so too when Create is opened only after the connection ended, and asks that computer nothing", async () => {
  await left();
  await seenInSettings("updating");
  await c.connect(false);
  c.bridge.hostUpdate.show.mockClear();
  await show();
  expect(line()).toBe(UPDATING);
  expect(c.bridge.hostUpdate.show).not.toHaveBeenCalled();
});

it("says offline again three minutes after the connection ended", async () => {
  clocks();
  await left();
  await seenInSettings("updating");
  await c.connect(false);
  await show();
  await act(async () => { await vi.advanceTimersByTimeAsync(170_000); });
  expect(line()).toBe(UPDATING);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect([line(), off()]).toEqual([OFFLINE, true]);
});

it("says offline where nothing was being updated when the connection ended", async () => {
  await left();
  await seenInSettings("idle");
  await show();
  await c.connect(false);
  expect(line()).toBe(OFFLINE);
});

it("says offline once an update was taken back, even if its next answer never came", async () => {
  await left();
  await seenInSettings("waiting", { meanwhile: async () => {
    c.bridge.hostUpdate.show.mockRejectedValue(new Error("offline"));
    await click("Cancel: Zeros");
  } });
  expect(c.bridge.hostUpdate.cancel).toHaveBeenCalledOnce();
  await c.connect(false);
  await show();
  expect(line()).toBe(OFFLINE);
});

it("says offline for a computer that somebody disconnects while its update waits", async () => {
  await left();
  await seenInSettings("waiting");
  await show();
  await c.change({ connected: false, reconnects: undefined });
  expect(line()).toBe(OFFLINE);
});

it("says offline once somebody disconnects a computer that is away for its update", async () => {
  await left();
  await seenInSettings("updating");
  await show();
  await c.connect(false);
  expect(line()).toBe(UPDATING);
  await c.change({ reconnects: undefined });
  expect(line()).toBe(OFFLINE);
});

it("names a pause and a removal before an update", async () => {
  await left();
  await seenInSettings("updating");
  await show();
  await c.connect(false, true);
  expect(line()).toBe("Paused by Zeros.");
  await c.change({ paused: undefined, takenOff: true });
  expect(line()).toBe("studio isn’t added on this Mac any more. Add it again in Settings, Machines.");
});

it.each<[string, () => unknown]>([
  ["another account", () => act(async () => clearTeamStore())],
  ["another pairing of it", () => c.change({ pairing: "other" })],
])("knows nothing of it any more after %s", async (_, change) => {
  await left();
  await seenInSettings("updating");
  await change();
  await c.connect(false);
  await show();
  expect(line()).toBe(OFFLINE);
});

it("knows nothing of it for another account that opens Create while it is away", async () => {
  await left();
  await seenInSettings("updating");
  await c.connect(false);
  clearTeamStore();
  await show();
  expect(line()).toBe(OFFLINE);
});

it("says offline for another organization's computer while this one updates", async () => {
  await left();
  await seenInSettings("updating", { on: { ...machine, hostId: OTHER, name: "office" } });
  await show();
  await c.connect(false);
  expect(line()).toBe(OFFLINE);
});

it("names the chat from its first message as this Mac does when no service can, so its computer names the workspace after it", async () => {
  await show();
  await write("Fix the login redirect, see https://example.test/?token=secret");
  await click("Create");
  expect(c.calls[1]!.params.chat).toMatchObject({ title: "Fix the login redirect, see" });
  // The list was read before the chat had a name.
  expect(c.bridge.rows.refresh).toHaveBeenCalledExactlyOnceWith(HOST);
  await click("Create");
  expect(c.calls.filter(call => call.operation === "chats.upsert")[1]!.params.chat).not.toHaveProperty("title");
});

it("names a repository by this person's project only through its GitHub name", () => {
  const named = (github: string | null) => remoteRepositories({ grant: { repositories: { web: EVERYTHING } } as never, repositoryLabels: {} },
    [{ key: "k", github, repository: { repositoryId: "web", name: "their-web" } }], [{ name: "Website", originUrl: "https://github.com/acme/web" }, { name: "their-web", originUrl: null }] as never)[0]!.name;
  expect([named("acme/web"), named("acme/other"), named(null)]).toEqual(["Website", "their-web", "their-web"]);
});

const FILES = ["read", "edit", "create-workspace", "commit-local"];

it("makes an empty workspace for somebody who may run no agent there, and opens its files", async () => {
  c.host.grant.repositories = { web: FILES };
  await show();
  expect(line()).toBe("You can’t run agents on studio. Create opens an empty workspace.");
  expect([prompt().disabled, document.querySelector("[data-placeholder]"), prompt().value, off()]).toEqual([true, null, "", false]);
  // Enter works at once, as the button says.
  expect(document.activeElement).toBe(button("Create"));
  expect(button("Model")!.disabled || button("Model")!.getAttribute("aria-disabled") === "true").toBe(true);
  await click("Create");
  expect(c.calls).toMatchObject([{ operation: "workspace.create", destination: { kind: "repository", repositoryId: "web" }, params: {} }]);
  expect(c.calls[0]!.params).not.toHaveProperty("agentId");
  expect(h.open).toHaveBeenCalledExactlyOnceWith(`remote://${HOST}/${WORKSPACE}`);
  expect([c.saved, h.toast.error.mock.calls]).toEqual([[], []]);
});

it("says what would let an agent start there: signing one in, else installing one", async () => {
  const cases: Array<[ReturnType<typeof agent>[], string]> = [
    [[agent("claude", { signIn: "signed-out" }), agent("opencode", { runtime: null, unavailable: ["not-installed"] })], "Sign in an agent on studio first."],
    [[agent("claude", { runtime: null, unavailable: ["not-installed"] }), agent("opencode", { allowed: false })], "Install an agent on studio first."],
    [[agent("claude", { allowed: false }), agent("opencode", { unavailable: ["unsupported-platform"] })], "No agent can start on studio now."],
  ];
  for (const [agents, said] of cases) {
    c.agents.splice(0, c.agents.length, ...agents as never[]);
    const leave = await show();
    expect([line(), off()]).toEqual([said, true]);
    leave();
  }
});

it("takes an agent whose program is still to come only when it is chosen, or no other can start", async () => {
  const comes = agent("claude", { runtime: null, signIn: "unavailable", unavailable: ["not-installed"], coming: {} });
  c.agents.splice(0, c.agents.length, comes, agent("opencode") as never);
  let leave = await show();
  expect([!!button("Model: OpenCode, Default model"), line()]).toEqual([true, ""]);
  leave();
  c.agents.splice(0, c.agents.length, comes as never);
  leave = await show();
  expect([!!button("Model: Claude, Default model"), line()]).toEqual([true, ""]);
  leave();
});

it("leads whoever may sign an agent in to that computer's page, and sends a member to its administrator", async () => {
  c.agents.splice(0, c.agents.length, agent("claude", { signIn: "signed-out" }) as never);
  onTestFinished(() => { h.page = undefined; });
  h.page = vi.fn();
  const leave = await show();
  await click("Open Settings");
  expect(h.page).toHaveBeenCalledOnce();
  leave();
  h.page = undefined;
  Object.assign(c.host, { organizationId: "org" });
  await show();
  expect([line(), off()]).toEqual(["No agent is ready on studio. Ask its administrator.", true]);
});

it("doesn't say that no agent can start to somebody who may start none", async () => {
  c.host.grant.repositories = { web: FILES };
  c.agents.length = 0;
  await show();
  expect(line()).toBe("You can’t run agents on studio. Create opens an empty workspace.");
  expect(off()).toBe(false);
});

it("starts in a repository with agents, and keeps what was typed there when another one has none", async () => {
  c.host.grant.repositories = { archive: FILES, web: EVERYTHING };
  await show();
  expect(button("Choose project")!.textContent).toBe("Website");
  await write("Fix the menu");
  const archive = (await menu("Choose project")).find(item => nameOf(item) === "archive")!;
  await act(async () => archive.click());
  await closed("Choose project");
  expect([prompt().value, prompt().disabled]).toEqual(["", true]);
  const website = (await menu("Choose project")).find(item => nameOf(item) === "Website")!;
  await act(async () => website.click());
  expect([prompt().value, prompt().disabled, line()]).toEqual(["Fix the menu", false, ""]);
});

it("says why an empty workspace was refused", async () => {
  c.host.grant.repositories = { web: FILES };
  c.answers["workspace.create"] = () => ({ ok: false, reason: "failed", operationId: "op-1", error: { code: "workspace-limit" } });
  await show();
  await click("Create");
  expect(said()).toContain("You have reached the number of workspaces");
  expect(off()).toBe(false);
});

it("goes through a computer's modes in the order of this Mac", async () => {
  // As a computer lists them.
  const permissionModes = [["default", "Manual"], ["plan", "Plan"], ["accept-edits", "Accept Edits"], ["auto", "Auto"], ["bypass", "Bypass"]].map(([id, name]) => ({ id, name }));
  c.agents[0] = agent("claude", { models: [{ id: "claude-sonnet-5", name: "Claude Sonnet 5" }], permissionModes });
  await show();
  const mode = () => [...document.querySelectorAll("button")].map(element => element.getAttribute("aria-label")).find(label => label?.startsWith("Permission mode: "))!, seen = [mode()];
  for (let n = 0; n < 5; n++) { await click(mode()); seen.push(mode()); }
  expect(seen.map(label => label.slice(17))).toEqual(["Manual", "Accept Edits", "Plan", "Auto", "Bypass", "Manual"]);
});

it("has the caret behind what is there when Create opens, and hands over what was typed before", async () => {
  createDrafts.set({ account: "me", hostId: HOST, repositoryId: null }, { text: "Fix the menu" });
  const { render } = await show({ active: false });
  expect(prompt().disabled).toBe(true);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "!", bubbles: true, cancelable: true }));
  await render(true);
  expect([document.activeElement, prompt().value, createDrafts.get({ account: "me", hostId: HOST, repositoryId: "tools" })?.text]).toEqual([box(), "Fix the menu!", "Fix the menu!"]);
});

it("creates on ⌘Enter with either send key, and adds a line on Enter where that doesn't send", async () => {
  setSendKey("mod-enter");
  onTestFinished(() => setSendKey("enter"));
  await show();
  const create = () => document.querySelector<HTMLElement>("[data-create-submit]")!;
  await write("One");
  await press("Enter");
  expect([prompt().value, c.sent(), create().textContent]).toEqual(["One\n", [], "CreateCtrl ↵"]);
  await act(async () => setSendKey("enter"));
  expect(create().textContent).toBe("Create");
  await press("Enter", { ctrlKey: true });
  expect(c.sent()).toContain("workspace.create");
});

it("keeps several lines, and nothing of what is only spaces", async () => {
  const leave = await show();
  await write("Fix the menu");
  await press("Enter", { shiftKey: true });
  await act(async () => { box().editor.commands.insertContent({ type: "text", text: "And its test" }); });
  leave();
  await show();
  expect(prompt().value).toBe("Fix the menu\nAnd its test");
  await write("  ");
  expect([prompt().value, createDrafts.get({ account: "me", hostId: HOST, repositoryId: "tools" })]).toEqual(["  ", undefined]);
});

it("takes what is typed along to another repository, unless something waits there already", async () => {
  await show();
  const go = async (name: string) => {
    const item = (await menu("Choose project")).find(row => nameOf(row) === name)!;
    await act(async () => item.click());
    await closed("Choose project");
  };
  await write("Fix the menu");
  await go("Website");
  expect(prompt().value).toBe("Fix the menu");
  createDrafts.set({ account: "me", hostId: HOST, repositoryId: "tools" }, { text: "Sharpen them" });
  await go("tools");
  expect(prompt().value).toBe("Sharpen them");
  await go("Website");
  expect(prompt().value).toBe("Fix the menu");
});

const at = (repositoryId: string | null) => createDrafts.get({ account: "me", hostId: HOST, repositoryId })?.text;
/** The computer's owner takes a project away while its words stand in the box. */
async function chooseProject(name: string) {
  const item = (await menu("Choose project")).find(row => nameOf(row) === name)!;
  await act(async () => item.click());
  await closed("Choose project");
}
async function onTools(...left: string[]) {
  createDrafts.clear();
  c.host.grant.repositories = { tools: EVERYTHING, web: EVERYTHING, ...(left.includes("api") && { api: EVERYTHING }) };
  const page = await show();
  await chooseProject("tools");
  await write("Plan it");
  c.host.grant.repositories = Object.fromEntries(left.map(id => [id, EVERYTHING]));
  return page;
}

it("takes the words along when their project is taken away, after a text that waits in the next one", async () => {
  const leave = await onTools("web");
  await c.connect(true);
  expect([prompt().value, at("web"), at("tools")]).toEqual(["Plan it", "Plan it", undefined]);
  leave();
  await onTools("web");
  createDrafts.set({ account: "me", hostId: HOST, repositoryId: "web" }, { text: "Fix the menu" });
  await c.connect(true);
  expect([prompt().value, at("web"), at("tools")]).toEqual(["Fix the menu\n\nPlan it", "Fix the menu\n\nPlan it", undefined]);
});

it("keeps the words on screen until another project is chosen where several are left", async () => {
  await onTools("web", "api");
  await c.connect(true);
  expect([prompt().value, at("tools")]).toEqual(["Plan it", undefined]);
  await chooseProject("api");
  expect([prompt().value, at("api"), at(null)]).toEqual(["Plan it", "Plan it", undefined]);
});

it("keeps an unassigned draft until the destination is empty", async () => {
  createDrafts.set({ account: "me", hostId: HOST, repositoryId: null }, { text: "Plan it" });
  createDrafts.set({ account: "me", hostId: HOST, repositoryId: "tools" }, { text: "Sharpen them" });
  await show();
  expect([prompt().value, at("tools"), at(null)]).toEqual(["Sharpen them", "Sharpen them", "Plan it"]);
  await act(async () => { box().editor.commands.clearContent(true); });
  expect([prompt().value, at("tools"), at(null)]).toEqual(["Plan it", "Plan it", undefined]);
});

it.each([true, false])("keeps an unassigned text separate from a removed repository (needs a choice: %s)", async choose => {
  const leave = await onTools("web", ...(choose ? ["api"] : []));
  leave();
  createDrafts.set({ account: "me", hostId: HOST, repositoryId: null }, { text: "Waiting" });
  const marked = () => createDrafts.hasDraft("me", host => host === HOST);
  await show();
  expect([prompt().value, at(null), marked()]).toEqual(["Plan it", "Waiting", true]);
  if (choose) await chooseProject("api");
  await act(async () => { box().editor.commands.clearContent(true); });
  expect([prompt().value, at(null), marked()]).toEqual(["Waiting", undefined, true]);
  await act(async () => { box().editor.commands.clearContent(true); });
  expect([prompt().value, marked()]).toEqual(["", false]);
});

it("returns to the last text after a restart even when its repository comes second", async () => {
  const leave = await onTools("web", "tools", "api");
  leave();
  appEnds();
  await show();
  expect(prompt().value).toBe("Plan it");
});

it("recovers a removed repository's other text without touching a second computer", async () => {
  const other = { account: "me", hostId: "other", repositoryId: "gone" };
  const leave = await onTools("web", "tools");
  leave();
  createDrafts.set(other, { text: "Elsewhere" });
  createDrafts.set({ ...other, hostId: HOST }, { text: "Still here" });
  createDrafts.set({ ...other, hostId: HOST, repositoryId: "gone-too" }, { text: "Next" });
  await show();
  expect(prompt().value).toBe("Plan it");
  for (const words of ["Still here", "Next", ""]) {
    await act(async () => { box().editor.commands.clearContent(true); });
    expect(prompt().value).toBe(words);
  }
  expect(createDrafts.get(other)?.text).toBe("Elsewhere");
  expect([at("gone"), at("gone-too")]).toEqual([undefined, undefined]);
});

it("takes the words along when their project was taken away while Create was closed", async () => {
  const leave = await onTools("web");
  leave();
  await show();
  expect([prompt().value, at("web"), at("tools")]).toEqual(["Plan it", "Plan it", undefined]);
});

it("moves no words of a message that is on its way", async () => {
  await onTools("web");
  c.host.grant.repositories = { tools: EVERYTHING, web: EVERYTHING };
  c.answers["workspace.create"] = () => new Promise(() => {}) as never;
  await click("Create");
  expect(c.sent()).toContain("workspace.create");
  c.host.grant.repositories = { web: EVERYTHING };
  await c.connect(true);
  expect([at("web"), at("tools")]).toEqual([undefined, "Plan it"]);
});

it("moves no words while the computer is offline", async () => {
  await onTools("web");
  await c.connect(false);
  expect([prompt().value, at("web"), at("tools")]).toEqual(["Plan it", undefined, "Plan it"]);
  await c.connect(true);
  expect([prompt().value, at("web"), at("tools")]).toEqual(["Plan it", "Plan it", undefined]);
});

it("creates only when somebody presses Create or Enter, not when another button of the box sends the form", async () => {
  await show();
  await act(async () => document.querySelector("form")!.requestSubmit());
  await settle();
  expect(c.calls).toEqual([]);
  await act(async () => create().click());
  await settle();
  expect(c.sent()).toEqual(["workspace.create", "chats.upsert"]);
});

it("leaves what is typed while it works for the next one, as on this Mac", async () => {
  let opened!: () => void;
  h.open.mockImplementationOnce(() => new Promise<boolean>(resolve => { opened = () => resolve(true); }));
  await show();
  await write("Fix the menu");
  await press("Enter");
  await write("Then the tab");
  opened();
  await settle();
  expect(c.saved).toMatchObject([{ text: "Fix the menu" }]);
  expect([prompt().value, createDrafts.get({ account: "me", hostId: HOST, repositoryId: "tools" })?.text]).toEqual(["Then the tab", "Then the tab"]);
});

it("takes no file there so far: it has no button for one, and says so for one that is dropped or pasted", async () => {
  await show();
  expect(document.querySelector("[aria-label^='Add attachment'], input[type=file]")).toBeNull();
  await write("See ");
  const files = { types: ["Files"], files: [new File(["x"], "plan.png", { type: "image/png" })], items: [], getData: () => "" };
  const card = document.querySelector("[data-dispatcher-composer]")!;
  for (const [type, name, on] of [["paste", "clipboardData", box()], ["drop", "dataTransfer", card]] as const) {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { [name]: files });
    await act(async () => { on.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  }
  expect(h.toast.info.mock.calls.map(([said]) => said)).toEqual(Array(2).fill("This isn't available in a workspace on another computer yet."));
  expect(prompt().value).toBe("See ");
});

it("goes through the modes with Shift+Tab, and leaves the space bar to Create where that has the focus", async () => {
  const leave = await show();
  await press("Tab", { shiftKey: true });
  expect(button("Permission mode: Plan")).toBeDefined();
  leave();
  c.host.grant.repositories = { web: ["read", "edit", "create-workspace", "commit-local"] };
  await show();
  const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(space); });
  expect([document.activeElement, space.defaultPrevented]).toEqual([create(), false]);
});

const pick = async (...picked: File[]) => {
  const input = document.querySelector("input[type=file]")!;
  Object.defineProperty(input, "files", { configurable: true, value: picked });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
};
const file = (name: string, bytes = "abc", type = "image/png") => new File([bytes], name, { type });
const pills = () => [...document.querySelectorAll("[data-attachment-pill]")].map(pill => pill.textContent);
const tools = { account: "me", hostId: HOST, repositoryId: "tools" };
/** A computer that takes files, and this device's store for them. */
function withFiles() {
  const bytes = storeBytes();
  c.files.takes = true;
  resetFileAttachmentTransfersForTests();
  createDrafts.clear();
  onTestFinished(() => { createDrafts.clear(); localStorage.clear(); });
  return bytes;
}
/** Lets go of what waits for `c.files.slow`. */
const slow = () => { let go = () => {}; c.files.slow = new Promise(resolve => { go = resolve; }); return () => { c.files.slow = null; go(); return settle(); }; };

it("sends files with the first message, from the box of its new chat, and keeps them on this device until they are there", async () => {
  const bytes = withFiles(), arrive = slow();
  await show();
  await pick(file("plan.png"));
  await act(async () => { box().editor.commands.insertContent({ type: "text", text: "Look at this" }); });
  const [kept] = createDrafts.get(tools)!.files!, { sourceRecoveryId: _, ...sent } = kept!;
  expect([pills(), c.sent(), c.files.there.size, bytes.size]).toEqual([["plan.png"], [], 0, 1]);
  await click("Create");
  // The workspace is on screen at once, and what was written stands in its chat, also on the disk.
  expect(h.open).toHaveBeenCalledExactlyOnceWith(chatKey());
  expect([c.bridge.queues.drafts.get(chatKey()), c.files.disk[chatKey()]]).toEqual(Array(2).fill({ text: expect.stringContaining("Look at this"), files: [sent] }));
  expect([c.saved, sendingFrom(chatKey()), createDrafts.get(tools), pills()]).toEqual([[], true, undefined, []]);
  expect(getFileAttachmentProgress(remoteWorkspaceKey({ hostId: HOST, workspaceId: WORKSPACE }), sent.attachmentId)?.phase).toBe("saving");
  expect(retainedAttachmentSourceIds()).toEqual([kept!.sourceRecoveryId]);
  await arrive();
  // Its bytes are checked beside this thread, which takes a moment more on a busy computer.
  await vi.waitFor(() => expect(sendingFrom(chatKey())).toBeUndefined());
  expect(c.saved).toEqual([{ do: "save", operationId: expect.any(String), text: "Look at this", files: [sent], modeId: null, modelId: null }]);
  expect([[...c.files.there], c.bridge.queues.drafts.get(chatKey())]).toEqual([[[sent.attachmentId, "abc"]], undefined]);
  // Nothing of it stays here.
  expect([createDrafts.size(), retainedAttachmentSourceIds(), bytes.size]).toEqual([0, [], 0]);
});

it("has the files again after the app's end: on Create before there is a workspace, and for the chat's box after that", async () => {
  withFiles();
  const leave = await show();
  await pick(file("plan.png"));
  createDrafts.flush();
  leave();
  // What the next window reads.
  const again = new RemoteCreateDrafts(localStorage), files = again.get(tools)!.files!;
  expect(files).toEqual([{ attachmentId: expect.any(String), name: "plan.png", mimeType: "image/png", size: 3, sourceRecoveryId: expect.any(String) }]);
  await show();
  expect(pills()).toEqual(["plan.png"]);
  c.files.refuses = "failed";
  await click("Create");
  // It didn't go, and says so. It stands in the box of the chat, where the person sends it again.
  await vi.waitFor(() => expect(notice()).toEqual(["This file didn’t reach that computer. Send it again.", "Open"]));
  expect(c.saved).toEqual([]);
  expect(c.bridge.queues.drafts.get(chatKey())?.files).toHaveLength(1);
  createDrafts.flush();
  const later = new RemoteCreateDrafts(localStorage), { attachmentId } = files[0]!;
  expect([later.going(attachmentId)?.name, later.get(tools)]).toEqual(["plan.png", undefined]);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ATTACHMENT_LIMITS.unsentMs + 1_000 });
  onTestFinished(() => { vi.useRealTimers(); });
  expect(new RemoteCreateDrafts(localStorage).size()).toBe(0);
});

it("leaves the message with its files in the chat, unsent, when the person only creates", async () => {
  withFiles();
  await show();
  await pick(file("plan.png"));
  await press("Enter", { altKey: true });
  expect([c.saved, c.files.there.size, c.bridge.queues.drafts.get(chatKey())?.files?.map(row => row.name), sendingFrom(chatKey())]).toEqual([[], 0, ["plan.png"], undefined]);
});

it("keeps a file that is added while it works for the next one", async () => {
  withFiles();
  let opened!: () => void;
  h.open.mockImplementationOnce(() => new Promise<boolean>(resolve => { opened = () => resolve(true); }));
  await show();
  await pick(file("plan.png"));
  const { text } = createDrafts.get(tools)!;
  await press("Enter");
  await act(async () => { box().editor.commands.clearContent(true); });
  await pick(file("notes.png"));
  expect(createDrafts.get(tools)!.text).toBe(text);
  opened();
  await settle();
  expect([pills(), createDrafts.get(tools)?.files?.map(row => row.name)]).toEqual([["notes.png"], ["notes.png"]]);
});

it("waits for what the box still reads, and makes nothing for somebody who left meanwhile", async () => {
  withFiles();
  let read!: () => void;
  const reads = () => { h.reading = new Promise(resolve => { read = () => { h.reading = null; resolve(); }; }); };
  onTestFinished(() => { h.reading = null; });
  const { render } = await show();
  await pick(file("plan.png"));
  reads();
  await click("Create");
  await render(false);
  read();
  await settle();
  await render(true);
  expect([c.calls, create().disabled, pills()]).toEqual([[], false, ["plan.png"]]);
  reads();
  await click("Create");
  expect([c.calls, create().disabled]).toEqual([[], true]);
  read();
  await settle();
  expect(c.sent()).toContain("workspace.create");
});

it("has its button for files as the computer said last, until it answers, and says nothing about them before", async () => {
  withFiles();
  c.bridge.readTakesFiles = () => new Promise<boolean>(() => {});
  const leave = await show();
  expect(button("Add attachment")).toBeDefined();
  leave();
  c.files.takes = false;
  createDrafts.set(tools, { text: "Look", files: [{ attachmentId: OTHER, name: "plan.png", mimeType: "image/png", size: 3, sourceRecoveryId: OTHER }] });
  await show();
  expect([button("Add attachment"), line()]).toEqual([undefined, ""]);
});

it("shows the files of the repository that is chosen, also where the text is the same", async () => {
  withFiles();
  const row = (name: string, attachmentId: string) => ({ attachmentId, name, mimeType: "image/png", size: 3, sourceRecoveryId: attachmentId });
  createDrafts.set(tools, { text: "Look", files: [row("plan.png", OTHER)] });
  createDrafts.set({ ...tools, repositoryId: "web" }, { text: "Look", files: [row("menu.png", WORKSPACE)] });
  await show();
  expect(pills()).toEqual(["plan.png"]);
  const website = (await menu("Choose project")).find(row => nameOf(row) === "Website")!;
  await act(async () => website.click());
  await closed("Choose project");
  expect(pills()).toEqual(["menu.png"]);
});

it("opens a file beside the box, and closes it for Escape, or once it is taken out", async () => {
  withFiles();
  h.back.mockClear();
  await show();
  await pick(file("plan.png"));
  const preview = () => document.querySelector("[aria-label=\"Attachment preview\"]"), pill = () => button("Open plan.png")!;
  const opens = async () => { pill().focus(); await act(async () => pill().click()); await settle(); expect(preview()).not.toBeNull(); };
  // A name shown for what has the focus would take the first Escape.
  const escape = async () => { await act(async () => (document.activeElement as HTMLElement).blur()); await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); }); await settle(); };
  await opens();
  await escape();
  expect([preview(), h.back.mock.calls.length, document.activeElement === pill()]).toEqual([null, 0, true]);
  await opens();
  await act(async () => { box().editor.commands.clearContent(true); });
  expect(preview()).toBeNull();
  await escape();
  expect(h.back).toHaveBeenCalledOnce();
});

it("makes no workspace for files that no computer takes", async () => {
  withFiles();
  await show();
  await pick(...Array.from({ length: 51 }, (_, n) => file(`${n}.png`)));
  await click("Create");
  expect([notice()[0], c.calls]).toEqual(["A message to another computer can have up to 50 files.", []]);
  await act(async () => { box().editor.commands.clearContent(true); });
  const large = (name: string, size: number) => Object.defineProperty(file(name), "size", { value: size });
  await pick(large("film.png", 100_000_001));
  await click("Create");
  expect([notice()[0], c.calls]).toEqual(['"film.png" wasn\'t sent — File exceeds the 100 MB limit for another computer.', []]);
  await act(async () => { box().editor.commands.clearContent(true); });
  await pick(...Array.from({ length: 11 }, (_, n) => large(`${n}.png`, 100_000_000)));
  await click("Create");
  expect([notice()[0], c.calls]).toEqual(["A workspace on another computer can have up to 1 GB of sent files.", []]);
  vi.stubGlobal("indexedDB", undefined);
  await act(async () => { box().editor.commands.clearContent(true); });
  await pick(file("plan.png"));
  await click("Create");
  expect([notice()[0], c.calls]).toEqual(["Couldn't save an attachment on this device. Attach it again.", []]);
});

it("takes the files along to another repository, and leaves them behind with a sentence where its computer takes none", async () => {
  withFiles();
  c.files.takes = false;
  createDrafts.set(tools, { text: "Look", files: [{ attachmentId: OTHER, name: "plan.png", mimeType: "image/png", size: 3, sourceRecoveryId: OTHER }] });
  const leave = await show();
  expect([pills(), prompt().value, line(), button("Add attachment")]).toEqual([[], "Look", "studio takes no files yet, so yours stayed on this Mac.", undefined]);
  await write("Look here");
  expect(createDrafts.get(tools)?.files).toHaveLength(1);
  await click("Create");
  expect(c.saved).toEqual([{ do: "save", operationId: expect.any(String), text: "Look here", modeId: null, modelId: null }]);
  expect(createDrafts.size()).toBe(0);
  leave();
  c.files.takes = true;
  await show();
  await pick(file("plan.png"));
  const website = (await menu("Choose project")).find(row => nameOf(row) === "Website")!;
  await act(async () => website.click());
  await closed("Choose project");
  expect([pills(), line(), createDrafts.get({ ...tools, repositoryId: "web" })?.files?.length, createDrafts.get(tools)]).toEqual([["plan.png"], "", 1, undefined]);
});

/** The person's own computer, where a workspace can go on with a branch of GitHub's. */
function onGithub(change: { branches?: { name: string; isDefault: boolean }[]; fails?: string } = {}) {
  const branches = change.branches ?? [{ name: "main", isDefault: true }, { name: "release", isDefault: false }, { name: "topic", isDefault: false }];
  const pull = (number: number, title: string, headRepository = "Acme/Web") => ({ number, title, isDraft: false, headBranch: `head-${number}`, baseBranch: "release", url: `https://github.com/Acme/Web/pull/${number}`, headRepository });
  c.host.grant.repositories = { web: EVERYTHING };
  c.bridge.githubProjects.mockResolvedValue({ web: "Acme/Web", tools: "acme/tools" });
  h.github.mockImplementation(async ({ kind }: { kind: string }) => {
    if (change.fails) throw new ControlPlaneError(409, change.fails, "no");
    return kind === "branches" ? { branches } : { pullRequests: [pull(7, "Faster menu"), pull(8, "From a fork", "somebody/web")] };
  });
}

it("goes on with a branch or a pull request of GitHub's on a person's own computer", async () => {
  onGithub();
  await show();
  expect([from()!.textContent, from()!.getAttribute("aria-label"), into()!.textContent]).toEqual(["main", "Create from GitHub branch: main", "Merge intomain"]);
  await open(from());
  expect(choices().map(row => row.textContent)).toEqual(["mainDefault", "release", "topic"]);
  await choose("topic");
  expect([from()!.textContent, into()!.textContent]).toEqual(["topic", "Merge intomain"]);
  await click("Create");
  expect(begins()).toEqual({ continues: { branch: "topic", target: "main" } });
});

/** The same with an open issue of its repository. */
function withIssues() {
  onGithub();
  const lists = h.github.getMockImplementation()!, row = (number: number, title: string) => ({ number, title, createdAt: "2026-12-20T10:00:00Z" });
  h.github.mockImplementation(async (look: { kind: string; number?: number }) => look.kind === "issues" ? { issues: [row(28, "Login fails"), row(12, "Slow list")] } : look.kind === "issue"
    ? { ...row(look.number!, "Login fails"), url: `https://github.com/Acme/Web/issues/${look.number}`, state: "open", author: "mira", labels: [], body: "On Safari.", comments: [], omittedComments: 0 } : lists(look));
}
const tabs = () => [...document.querySelectorAll<HTMLElement>("[role=tab]")];
const openIssues = async () => {
  await open(from());
  await act(async () => tabs().find(tab => tab.textContent === "Issues")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  await settle();
};

it("puts an issue into the first message as a file, and begins where it would without one", async () => {
  withFiles();
  withIssues();
  await show();
  await openIssues();
  await choose("#12 · Slow list");
  expect([pills(), prompt().value.trim(), from()!.textContent, document.querySelector("[role=dialog]")]).toEqual([["issue-12.md"], "Work on issue #12", "main", null]);
  // Another one takes its place, and the caret stands behind the words without opening the menu of pull requests.
  await openIssues();
  await choose("#28 · Login fails");
  expect([pills(), prompt().value.trim()]).toEqual([["issue-28.md"], "Work on issue #28"]);
  const { editor } = box(), { selection, doc } = editor.state;
  expect([document.activeElement, selection.empty, selection.to, document.querySelector("[role=listbox]")]).toEqual([box(), true, doc.content.size - 1, null]);
  await act(async () => { editor.commands.insertContent("first"); });
  await openIssues();
  await choose("#12 · Slow list");
  expect([pills(), prompt().value]).toEqual([["issue-28.md", "issue-12.md"], expect.stringMatching(/Work on issue #28 first\s*$/)]);
  expect(h.github.mock.calls.map(([look]) => look).filter(look => look.kind.startsWith("issue"))).toEqual([
    { hostId: HOST, project: "Acme/Web", kind: "issues" }, ...[12, 28, 12].map(number => ({ hostId: HOST, project: "Acme/Web", kind: "issue", number }))]);
  await click("Create");
  await vi.waitFor(() => expect(c.saved).toHaveLength(1));
  expect(begins()).toEqual({});
  expect(c.saved).toMatchObject([{ text: "Work on issue #28 first", files: [{ name: "issue-28.md" }, { name: "issue-12.md" }] }]);
  expect([...c.files.there.values()][0]).toContain("# GitHub issue #28\n\nAcme/Web, open. Opened by mira");
});

it("swaps an issue after the person was away, and leaves their own file of the same name", async () => {
  withFiles();
  withIssues();
  const leave = await show();
  await pick(file("issue-12.md", "own", "text/markdown"));
  await openIssues();
  await choose("#12 · Slow list");
  leave();
  await show();
  expect([pills(), prompt().value.trim()]).toEqual([["issue-12.md", "issue-12.md"], "Work on issue #12"]);
  await openIssues();
  await choose("#28 · Login fails");
  const from: string[] = [];
  box().editor.state.doc.descendants(({ type, attrs }) => { if (type.name === "attachment") from.push(attrs.sourceKey); });
  expect([pills(), prompt().value.trim(), from]).toEqual([["issue-12.md", "issue-28.md"], "Work on issue #28", ["", "github-issue:Acme/Web#28"]]);
});

it("offers no issues where the computer takes no files", async () => {
  withIssues();
  await show();
  await open(from());
  expect(tabs().map(tab => tab.textContent)).toEqual(["Branches", "Branches", "Pull requests"]);
});

it("goes on with a pull request, which merges where it says unless the person picks another branch", async () => {
  onGithub();
  await show();
  await open(from());
  const pulls = [...document.querySelectorAll<HTMLElement>("[role=tab]")].find(tab => tab.textContent === "Pull requests")!;
  await act(async () => pulls.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  await settle();
  expect(choices().map(row => row.textContent)).toEqual([expect.stringContaining("Faster menu")]);
  expect(document.querySelector("[role=note]")!.textContent).toBe("Pull requests from forks aren't supported on another computer yet.");
  await choose("Faster menu");
  expect([from()!.textContent, into()!.textContent]).toEqual(["#7 · Faster menu", "Merge intorelease"]);
  c.answers["workspace.create"] = () => ({ ok: false, reason: "failed", operationId: "op-1", error: { code: "branch-gone" } });
  await click("Create");
  expect([begins(), line()]).toEqual([{ continues: { branch: "head-7", target: "release", pullRequest: 7 } }, "That branch isn’t on GitHub any more. Nothing was created."]);
  c.calls.length = 0;
  await open(into());
  await choose("main");
  await click("Create");
  expect(begins()).toEqual({ continues: { branch: "head-7", target: "main", pullRequest: 7 } });
});

it("doesn't go on with the same branch for the next workspace, and keeps it after a refusal", async () => {
  onGithub();
  await show();
  await open(from());
  await choose("topic");
  await open(into());
  await choose("release");
  const made = c.answers["workspace.create"]!;
  c.answers["workspace.create"] = () => ({ ok: false, reason: "failed", operationId: "op-1", error: { code: "github-unreachable" } });
  await click("Create");
  expect([from()!.textContent, into()!.textContent]).toEqual(["topic", "Merge intorelease"]);
  c.answers["workspace.create"] = made;
  await click("Create");
  expect(h.open).toHaveBeenCalledOnce();
  expect([from()!.textContent, into()!.textContent]).toEqual(["main", "Merge intomain"]);
});

it("starts a new branch from what it merges into when no other source is picked, and from the default when nothing is", async () => {
  onGithub();
  const leave = await show();
  await click("Create");
  expect(begins()).toEqual({});
  leave();
  retainCreates(new Set());
  c.calls.length = 0;
  await show();
  await open(into());
  await choose("release");
  await click("Create");
  expect(begins()).toEqual({ baseBranch: "release" });
});

it("keeps what was picked for its repository, and for no other", async () => {
  onGithub();
  c.host.grant.repositories = { tools: EVERYTHING, web: EVERYTHING };
  const pickProject = async (name: string) => { const row = (await menu("Choose project")).find(item => nameOf(item) === name)!; await act(async () => row.click()); await closed("Choose project"); };
  const leave = await show();
  await pickProject("Website");
  await open(from());
  await choose("topic");
  await open(into());
  await choose("release");
  await pickProject("tools");
  expect([from()!.textContent, into()!.textContent]).toEqual(["main", "Merge intomain"]);
  await pickProject("Website");
  expect([from()!.textContent, into()!.textContent]).toEqual(["topic", "Merge intorelease"]);
  leave();
  await show();
  expect([from()!.textContent, into()!.textContent]).toEqual(["topic", "Merge intorelease"]);
  // The x beside it brings the default back.
  await click("Use default branch");
  expect(from()!.textContent).toBe("main");
});

it.each([
  ["the computer can't go on with one", () => c.bridge.githubProjects.mockResolvedValue({})],
  ["it doesn't answer", () => c.bridge.githubProjects.mockRejectedValue(new RemoteRefusedError("not-available"))],
  ["GitHub isn't connected", () => onGithub({ fails: "github_connection_required" })],
  ["GitHub doesn't show them the repository", () => onGithub({ fails: "github_repository_unavailable" })],
  ["Zeros has no such lists yet", () => onGithub({ fails: "not_found" })],
])("begins with a branch the computer has where %s", async (_why, given) => {
  given();
  c.host.grant.repositories = { web: EVERYTHING };
  await show();
  expect([from()!.textContent, into()]).toEqual(["Default branch", null]);
  await open(from());
  expect([...document.querySelectorAll("[role=tab]")].map(tab => tab.textContent)).toEqual(["Branches"]);
  expect(choices().map(row => row.textContent)).toEqual(["main", "next", "topic"]);
  await choose("next");
  expect([from()!.textContent, from()!.getAttribute("aria-label")]).toEqual(["next", "Create from branch: next"]);
  await click("Create");
  expect(begins()).toEqual({ baseBranch: "next" });
});

it("offers the computer's own branches beside GitHub's, such as one that was never pushed", async () => {
  onGithub();
  await show();
  await open(from());
  const tab = (name: string) => [...document.querySelectorAll<HTMLElement>("[role=tab]")].find(element => element.getAttribute("aria-label") === name)!;
  const turn = async (name: string) => { await act(async () => tab(name).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))); await settle(); };
  // Nothing asks the computer before the person does.
  expect([tab("GitHub branches").getAttribute("data-state"), c.bridge.checkout.mock.calls]).toEqual(["active", []]);
  await turn("Branches on studio");
  expect(choices().map(row => row.textContent)).toEqual(["main", "next", "topic"]);
  // Its own "main" isn't GitHub's.
  await choose("main");
  // The new branch merges into the one it starts from.
  expect([from()!.getAttribute("aria-label"), into()]).toEqual(["Create from branch: main", null]);
  await open(from());
  expect([tab("Branches on studio").getAttribute("data-state"), document.querySelectorAll("[role=dialog] [data-source-row][aria-pressed=true]").length]).toEqual(["active", 1]);
  await turn("GitHub branches");
  expect(document.querySelectorAll("[role=dialog] [data-source-row][aria-pressed=true]")).toHaveLength(0);
  await turn("Branches on studio");
  await open(from());
  await click("Create");
  expect(begins()).toEqual({ baseBranch: "main" });
  // The next one opens where the person was last.
  await open(from());
  expect([from()!.textContent, tab("Branches on studio").getAttribute("data-state")]).toEqual(["main", "active"]);
});

it("asks what a branch merges into when GitHub's list doesn't name the default one", async () => {
  onGithub({ branches: [{ name: "release", isDefault: false }, { name: "topic", isDefault: false }] });
  await show();
  expect([from()!.textContent, into()!.textContent, off()]).toEqual(["Choose branch", "Merge intodefault", false]);
  await open(from());
  await choose("topic");
  expect([line(), off()]).toEqual(["Choose what it merges into.", true]);
  await open(into());
  await choose("release");
  await click("Create");
  expect(begins()).toEqual({ continues: { branch: "topic", target: "release" } });
});

it("goes back to the computer's branches, and to the default one, once GitHub is no longer connected", async () => {
  onGithub();
  const leave = await show();
  await open(from());
  await choose("topic");
  leave();
  resetComputerSourcesForTests();
  onGithub({ fails: "github_connection_required" });
  // This device has not opened it for them, so what is on GitHub stays out of the list.
  Object.assign(c.rows[0]!, { access: undefined });
  await show();
  expect([from()!.textContent, into()]).toEqual(["Default branch", null]);
  await open(from());
  expect(choices().map(row => row.textContent)).toEqual(["main", "topic"]);
});

it("doesn't say that there are no branches while the computer is still asked", async () => {
  onGithub();
  let answer!: (projects: Record<string, string>) => void;
  c.bridge.githubProjects.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  await show();
  await open(from());
  expect([from()!.textContent, into(), document.querySelector("[role=dialog]")!.textContent]).toEqual(["Default branch", null, expect.not.stringContaining("No branches")]);
  answer({ web: "Acme/Web" });
  await settle();
  expect([from()!.textContent, choices().length]).toEqual(["main", 3]);
});

it("says why GitHub gives no list, and still begins from the default", async () => {
  onGithub({ fails: "github_authorization_expired" });
  await show();
  await open(from());
  await vi.waitFor(() => expect(document.querySelector("[role=dialog]")!.textContent).toContain("Your GitHub connection expired. Reconnect it in Settings → GitHub."), { timeout: 5_000 });
  await press("Escape");
  await click("Create");
  expect(begins()).toEqual({});
});

it("opens the menu of its own page for ⇧⌘N, and leaves a request for another place alone", async () => {
  onGithub();
  await show();
  await act(async () => requestCreateFromSource("a-project-here"));
  await settle();
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(peekCreateFromSourceRequest()?.projectId).toBe("a-project-here");
  await act(async () => requestCreateFromSource(null));
  await settle();
  expect(peekCreateFromSourceRequest()).toBeNull();
  expect(choices().map(row => row.textContent)).toEqual(["mainDefault", "release", "topic"]);
});

it.each([
  { provider: "codex", count: 1, command: "/review" },
  { provider: "claude", count: 7, command: "/init" },
  { provider: "cursor", count: 8, command: "/ask" },
])("offers only $provider text commands before the workspace exists", async ({ provider, count, command }) => {
  Object.assign(Range.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  c.agents.splice(0, c.agents.length, agent(provider));
  await show();
  await write("@src");
  expect(document.querySelector("[data-composer-suggestions]")).toBeNull();
  await write("/");
  await settle();
  const options = [...document.querySelectorAll("[role=option]")];
  expect(options).toHaveLength(count);
  expect(options.map(row => row.textContent).join()).not.toMatch(/compact|visualize|restart|add-dir|house-style/);
  await write(command);
  await settle();
  await press("Enter");
  expect(prompt().value.trim()).toBe(command);
  expect(c.saved).toHaveLength(0);
  await press("Enter");
  expect(c.saved).toMatchObject([{ text: expect.stringContaining(command) }]);
});
