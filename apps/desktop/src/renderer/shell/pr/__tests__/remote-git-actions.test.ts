// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const HOST = "33333333-3333-4333-8333-333333333333";
let KEY = "";
const h = vi.hoisted(() => ({ bridge: null as never, listeners: new Set<() => void>(), push: vi.fn(async () => {}), pull: vi.fn(async () => {}), error: vi.fn(), refresh: 0, chat: null as string | null, look: vi.fn(), target: vi.fn(async () => ({ baseBranch: "", conflicts: [] })) }));
vi.mock("../../../features/team/control-plane", async original => ({ ...await original<object>(), controlPlane: { remotePullRequest: h.look } }));
vi.mock("../../../shared/lib/element-activity", async original => ({ ...await original<object>(), documentIsForeground: () => c.front, observeForeground: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), gitPush: h.push, gitPull: h.pull, gitChangeTargetBranch: h.target, gitListRemoteBranches: async () => [{ name: "main" }, { name: "release" }] }));
vi.mock("../../../features/settings/internal-features", async original => ({ ...await original<object>(), useInternalFeatureActive: () => true }));
vi.mock("../../use-git-refresh-key", () => ({ useGitRefreshKey: () => h.refresh, triggerGitRefresh: () => {} }));
vi.mock("../../conversation/workspace-branch-label", () => ({ WorkspaceBranchLabel: () => null, useCheckedOutBranch: () => ({ data: "topic" }), renameCheckedOutBranch: vi.fn() }));
vi.mock("../../../state/workspace-store", async original => ({ ...await original<object>(), selectActiveChatForFolder: () => h.chat, selectMostRecentChatForFolder: () => null }));
vi.mock("../../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: { error: h.error, warning: vi.fn(), success: vi.fn() } }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label?: string; children: ReactElement }) => label ? cloneElement(children, { "data-reason": label }) : children }));

import { panelFailure } from "../../../platform/bridge/remote-unavailable";
import { RemoteGitActions } from "../remote-git-actions";
import { expectRemotePullRequest } from "../remote-pull-request";
import { AGENT_WORKING_REASON } from "../use-agent-working";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { isNewRemoteChat, newRemoteChat } from "../../../state/remote-new-chats";
import { useWorkspaceStore } from "../../../state/workspace-store";

const lists = new Map<unknown, unknown>();
const EVERYTHING = ["read", "edit", "commit-local", "push-publish", "run-agent"];
/** What the computer answers. */
let c: { connected: boolean; key: number; capabilities: string[]; github: string | null; changed: boolean; head: string; all: number; operation?: unknown; publication: Record<string, unknown>; fails: boolean; turnId: string | null; acts: unknown[]; operated: unknown[]; refuses: boolean; failing: string; agents: unknown[]; base: string | null; published?: string; front: boolean; choice: object };
const CLAUDE = { provider: "claude", allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", unavailable: [] };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of [h.push, h.pull, h.error, h.target]) mock.mockClear();
  h.look.mockReset().mockResolvedValue({ pullRequest: null });
  // What is known of a pull request outlives the row.
  const workspaceId = crypto.randomUUID();
  KEY = `remote://${HOST}/${workspaceId}`;
  h.chat = `remote:${HOST}:${workspaceId}:55555555-5555-4555-8555-555555555555`;
  c = { connected: true, key: 1, capabilities: EVERYTHING, github: "acme/web", changed: false, head: "b", all: 1, publication: {}, fails: false, turnId: null, acts: [], operated: [], refuses: false, failing: "", agents: [CLAUDE], base: "main", front: true, choice: { modeId: "plan", modelId: null } };
  const answers: Record<string, () => unknown> = {
    "git.hasChanges": () => ({ changed: c.changed }), "git.status": () => ({ operation: c.operation, files: [] }),
    "git.log": () => ({ commits: [{ sha: c.head }] }), "git.changeCounts": () => ({ all: c.all }), "git.target": () => ({ base: c.base, ...(c.published && { published: c.published }) }),
  };
  h.bridge = {
    accessKey: () => String(c.key), connected: () => c.connected, host: () => ({ name: "studio", organizationId: null }),
    agentLists: { subscribe: () => () => {}, view: () => lists.get(c.agents) ?? lists.set(c.agents, { agents: c.agents, checkedAt: 1 }).get(c.agents) },
    operate: async (_to: unknown, operation: string, params: unknown) => { if (c.refuses) return { ok: false, reason: "refused" }; c.operated.push([operation, params]); return { ok: true }; },
    queues: { subscribe: () => () => {}, view: () => ({ turnId: c.turnId, choice: c.choice }), act: async (_chat: string, action: unknown) => { c.acts.push(action); } },
    panelHost: () => ({
      target: { hostId: HOST, workspaceId },
      publication: c.publication, supports: async (operation: string) => c.base !== null || !operation.includes("arget"), access: async () => ({ github: c.github, may: { agents: c.capabilities.includes("run-agent"), capabilities: c.capabilities } }),
      read: async (operation: string) => { if (c.fails || c.failing === operation) throw new Error("gone"); return answers[operation]!(); },
    }),
  } as never;
});

async function show() {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent), workspace = { id: KEY, path: KEY, placement: "remote", branch: "topic", baseBranch: "main" };
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const render = async () => { await act(async () => root.render(createElement(RemoteGitActions, { workspace: workspace as never, active: true, key: "row" }))); await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  await render();
  return {
    /** Something happened there, or to the connection. */
    async after(change: Partial<typeof c>) { Object.assign(c, change); h.refresh++; await act(async () => { for (const listener of [...h.listeners]) listener(); }); await render(); },
    parent,
    /** The row's action, not the target's picker. */
    buttons: () => [...parent.querySelectorAll<HTMLButtonElement>("button:not([aria-label='Change target branch'])")],
    get target() { return parent.querySelector<HTMLButtonElement>("[aria-label='Change target branch']"); },
    get pill() { const link = parent.querySelector("a"); return link && [link.textContent, link.getAttribute("href"), link.dataset.prTone]; },
    get text() { return this.buttons().map(button => button.textContent).filter(Boolean).join(); },
    get off() { return this.buttons()[0]!.getAttribute("aria-disabled") === "true" ? this.buttons()[0]!.dataset.reason ?? "" : null; },
    async press() { await act(async () => this.buttons()[0]!.click()); await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); },
  };
}

it("offers the one thing the workspace needs: resolve, commit, pull, push, then Create PR", async () => {
  const row = await show();
  expect([row.text, row.off]).toEqual(["Push", null]);
  Object.assign(c.publication, { ...published(), sha: "a", newer: true });
  await row.after({});
  expect(row.text).toBe("Pull");
  await row.after({ changed: true });
  expect(row.text).toBe("Commit");
  await row.after({ operation: { kind: "merge" } });
  expect(row.text).toBe("Resolve");
  Object.assign(c.publication, { sha: "b", newer: false });
  await row.after({ operation: undefined, changed: false });
  expect([row.text, row.off]).toEqual(["Create PR", null]);
  await row.press();
  expect([h.push.mock.calls, h.pull.mock.calls]).toEqual([[], []]);
  expect(c.acts).toMatchObject([{ do: "save", text: "Open a pull request.", modeId: "plan" }]);
});

/** GitHub has everything of this branch. */
const published = () => ({ project: "acme/web", branch: "zeros/" + KEY.split("/").at(-1), sha: "b", newer: false });

it("goes by the branch's own name where a computer says one", async () => {
  Object.assign(c.publication, published());
  h.look.mockImplementation(async ({ head }) => ({ pullRequest: head === "fix-login" ? { number: 12, state: "merged" } : null }));
  const row = await show();
  expect([row.text, row.pill]).toEqual(["Create PR", null]);
  // It was renamed there: neither the commit nor the pull request of the other name counts for it.
  await row.after({ published: "fix-login" });
  await vi.waitFor(() => expect(row.pill?.[0]).toBe("#12"));
  expect([row.text, h.look.mock.calls.map(([asked]) => asked.head)]).toEqual(["Push", ["zeros/" + KEY.split("/").at(-1), "fix-login"]]);
  c.publication.branch = "fix-login";
  await row.after({});
  expect(row.text).toBe("");
  // Without an answer it goes on under the name it knows.
  await row.after({ failing: "git.target" });
  expect([row.text, row.pill?.[0], h.look.mock.calls.at(-1)![0].head]).toEqual(["", "#12", "fix-login"]);
});

it("says why no pull request can be created yet", async () => {
  Object.assign(c.publication, published());
  const row = await show(), why = async (change: Partial<typeof c>) => { const before = { ...c }; await row.after(change); const { text, off } = row; await row.press(); await row.after(before); return [text, off]; };
  expect(await why({ all: 0 })).toEqual(["Create PR", "Nothing to PR yet — this branch has no changes"]);
  expect(await why({ base: null })).toEqual(["Create PR", "Update Zeros on that computer to create a pull request."]);
  expect(await why({ capabilities: ["read", "edit", "push-publish"] })).toEqual(["Create PR", "This device needs permission to commit and run an agent."]);
  expect(await why({ turnId: "turn" })).toEqual(["Create PR", AGENT_WORKING_REASON]);
  expect(c.acts).toEqual([]);
  await row.after({ github: null, all: 0 });
  expect([row.text, row.off]).toEqual(["Create PR", "This computer needs a GitHub repository and permission to publish."]);
});

it("shows its pull request in place of the target and of Create PR, and keeps what it knew while GitHub or the computer is away", async () => {
  Object.assign(c.publication, published());
  h.look.mockResolvedValue({ pullRequest: { number: 12, state: "draft" } });
  const row = await show();
  expect(h.look.mock.calls).toEqual([[{ hostId: HOST, project: "acme/web", head: "zeros/" + KEY.split("/").at(-1) }]]);
  expect([row.text, row.pill, row.target]).toEqual(["", ["#12", "https://github.com/acme/web/pull/12", "open"], null]);
  h.look.mockRejectedValue(new Error("away"));
  await row.after({ turnId: "turn" });
  await row.after({ turnId: null });
  expect(h.look).toHaveBeenCalledTimes(2);
  await row.after({ connected: false });
  expect([row.pill![0], h.error.mock.calls]).toEqual(["#12", []]);
  // New work goes to the same one.
  await row.after({ connected: true, changed: true });
  expect([row.text, row.pill![0]]).toEqual(["Commit", "#12"]);
  h.look.mockResolvedValue({ pullRequest: { number: 12, state: "merged" } });
  await row.after({ changed: false, turnId: "turn" });
  await row.after({ turnId: null });
  expect([row.text, row.pill![2]]).toEqual(["", "merged"]);
  h.look.mockResolvedValue({ pullRequest: { number: 12, state: "closed" } });
  await row.after({ turnId: "turn" });
  await row.after({ turnId: null });
  expect([row.text, row.pill![2]]).toEqual(["", "closed"]);
});

it("shows the badge soon after the press on the card, while its agent goes on", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  Object.assign(c, { turnId: "turn" });
  const parent = document.createElement("div"), root = createRoot(parent), pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => { root.render(createElement(RemoteGitActions, { workspace: { id: KEY, path: KEY, placement: "remote", branch: "topic", baseBranch: "" } as never, active: true })); await vi.advanceTimersByTimeAsync(0); });
  await pass(60_000);
  expect(h.look).not.toHaveBeenCalled();
  await act(async () => { expectRemotePullRequest(KEY); });
  await pass(4_000);
  h.look.mockResolvedValue({ pullRequest: { number: 12, state: "open" } });
  await pass(3_000);
  expect(parent.querySelector("a")?.textContent).toBe("#12");
  const looks = h.look.mock.calls.length;
  await pass(120_000);
  expect(h.look).toHaveBeenCalledTimes(looks);
  // One that never comes ends the search.
  h.look.mockResolvedValue({ pullRequest: null });
  await act(async () => { expectRemotePullRequest(KEY); });
  await pass(120_000);
  const after = h.look.mock.calls.length;
  await pass(120_000);
  expect(h.look).toHaveBeenCalledTimes(after);
  expect(after - looks).toBeLessThan(25);
});

it("offers Create PR when the first look at GitHub fails, and nothing before", async () => {
  Object.assign(c.publication, published());
  let fail = () => {};
  h.look.mockReturnValue(new Promise((_, reject) => { fail = () => reject(new Error("away")); }));
  const row = await show();
  expect(row.text).toBe("");
  fail();
  await row.after({});
  expect([row.text, row.off, h.error.mock.calls]).toEqual(["Create PR", null, []]);
});

it("looks once a minute while a pull request is open and the window is in front, and otherwise not", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  h.look.mockResolvedValue({ pullRequest: { number: 12, state: "open" } });
  const parent = document.createElement("div"), root = createRoot(parent);
  onTestFinished(() => act(() => root.unmount()));
  const minutes = (count: number) => act(async () => { await vi.advanceTimersByTimeAsync(count * 60_000); });
  const front = async (value: boolean) => { c.front = value; await act(async () => { for (const listener of [...h.listeners]) listener(); }); };
  await act(async () => { root.render(createElement(RemoteGitActions, { workspace: { id: KEY, path: KEY, placement: "remote", branch: "topic", baseBranch: "" } as never, active: true })); await vi.advanceTimersByTimeAsync(0); });
  expect(h.look).toHaveBeenCalledTimes(1);
  await minutes(3);
  expect(h.look).toHaveBeenCalledTimes(4);
  await front(false);
  await minutes(5);
  expect(h.look).toHaveBeenCalledTimes(4);
  h.look.mockResolvedValue({ pullRequest: { number: 12, state: "merged" } });
  // Zeros is asked, so the other computer may be off.
  c.connected = false;
  await front(true);
  await minutes(5);
  expect(h.look).toHaveBeenCalledTimes(5);
  expect(parent.querySelector("a")?.dataset.prTone).toBe("merged");
});

it("names what the branch merges into, and lets nobody change it who may not", async () => {
  const row = await show();
  expect([row.target!.textContent, row.target!.disabled]).toEqual(["origin/main", false]);
  await row.after({ capabilities: ["read"] });
  expect(row.target!.disabled).toBe(true);
  await row.after({ base: null });
  expect(row.target).toBeNull();
});

it("pushes and pulls directly, and asks the agent to commit or resolve with the chat's own choice", async () => {
  const row = await show();
  await row.press();
  expect(h.push).toHaveBeenCalledExactlyOnceWith({ workspaceId: KEY });
  Object.assign(c.publication, { ...published(), sha: "a", newer: true });
  await row.after({});
  await row.press();
  expect(h.pull).toHaveBeenCalledExactlyOnceWith({ workspaceId: KEY });
  await row.after({ changed: true });
  await row.press();
  await row.after({ operation: { kind: "merge" } });
  await row.press();
  expect(c.acts).toMatchObject([{ do: "save", text: "Commit all changes.", modeId: "plan" }, { do: "save", modeId: "plan" }]);
  expect((c.acts[1] as { text: string }).text).toMatch(/^Resolve/);
  expect(h.push).toHaveBeenCalledOnce();
});

it("commits with the chat's effort, and says that Fast is off", async () => {
  c.agents = [{ ...CLAUDE, models: [{ id: "opus", name: "Opus", efforts: ["low"], speeds: ["fast"] }] }];
  Object.assign(c, { changed: true, choice: { modeId: "plan", modelId: "opus", effort: "low" } });
  useWorkspaceStore.getState().dispatch({ type: "ADD_CHAT", chat: { ...newRemoteChat(KEY), id: h.chat!, agentId: "claude" } });
  await (await show()).press();
  expect(c.acts).toMatchObject([{ do: "save", text: "Commit all changes.", modeId: "plan", modelId: "opus", effort: "low", speed: "off" }]);
});

it("says why it is off, and sends nothing then", async () => {
  const row = await show(), why = async (change: Partial<typeof c>) => { const before = { ...c }; await row.after(change); const { off } = row; await row.press(); await row.after(before); return off; };
  expect(await why({ connected: false })).toBe("Connect to the other computer first.");
  expect(await why({ turnId: "turn" })).toBe(AGENT_WORKING_REASON);
  expect(await why({ capabilities: ["read", "edit", "commit-local"] })).toBe("This computer needs a GitHub repository and permission to publish.");
  expect(await why({ github: null })).toBe("This computer needs a GitHub repository and permission to publish.");
  expect(await why({ changed: true, capabilities: ["read", "edit"] })).toBe("This device needs permission to commit and run an agent.");
  expect([h.push.mock.calls, c.acts]).toEqual([[], []]);
});

it("keeps the last known action in place through a failed read and a lost connection", async () => {
  const row = await show();
  await row.after({ fails: true });
  expect(row.text).toBe("Push");
  await row.after({ connected: false });
  expect([row.text, row.off]).toEqual(["Push", "Connect to the other computer first."]);
  // Back with other access: what it was allowed before counts for nothing until the computer answers.
  await row.after({ connected: true, key: 2 });
  await row.press();
  expect(h.push).not.toHaveBeenCalled();
  await row.after({ fails: false });
  expect([row.text, row.off]).toEqual(["Push", null]);
});

it("commits from a chat nobody has written in yet, once its computer has the chat", async () => {
  const chat = newRemoteChat(KEY);
  useWorkspaceStore.getState().dispatch({ type: "ADD_CHAT", chat });
  h.chat = chat.id;
  c.changed = true;
  const row = await show();
  expect([row.text, row.off]).toEqual(["Commit", null]);
  await row.press();
  expect(c.operated).toMatchObject([["chats.upsert", { chat: { chatId: parseRemoteScopedId(chat.id)!.id, agentId: "claude", title: "Commit all changes" } }]]);
  expect(c.acts).toMatchObject([{ do: "save", text: "Commit all changes." }]);
  expect(isNewRemoteChat(chat.id)).toBe(false);
});

it("sends nothing from a new chat its computer refuses, or where no agent is ready", async () => {
  const chat = newRemoteChat(KEY);
  useWorkspaceStore.getState().dispatch({ type: "ADD_CHAT", chat });
  h.chat = chat.id;
  Object.assign(c, { changed: true, refuses: true });
  const row = await show();
  await row.press();
  expect([c.acts, h.error.mock.calls.length, isNewRemoteChat(chat.id)]).toEqual([[], 1, true]);
  await row.after({ refuses: false, agents: [{ ...CLAUDE, signIn: "signed-out" }] });
  expect(row.off).toBe("Sign in an agent on studio first.");
  await row.press();
  expect(c.acts).toEqual([]);
});

it.each(["git.changeCounts", "git.status", "git.log"])("still offers Commit when %s fails", async operation => {
  Object.assign(c, { changed: true, failing: operation });
  expect((await show()).text).toBe("Commit");
});

it("asks again by itself after a failed read, and shows nothing before the first answer", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  c.fails = true;
  const parent = document.createElement("div"), root = createRoot(parent);
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => { root.render(createElement(RemoteGitActions, { workspace: { id: KEY, path: KEY, placement: "remote", branch: "topic", baseBranch: "main" } as never, active: true })); await vi.advanceTimersByTimeAsync(0); });
  expect(parent.querySelectorAll("button")).toHaveLength(0);
  c.fails = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(parent.textContent).toBe("origin/mainPush");
});

it("says that its computer is away, before anything was ever read", async () => {
  c.connected = false;
  const row = await show();
  expect([row.text, row.off]).toEqual(["Create PR", "Connect to the other computer first."]);
});

it("says nothing when the person themselves chose Cancel in the GitHub question", async () => {
  h.push.mockRejectedValueOnce(panelFailure("github-declined"));
  const row = await show();
  await row.press();
  expect(h.push).toHaveBeenCalledOnce();
  expect(h.error).not.toHaveBeenCalled();
  expect(panelFailure("github-declined").message).toBe("You chose not to use this GitHub repository. Nothing was pushed or fetched.");
});

it("says where a push or fetch stopped on the other computer, and an older app's words for what it doesn't know", () => {
  expect(["git-folder-refused", "github-denied", "github-unreachable", "git-stopped"].map(reason => panelFailure(reason).message)).toEqual([
    "This repository shares its Git data with another folder, so Zeros can’t push or fetch here. Nothing was pushed or fetched. Use a full clone instead.",
    "GitHub didn’t accept the access for this repository. Nothing was pushed or fetched. Check that the Zeros GitHub App may use it, then try again.",
    "This computer couldn’t reach GitHub. Nothing was pushed or fetched. Check its internet connection, then try again.",
    "Git stopped with an error on this computer. Nothing was pushed or fetched. Its log says where.",
  ]);
  expect(panelFailure("outcome-unknown").message).toBe("No answer came back. This may have already happened. Check its status before trying again.");
});

it("shows a refusal as a toast", async () => {
  h.push.mockRejectedValueOnce(new Error("GitHub has newer commits. Pull them first."));
  const row = await show();
  await row.press();
  expect(h.error).toHaveBeenCalledExactlyOnceWith("GitHub has newer commits. Pull them first.");
});
