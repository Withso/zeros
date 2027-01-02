// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

const HOST = "33333333-3333-4333-8333-333333333333";
let KEY = "";
const h = vi.hoisted(() => ({ bridge: null as never, listeners: new Set<() => void>(), push: vi.fn(async () => {}), pull: vi.fn(async () => {}), error: vi.fn(), refresh: 0, chat: null as string | null, look: vi.fn(), act: vi.fn(), archive: vi.fn(async () => {}), target: vi.fn(async () => ({ baseBranch: "", conflicts: [] })), open: vi.fn(async () => {}), ask: null as unknown as (op: string) => Promise<never> }));
vi.mock("../../../features/team/control-plane", async original => ({ ...await original<object>(), controlPlane: { remotePullRequest: h.look, remotePullRequestAct: h.act } }));
vi.mock("../../../shared/lib/element-activity", async original => ({ ...await original<object>(), documentIsForeground: () => c.front, observeForeground: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge, watchRemoteActivity: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../platform/app", async original => ({ ...await original<object>(), shellOpenUrl: h.open }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<object>(), useNativeRuntime: () => ({ ready: true }) }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), gitPush: h.push, gitPull: h.pull, gitChangeTargetBranch: h.target, gitListRemoteBranches: async () => [{ name: "main" }, { name: "release" }],
  // As the shared panels get them: from what the computer answers.
  gitStatus: () => h.ask("git.status"), gitChangeCounts: () => h.ask("git.changeCounts"), gitHasChanges: async () => (await h.ask("git.hasChanges") as { hasChanges: boolean }).hasChanges }));
vi.mock("../../../features/remote-hosts/computers-gate", () => ({ computersActive: () => true, useComputersActive: () => true }));
vi.mock("../../../state/archive-actions", () => ({ useArchiveWorkspace: () => h.archive }));
vi.mock("../../use-git-refresh-key", async original => ({ ...await original<object>(), useGitRefreshKey: () => h.refresh, triggerGitRefresh: () => {} }));
vi.mock("../../../state/workspace-store", async original => ({ ...await original<object>(), useActiveChatId: () => h.chat }));
vi.mock("../../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: { error: h.error, warning: vi.fn(), success: vi.fn() } }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label?: string; children: ReactElement }) => label ? cloneElement(children, { "data-reason": label }) : children }));

import { panelFailure } from "../../../platform/bridge/remote-unavailable";
import { remotePanelRequest } from "../../../platform/bridge/remote-panel-requests";
import { autoMergeWhenReady } from "../../../platform/merge-preferences";
import { PrStatusRow } from "../pr-status-row";
import { useRemoteCheckout } from "../remote-checkout";
import { expectRemotePullRequest } from "../remote-pull-request";
import { AGENT_WORKING_REASON } from "../use-agent-working";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { chooseForNewRemoteChat, isNewRemoteChat, newRemoteChat } from "../../../state/remote-new-chats";
import { useWorkspaceStore } from "../../../state/workspace-store";

const lists = new Map<unknown, unknown>();
const EVERYTHING = ["read", "edit", "commit-local", "push-publish", "run-agent"];
/** What the computer answers. */
let c: { connected: boolean; key: number; capabilities: string[]; github: string | null; uncommitted: number; all: number; tracking: { ahead: number; behind: number } | null; agentsPush: boolean; operation?: { kind: string }; choice: object;
  revision: number; fails: boolean; works: boolean; acts: unknown[]; operated: unknown[]; refuses: boolean; failing: string; agents: unknown[]; base: string; published: string; front: boolean; archives: string | null; branches: string[] };
const CLAUDE = { provider: "claude", allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", unavailable: [] };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of [h.archive, h.push, h.pull, h.error, h.target, h.open]) mock.mockClear();
  h.look.mockReset().mockResolvedValue({ pullRequest: null });
  // GitHub's part isn't there unless a test says so.
  h.act.mockReset().mockRejectedValue(new Error("away"));
  // What is known of a workspace outlives the row.
  const workspaceId = crypto.randomUUID();
  KEY = `remote://${HOST}/${workspaceId}`;
  h.chat = `remote:${HOST}:${workspaceId}:55555555-5555-4555-8555-555555555555`;
  c = { connected: true, key: 1, capabilities: EVERYTHING, github: "acme/web", uncommitted: 0, all: 1, tracking: { ahead: 0, behind: 0 }, agentsPush: true, revision: 3, fails: false, works: false, acts: [], operated: [], refuses: false, failing: "",
    agents: [CLAUDE], base: "main", published: "fix-login", front: true, archives: null, branches: ["origin/HEAD", "origin/main"], choice: { modeId: "plan", modelId: null } };
  const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
    "git.hasChanges": () => ({ changed: c.uncommitted > 0 }), "git.status": () => ({ operation: c.operation ?? null, indexFingerprint: "i", files: [], untracked: [], truncated: false }),
    "git.changeCounts": () => ({ all: c.all, uncommitted: c.uncommitted, staged: 0, unstaged: 0 }),
    "git.target": params => ({ base: c.base, ...(params.published === true && { published: c.published }), ...(params.tracking === true && { tracking: c.tracking, agentsPush: c.agentsPush }) }),
  };
  answers["git.remoteBranches"] = () => ({ names: c.branches });
  const host = {
    target: { hostId: HOST, workspaceId },
    supports: async (operation: string, revision: number) => operation !== "git.target" || revision <= c.revision,
    access: async () => ({ github: c.github, may: { agents: c.capabilities.includes("run-agent"), capabilities: c.capabilities } }),
    read: async (operation: string, params = {}) => { if (c.fails || !c.connected || c.failing === operation) throw new Error("gone"); return answers[operation]!(params); },
  };
  h.ask = async op => (await remotePanelRequest({ type: "WORKSPACE_REQUEST", op, params: { workspaceId: KEY } } as never)!(host as never)).result as never;
  h.bridge = {
    accessKey: () => `${c.key} ${c.connected}`, connected: () => c.connected, host: () => ({ name: "studio", organizationId: null }), activity: () => c.works ? "working" : null,
    agentLists: { answered: () => true, refresh: async () => {}, view: () => lists.get(c.agents) ?? lists.set(c.agents, { agents: c.agents, checkedAt: 1 }).get(c.agents) },
    operate: async (_to: unknown, operation: string, params: unknown) => { if (c.refuses) return { ok: false, reason: "refused" }; c.operated.push([operation, params]); return { ok: true }; },
    queues: { view: () => ({ choice: c.choice }), act: async (_chat: string, action: unknown) => { c.acts.push(action); } },
    panelHost: () => host, rows: { subscribe: () => () => {} }, mayChange: (to: string, operation: string) => to === KEY && operation === "workspace.archive" ? c.archives : null,
  } as never;
});
const row = () => ({ id: KEY, path: KEY, repoRoot: KEY, repoSlug: KEY, placement: "remote", branch: "fix-login", baseBranch: "", prNumber: null, prState: null, prUrl: null }) as never;
const element = () => createElement(PrStatusRow, { workspace: row(), originUrl: null, active: true });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

async function show() {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const render = async () => { await act(async () => root.render(element())); for (let i = 0; i < 4; i++) await settle(); };
  await render();
  const found = <T extends Element = HTMLButtonElement>(query: string) => parent.querySelector<T>(query);
  return {
    parent,
    /** Something happened there, or to the connection. */
    async after(change: Partial<typeof c>) { Object.assign(c, change); h.refresh++; await act(async () => { for (const listener of [...h.listeners]) listener(); }); await render(); },
    get target() { return found("[aria-label='Change target branch']"); },
    get chip() { return found("[data-pr-view-chip]"); },
    get menu() { return found("[aria-label='More PR options']"); },
    /** The row's one action beside those. */
    get button() { return [...parent.querySelectorAll<HTMLButtonElement>("button")].find(button => ![this.target, this.chip, this.menu].includes(button)); },
    get text() { return this.button?.textContent ?? ""; },
    /** What the bar of a pull request says. */
    get state() { return this.chip?.nextElementSibling?.textContent ?? null; },
    /** Null: it can be pressed. */
    get off() { const { button } = this; return button?.disabled || button?.getAttribute("aria-disabled") === "true" ? button.closest<HTMLElement>("[data-reason]")?.dataset.reason ?? "" : null; },
    async press() { await act(async () => this.button!.click()); await settle(); },
  };
}
const open = (state = "open") => h.look.mockResolvedValue({ pullRequest: { number: 12, state } });

it("has this Mac's row without a pull request: its branch, the target and Create PR", async () => {
  const shown = await show();
  expect([shown.parent.textContent, shown.target!.textContent, shown.text, shown.off]).toEqual(["fix-loginorigin/mainCreate PR", "origin/main", "Create PR", null]);
  await shown.press();
  expect(c.acts).toMatchObject([{ do: "save", text: "Open a pull request.", modeId: "plan" }]);
});

it("names the target branch only where the repository there has an origin", async () => {
  // GitHub isn't its remote, but it has one.
  Object.assign(c, { github: null });
  const shown = await show();
  expect(shown.target?.textContent).toBe("origin/main");
  await shown.after({ branches: [] });
  expect([shown.parent.textContent, shown.target]).toEqual(["fix-login", null]);
  await shown.after({ branches: ["upstream/main"] });
  expect(shown.target).toBeNull();
});

it("has its menu with what works there: a draft by the agent, and GitHub's own page", async () => {
  const shown = await show(), items = () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
  const choose = async (label: string) => {
    await act(async () => shown.menu!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const labels = items().map(item => item.textContent);
    await act(async () => items().find(item => item.textContent === label)!.click());
    await settle();
    return [labels, document.body.textContent!.includes("hooks")];
  };
  expect(await choose("Create draft PR")).toEqual([["Create draft PR", "Create PR manually"], false]);
  expect(c.acts).toMatchObject([{ text: "Open a draft pull request." }]);
  await choose("Create PR manually");
  expect(h.open).toHaveBeenCalledExactlyOnceWith("https://github.com/acme/web/compare/main...fix-login?expand=1");
});

it("goes on where this Mac's bar does: commit, resolve, push, pull, and then only that it's open", async () => {
  open();
  const shown = await show(), says = async (change: Partial<typeof c>) => { await shown.after(change); return [shown.state, shown.text, shown.off]; };
  expect([shown.state, shown.text, shown.target]).toEqual(["PR open", "", null]);
  expect(await says({ uncommitted: 2 })).toEqual(["Uncommitted changes", "Commit & Push", null]);
  await shown.press();
  expect(await says({ operation: { kind: "merge" } })).toEqual(["Merge conflicts", "Resolve", null]);
  await shown.press();
  expect(c.acts.map(sent => (sent as { text: string }).text)).toEqual([expect.stringMatching(/^Commit and push all changes/), expect.stringMatching(/^Merge the remote branch \(main\).*push/)]);
  expect(await says({ operation: undefined, uncommitted: 0, tracking: { ahead: 2, behind: 0 } })).toEqual(["Ahead by 2 commits", "Push", null]);
  await shown.press();
  expect(h.push).toHaveBeenCalledExactlyOnceWith({ workspaceId: KEY });
  expect(await says({ tracking: { ahead: 0, behind: 1 } })).toEqual(["Behind by 1 commit", "Pull", null]);
  await shown.press();
  expect(h.pull).toHaveBeenCalledExactlyOnceWith({ workspaceId: KEY });
  expect(await says({ tracking: { ahead: 2, behind: 1 } })).toEqual(["2 ahead and 1 behind", "Pull", null]);
  // Its checks aren't known, so it never sounds ready.
  expect(await says({ tracking: { ahead: 0, behind: 0 } })).toEqual(["PR open", "", null]);
});

it("only commits where agents can't push", async () => {
  open();
  Object.assign(c, { agentsPush: false, uncommitted: 1 });
  const shown = await show();
  expect(shown.text).toBe("Commit");
  await shown.press();
  await shown.after({ operation: { kind: "merge" } });
  await shown.press();
  expect(c.acts).toMatchObject([{ text: "Commit all changes." }, { text: "Resolve the merge conflicts in this workspace. Then, commit your changes." }]);
});

it("says no more than a somewhat older computer knows", async () => {
  open();
  Object.assign(c, { revision: 2, tracking: { ahead: 3, behind: 0 } });
  const shown = await show();
  expect([shown.state, shown.text]).toEqual(["PR open", ""]);
  await shown.after({ uncommitted: 1 });
  expect([shown.state, shown.text]).toEqual(["Uncommitted changes", "Commit"]);
});

it("shows a draft, a closed and a merged one, without a button while GitHub is away", async () => {
  open("draft");
  const shown = await show(), turn = async () => { await shown.after({ works: true }); await shown.after({ works: false }); return [shown.state, shown.text]; };
  expect([shown.state, shown.text]).toEqual(["Draft PR open", ""]);
  open("closed");
  expect(await turn()).toEqual(["Closed", ""]);
  open("merged");
  expect(await turn()).toEqual(["Merged", ""]);
  await act(async () => shown.chip!.click());
  expect(h.open).toHaveBeenCalledExactlyOnceWith("https://github.com/acme/web/pull/12");
});

it("archives a merged or closed one's workspace there, once that computer can and this person may", async () => {
  open();
  const shown = await show();
  expect((await shown.after({ archives: "yes" }), shown.text)).toBe("");
  for (const state of ["closed", "merged"]) {
    open(state);
    await shown.after({ archives: null, works: true });
    await shown.after({ works: false });
    expect(shown.text).toBe("");
    await shown.after({ archives: "not-connected" });
    expect(shown.text).toBe("");
    await shown.after({ archives: "yes" });
    expect([shown.text, shown.off]).toEqual(["Archive", null]);
    h.archive.mockClear();
    await shown.press();
    expect(h.archive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: KEY, path: KEY, placement: "remote" }));
  }
});

const HEAD = "a".repeat(40), BASE = "b".repeat(40), URL12 = "https://github.com/acme/web/pull/12";
/** What Zeros answers for GitHub, and what it is asked to change. */
function github(change: object = {}) {
  const pr = { number: 12, url: URL12, state: "ready", headSha: HEAD, baseSha: BASE, baseBranch: "main", headBranch: "fix-login", mergeableState: "clean", isMergeable: true, mergedAt: null, canMerge: true, allowedMergeMethods: ["squash"], ...change };
  const check = (conclusion: string | null) => ({ name: "build", status: conclusion ? "completed" : "in_progress", conclusion, required: true });
  const state = { pr, checks: [check("success")], check, fails: null as Error | null, changed: [] as unknown[] };
  h.act.mockImplementation(async ({ op, ...asked }: { op: string; params: { enable?: boolean } }) => {
    if (op === "gh.prGet") return { ...state.pr };
    if (op === "gh.prChecks") { const count = (value: string | null) => state.checks.filter(row => row.conclusion === value).length; return { total: state.checks.length, passed: count("success"), failed: count("failure"), pending: count(null), checks: state.checks }; }
    state.changed.push({ op, ...asked });
    if (state.fails) throw state.fails;
    if (op === "gh.prMerge") return { sha: "c".repeat(40) };
    if (op === "gh.prMarkReady") return Object.assign(state.pr, { state: "ready", mergeableState: "clean" });
    return Object.assign(state.pr, { autoMerge: asked.params.enable ? { method: "squash", enabledAt: 1 } : null }), { autoMerge: state.pr["autoMerge" as never] };
  });
  return state;
}
const PULL = { hostId: HOST, project: "acme/web", head: "fix-login" }, SEEN = { prNumber: 12, headSha: HEAD, baseSha: BASE };

it("merges what the row shows, and every view says so before GitHub's list does", async () => {
  open();
  const g = github(), shown = await show(), card = document.createElement("div"), root = createRoot(card);
  onTestFinished(() => act(() => root.unmount()));
  const Card = () => useRemoteCheckout(row(), false)?.workspace.prState ?? "nothing";
  await act(async () => root.render(createElement(Card)));
  expect(card.textContent).toBe("ready");
  expect([shown.state, shown.text, shown.off]).toEqual(["Ready to merge", "Merge", null]);
  await shown.press();
  expect(g.changed).toEqual([{ op: "gh.prMerge", ...PULL, params: { ...SEEN, method: "squash" } }]);
  expect([shown.state, shown.text, card.textContent, h.error.mock.calls]).toEqual(["Merged", "", "merged", []]);
});

it("marks a draft ready, lets it merge by itself and stops that", async () => {
  open("draft");
  const g = github({ state: "draft", mergeableState: "draft", canEnableAutoMerge: true }), shown = await show();
  expect([shown.state, shown.text]).toEqual(["Draft PR open", "Ready for review"]);
  await shown.press();
  expect([shown.state, shown.text]).toEqual(["Ready to merge", "Merge"]);
  autoMergeWhenReady.set(true);
  onTestFinished(() => autoMergeWhenReady.set(false));
  g.checks = [g.check(null)];
  await shown.after({});
  expect([shown.state, shown.text]).toEqual(["1 check pending…", "Auto-merge"]);
  await shown.press();
  await shown.after({});
  expect([shown.state, shown.text]).toEqual(["Auto-merge on· waiting for 1 check", "Cancel"]);
  await shown.press();
  await shown.after({});
  expect(shown.text).toBe("Auto-merge");
  expect(g.changed).toEqual([{ op: "gh.prMarkReady", ...PULL, params: SEEN }, { op: "gh.prAutoMerge", ...PULL, params: { ...SEEN, enable: true, method: "squash" } },
    { op: "gh.prAutoMerge", ...PULL, params: { ...SEEN, enable: false } }]);
});

it("offers what changes the pull request only to who may publish there, also while that computer is away", async () => {
  open();
  const g = github();
  c.capabilities = ["read", "edit", "commit-local", "run-agent"];
  const shown = await show();
  expect([shown.state, shown.text]).toEqual(["Ready to merge", ""]);
  await shown.after({ capabilities: EVERYTHING });
  expect(shown.text).toBe("Merge");
  // It takes no part in a merge.
  await shown.after({ connected: false });
  expect(shown.text).toBe("Merge");
  await shown.press();
  expect(g.changed).toHaveLength(1);
});

it("says who may not merge on GitHub, and why GitHub or Zeros refused", async () => {
  open();
  const g = github({ canMerge: false }), shown = await show();
  expect([shown.text, shown.off]).toEqual(["Merge", "You don't have permission to merge in acme/web"]);
  g.pr.canMerge = true;
  await shown.after({});
  const refused = async (code: string, message: string) => { h.error.mockClear(); g.fails = Object.assign(new Error(message), { code }); await shown.press(); return h.error.mock.lastCall as [string, { description: string; action?: { label: string } }]; };
  expect(await refused("github_merge_blocked", "GitHub requires reviews.")).toEqual(["Couldn't merge PR", { description: "GitHub requires reviews." }]);
  expect(await refused("github_pr_changed", "x")).toMatchObject(["Couldn't merge PR", { action: { label: "Open on GitHub" } }]);
  expect(await refused("github_connection_required", "Connect GitHub.")).toMatchObject(["Couldn't merge PR", { description: "Connect GitHub.", action: { label: "Open GitHub settings" } }]);
  expect([shown.state, shown.text]).toEqual(["Ready to merge", "Merge"]);
});

it("shows failed checks on GitHub, and lets the agent bring the branch up to date only where it can", async () => {
  open();
  const g = github(), shown = await show();
  g.checks = [g.check("failure")];
  await shown.after({});
  expect([shown.state, shown.text]).toEqual(["1/1 check failed", "Show checks"]);
  await shown.press();
  expect(h.open).toHaveBeenCalledExactlyOnceWith(`${URL12}/checks`);
  g.checks = [g.check("success")];
  for (const [mergeableState, label, text] of [["behind", "Update branch", /^Merge origin\/main into this branch.*push/], ["dirty", "Resolve", /^Merge the remote branch \(main\).*push/]] as const) {
    Object.assign(g.pr, { mergeableState, isMergeable: mergeableState !== "dirty" });
    await shown.after({ agentsPush: false });
    expect([shown.text, shown.off]).toEqual([label, "Agents on this computer can't use GitHub."]);
    await shown.after({ agentsPush: true });
    c.acts.length = 0;
    await shown.press();
    expect(c.acts).toMatchObject([{ text: expect.stringMatching(text) }]);
  }
});

it("never sounds ready from half of GitHub's answer, and puts what its files say first", async () => {
  open();
  const g = github(), answer = h.act.getMockImplementation()!;
  h.act.mockImplementation(async asked => { if (asked.op === "gh.prChecks") throw new Error("away"); return answer(asked); });
  const shown = await show();
  expect([shown.state, shown.text]).toEqual(["PR open", ""]);
  h.act.mockImplementation(answer);
  await shown.after({});
  expect(shown.state).toBe("Ready to merge");
  await shown.after({ uncommitted: 1 });
  expect([shown.state, shown.text]).toEqual(["Uncommitted changes", "Commit & Push"]);
  expect(g.changed).toEqual([]);
});

it("goes by the branch's own name on GitHub", async () => {
  h.look.mockImplementation(async ({ head }) => ({ pullRequest: head === "other-name" ? { number: 12, state: "merged" } : null }));
  const shown = await show();
  expect(shown.text).toBe("Create PR");
  // It was renamed there: the pull request of the other name doesn't count for it.
  await shown.after({ published: "other-name" });
  await vi.waitFor(() => expect(shown.state).toBe("Merged"));
  expect(h.look.mock.calls.map(([asked]) => asked)).toEqual([{ hostId: HOST, project: "acme/web", head: "fix-login" }, { hostId: HOST, project: "acme/web", head: "other-name" }]);
  // Without an answer it goes on under the name it knows.
  await shown.after({ failing: "git.target" });
  expect(shown.state).toBe("Merged");
});

it("has no button where the repository isn't on GitHub", async () => {
  c.github = null;
  expect((await show()).parent.textContent).toBe("fix-loginorigin/main");
});

it("says why no pull request can be created yet, and sends nothing then", async () => {
  const shown = await show(), why = async (change: Partial<typeof c>) => { const before = { ...c }; await shown.after(change); const { text, off } = shown; await shown.press(); await shown.after(before); return [text, off]; };
  expect(await why({ all: 0 })).toEqual(["Create PR", "Nothing to PR yet — this branch has no changes"]);
  expect(await why({ revision: 0 })).toEqual(["Create PR", "Update Zeros on that computer to create a pull request."]);
  expect(await why({ capabilities: ["read", "edit", "push-publish"] })).toEqual(["Create PR", "This device needs permission to commit and run an agent."]);
  expect(await why({ capabilities: ["read", "edit", "commit-local", "run-agent"] })).toEqual(["Create PR", "This computer needs a GitHub repository and permission to publish."]);
  expect(await why({ works: true })).toEqual(["Create PR", AGENT_WORKING_REASON]);
  expect(await why({ connected: false })).toEqual(["Create PR", "Connect to the other computer first."]);
  expect(c.acts).toEqual([]);
  await shown.press();
  expect(c.acts).toHaveLength(1);
});

it("says why the bar's button is off, and does nothing then", async () => {
  open();
  const shown = await show(), why = async (change: Partial<typeof c>) => { const before = { ...c }; await shown.after(change); const { text, off } = shown; await shown.press(); await shown.after(before); return [text, off]; };
  const ahead = { tracking: { ahead: 1, behind: 0 } }, behind = { tracking: { ahead: 0, behind: 1 } };
  expect(await why({ ...ahead, works: true })).toEqual(["Push", AGENT_WORKING_REASON]);
  expect(await why({ ...ahead, capabilities: ["read", "edit", "commit-local"] })).toEqual(["Push", "This computer needs a GitHub repository and permission to publish."]);
  expect(await why({ ...behind, capabilities: ["read", "push-publish"] })).toEqual(["Pull", panelFailure("capability-not-granted").message]);
  expect(await why({ uncommitted: 1, capabilities: ["read", "edit"] })).toEqual(["Commit & Push", "This device needs permission to commit and run an agent."]);
  expect([h.push.mock.calls, h.pull.mock.calls, c.acts]).toEqual([[], [], []]);
  await shown.after(ahead);
  await shown.press();
  expect(h.push).toHaveBeenCalledOnce();
});

it("keeps what it knew through a failed read, a lost connection and while GitHub is away", async () => {
  open();
  c.tracking = { ahead: 1, behind: 0 };
  const shown = await show();
  expect([shown.state, shown.text, shown.off]).toEqual(["Ahead by 1 commit", "Push", null]);
  h.look.mockRejectedValue(new Error("away"));
  await shown.after({ fails: true });
  expect([shown.state, shown.text]).toEqual(["Ahead by 1 commit", "Push"]);
  await shown.after({ connected: false });
  expect([shown.state, shown.text, shown.off]).toEqual(["Ahead by 1 commit", "Push", "Connect to the other computer first."]);
  // Back with other access: what it was allowed before counts for nothing until the computer answers.
  await shown.after({ connected: true, key: 2 });
  await shown.press();
  expect(h.push).not.toHaveBeenCalled();
  await shown.after({ fails: false });
  expect([shown.text, shown.off, h.error.mock.calls]).toEqual(["Push", null, []]);
});

it("shows the pull request soon after the press on the card, while its agent goes on", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  c.works = true;
  const parent = document.createElement("div"), root = createRoot(parent), pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => { root.render(element()); await vi.advanceTimersByTimeAsync(0); });
  await pass(60_000);
  expect(h.look).not.toHaveBeenCalled();
  await act(async () => { expectRemotePullRequest(KEY); });
  await pass(4_000);
  open();
  await pass(3_000);
  expect(parent.textContent).toContain("PR open");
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
  let fail = () => {};
  h.look.mockReturnValue(new Promise((_, reject) => { fail = () => reject(new Error("away")); }));
  const shown = await show();
  expect(shown.text).toBe("");
  fail();
  await shown.after({});
  expect([shown.text, shown.off, h.error.mock.calls]).toEqual(["Create PR", null, []]);
});

it("looks once a minute while a pull request is open and the window is in front, once for all who show it, and otherwise not", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  open();
  const parent = document.createElement("div"), root = createRoot(parent);
  onTestFinished(() => act(() => root.unmount()));
  const minutes = (count: number) => act(async () => { await vi.advanceTimersByTimeAsync(count * 60_000); });
  const front = async (value: boolean) => { c.front = value; await act(async () => { for (const listener of [...h.listeners]) listener(); }); };
  await act(async () => { root.render(createElement("div", null, element(), element())); await vi.advanceTimersByTimeAsync(0); });
  expect(h.look).toHaveBeenCalledTimes(1);
  await minutes(3);
  expect(h.look).toHaveBeenCalledTimes(4);
  await front(false);
  await minutes(5);
  expect(h.look).toHaveBeenCalledTimes(4);
  open("merged");
  // Zeros is asked, so the other computer may be off.
  c.connected = false;
  await front(true);
  await minutes(5);
  expect(h.look).toHaveBeenCalledTimes(5);
  expect(parent.textContent).toContain("Merged");
});

it("lets nobody change the target who may not", async () => {
  const shown = await show();
  expect(shown.target!.disabled).toBe(false);
  await shown.after({ capabilities: ["read"] });
  expect(shown.target!.disabled).toBe(true);
  await shown.after({ revision: 0 });
  expect(shown.target).toBeNull();
});

it("asks from a chat nobody has written in yet, once its computer has the chat", async () => {
  const chat = newRemoteChat(KEY);
  useWorkspaceStore.getState().dispatch({ type: "ADD_CHAT", chat });
  h.chat = chat.id;
  c.agents = [{ ...CLAUDE, models: [{ id: "opus", name: "Opus" }] }];
  chooseForNewRemoteChat(chat.id, { modelId: "opus" });
  const shown = await show(), { id: chatId } = parseRemoteScopedId(chat.id)!;
  await shown.press();
  expect(c.operated).toMatchObject([["chats.upsert", { chat: { chatId, agentId: "claude", title: "Open a pull request" } }], ["AGENT_SET_MODEL", { chatId, modelId: "opus" }]]);
  expect(c.acts).toMatchObject([{ do: "save", text: "Open a pull request.", modelId: "opus" }]);
  expect(isNewRemoteChat(chat.id)).toBe(false);
});

it("asks with the chat's model and effort, and says that Fast is off", async () => {
  c.agents = [{ ...CLAUDE, models: [{ id: "opus", name: "Opus", efforts: ["low"], speeds: ["fast"] }] }];
  c.choice = { modeId: "plan", modelId: "opus", effort: "low" };
  useWorkspaceStore.getState().dispatch({ type: "ADD_CHAT", chat: { ...newRemoteChat(KEY), id: h.chat!, agentId: "claude" } });
  await (await show()).press();
  expect(c.acts).toMatchObject([{ do: "save", modeId: "plan", modelId: "opus", effort: "low", speed: "off" }]);
});

it("sends nothing from a new chat its computer refuses, without a ready agent or without a chat, and says why", async () => {
  const chat = newRemoteChat(KEY);
  useWorkspaceStore.getState().dispatch({ type: "ADD_CHAT", chat });
  h.chat = chat.id;
  c.refuses = true;
  const shown = await show(), said = () => (h.error.mock.lastCall as [string, { description: string }])[1].description;
  await shown.press();
  expect([c.acts, h.error.mock.calls.length, isNewRemoteChat(chat.id)]).toEqual([[], 1, true]);
  await shown.after({ refuses: false, agents: [{ ...CLAUDE, signIn: "signed-out" }] });
  await shown.press();
  expect([c.acts, said()]).toEqual([[], "Sign in an agent on studio first."]);
  h.chat = null;
  await shown.after({ agents: [CLAUDE] });
  await shown.press();
  expect([c.acts, said()]).toEqual([[], "Open or start a chat in this workspace first."]);
  // And the button is free again.
  h.chat = chat.id;
  await shown.after({});
  await shown.press();
  expect(c.acts).toHaveLength(1);
});

it("asks again by itself after a failed read, and shows no action before the first answer", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  c.fails = true;
  const parent = document.createElement("div"), root = createRoot(parent);
  onTestFinished(() => act(() => root.unmount()));
  await act(async () => { root.render(element()); await vi.advanceTimersByTimeAsync(0); });
  expect(parent.querySelectorAll("button")).toHaveLength(0);
  c.fails = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(parent.textContent).toBe("fix-loginorigin/mainCreate PR");
});

it("says that its computer is away, before anything was ever read", async () => {
  c.connected = false;
  const shown = await show();
  expect([shown.text, shown.off]).toEqual(["Create PR", "Connect to the other computer first."]);
});

it("says nothing when the person themselves chose Cancel in the GitHub question, and why else it didn't work", async () => {
  open();
  c.tracking = { ahead: 1, behind: 0 };
  h.push.mockRejectedValueOnce(panelFailure("github-declined"));
  const shown = await show();
  await shown.press();
  expect([h.push.mock.calls.length, h.error.mock.calls]).toEqual([1, []]);
  expect(panelFailure("github-declined").message).toBe("You chose not to use this GitHub repository. Nothing was pushed or fetched.");
  h.push.mockRejectedValueOnce(new Error("GitHub has newer commits. Pull them first."));
  await shown.after({});
  await shown.press();
  expect(h.error).toHaveBeenLastCalledWith("Couldn't push", expect.objectContaining({ description: "GitHub has newer commits. Pull them first." }));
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
