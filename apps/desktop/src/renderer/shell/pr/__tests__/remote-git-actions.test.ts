// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const HOST = "33333333-3333-4333-8333-333333333333", KEY = `remote://${HOST}/44444444-4444-4444-8444-444444444444`;
const h = vi.hoisted(() => ({ bridge: null as never, listeners: new Set<() => void>(), push: vi.fn(async () => {}), pull: vi.fn(async () => {}), error: vi.fn(), refresh: 0, chat: null as string | null }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), gitPush: h.push, gitPull: h.pull }));
vi.mock("../../../features/settings/internal-features", async original => ({ ...await original<object>(), useInternalFeatureActive: () => true }));
vi.mock("../../use-git-refresh-key", () => ({ useGitRefreshKey: () => h.refresh, triggerGitRefresh: () => {} }));
vi.mock("../../conversation/workspace-branch-label", () => ({ WorkspaceBranchLabel: () => null, useCheckedOutBranch: () => ({ data: "topic" }), renameCheckedOutBranch: vi.fn() }));
vi.mock("../../../state/workspace-store", async original => ({ ...await original<object>(), selectActiveChatForFolder: () => h.chat, selectMostRecentChatForFolder: () => null }));
vi.mock("../../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: { error: h.error, warning: vi.fn(), success: vi.fn() } }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label?: string; children: ReactElement }) => label ? cloneElement(children, { "data-reason": label }) : children }));

import { panelFailure } from "../../../platform/bridge/remote-unavailable";
import { RemoteGitActions } from "../remote-git-actions";
import { AGENT_WORKING_REASON } from "../use-agent-working";

const EVERYTHING = ["read", "edit", "commit-local", "push-publish", "run-agent"];
/** What the computer answers. */
let c: { connected: boolean; key: number; capabilities: string[]; github: string | null; changed: boolean; head: string; all: number; operation?: unknown; publication: Record<string, unknown>; fails: boolean; turnId: string | null; acts: unknown[] };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of [h.push, h.pull, h.error]) mock.mockClear();
  h.chat = `remote:${HOST}:44444444-4444-4444-8444-444444444444:55555555-5555-4555-8555-555555555555`;
  c = { connected: true, key: 1, capabilities: EVERYTHING, github: "acme/web", changed: false, head: "b", all: 1, publication: {}, fails: false, turnId: null, acts: [] };
  const answers: Record<string, () => unknown> = {
    "git.hasChanges": () => ({ changed: c.changed }), "git.status": () => ({ operation: c.operation, files: [] }),
    "git.log": () => ({ commits: [{ sha: c.head }] }), "git.changeCounts": () => ({ all: c.all }),
  };
  h.bridge = {
    accessKey: () => String(c.key), connected: () => c.connected,
    queues: { subscribe: () => () => {}, view: () => ({ turnId: c.turnId, choice: { modeId: "plan", modelId: null } }), act: async (_chat: string, action: unknown) => { c.acts.push(action); } },
    panelHost: () => ({
      publication: c.publication, supports: async () => true, access: async () => ({ github: c.github, may: { agents: c.capabilities.includes("run-agent"), capabilities: c.capabilities } }),
      read: async (operation: string) => { if (c.fails) throw new Error("gone"); return answers[operation]!(); },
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
    buttons: () => [...parent.querySelectorAll<HTMLButtonElement>("button")],
    get text() { return this.buttons().map(button => button.textContent).filter(Boolean).join(); },
    get off() { return this.buttons()[0]!.getAttribute("aria-disabled") === "true" ? this.buttons()[0]!.dataset.reason ?? "" : null; },
    async press() { await act(async () => this.buttons()[0]!.click()); await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); },
  };
}

it("offers the one thing the workspace needs: resolve, commit, pull, push, then a Create PR that isn't there yet", async () => {
  const row = await show();
  expect([row.text, row.off]).toEqual(["Push", null]);
  Object.assign(c.publication, { project: "acme/web", sha: "a", newer: true });
  await row.after({});
  expect(row.text).toBe("Pull");
  await row.after({ changed: true });
  expect(row.text).toBe("Commit");
  await row.after({ operation: { kind: "merge" } });
  expect(row.text).toBe("Resolve");
  Object.assign(c.publication, { sha: "b", newer: false });
  await row.after({ operation: undefined, changed: false });
  expect([row.text, row.off]).toEqual(["Create PR", "This isn't available in a workspace on another computer yet."]);
  expect(row.buttons()).toHaveLength(2);
  await row.press();
  expect([h.push.mock.calls, h.pull.mock.calls, c.acts]).toEqual([[], [], []]);
});

it("pushes and pulls directly, and asks the agent to commit or resolve with the chat's own choice", async () => {
  const row = await show();
  await row.press();
  expect(h.push).toHaveBeenCalledExactlyOnceWith({ workspaceId: KEY });
  Object.assign(c.publication, { project: "acme/web", sha: "a", newer: true });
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

it("says nothing when the person themselves chose Cancel in the GitHub question", async () => {
  h.push.mockRejectedValueOnce(panelFailure("github-declined"));
  const row = await show();
  await row.press();
  expect(h.push).toHaveBeenCalledOnce();
  expect(h.error).not.toHaveBeenCalled();
  expect(panelFailure("github-declined").message).toBe("You chose not to use this GitHub repository. Nothing was pushed or fetched.");
});

it("shows a refusal as a toast", async () => {
  h.push.mockRejectedValueOnce(new Error("GitHub has newer commits. Pull them first."));
  const row = await show();
  await row.press();
  expect(h.error).toHaveBeenCalledExactlyOnceWith("GitHub has newer commits. Pull them first.");
});
