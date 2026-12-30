// @vitest-environment jsdom
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubIssue, GithubIssueList } from "@zeros/protocol/github-issues";
import type { RepoRemote } from "../../../platform/git";
import type { Project } from "../../../state/projects-store";

const h = vi.hoisted(() => ({
  catalog: vi.fn(), prs: vi.fn().mockResolvedValue([]),
  local: { list: vi.fn(), read: vi.fn() }, cloud: { list: vi.fn(), read: vi.fn() },
  remote: { name: "origin", url: "https://github.com/acme/atlas", isGitHub: true } as RepoRemote | null,
  toast: { error: vi.fn(), info: vi.fn() },
}));
vi.mock("../../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: h.toast }));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "connected" }));
vi.mock("../../../features/repositories/repository-icon", () => ({ RepositoryIcon: () => null }));
vi.mock("../../../platform/git", async original => {
  const branch = { name: "main", isDefault: true, worktreePath: null, lastCommitDate: 0 };
  return {
    ...await original<object>(), gitListAllBranches: async () => [branch], ghPrList: h.prs,
    gitRepoBranchCatalog: async (args: { fetch: boolean }) => {
      h.catalog(args.fetch);
      return {
        remotes: h.remote ? [h.remote] : [], effectiveRemote: h.remote?.name, listedRemote: h.remote?.name,
        remoteExists: true, baseExplicit: false, effectiveBase: "main", detectedDefault: "main",
        branchSource: "remote", branches: [branch],
      };
    },
  };
});
vi.mock("../../../platform/github-issues", async original => ({ ...await original<object>(), LOCAL_ISSUES: h.local, readCloudIssues: h.cloud.list, readCloudIssue: h.cloud.read }));
vi.mock("../../../platform/cloud-source-direct", async original => ({ ...await original<object>(), readCloudSourceBranches: async () => [{ name: "main", isDefault: true }], readCloudSourcePrs: async () => [] }));

import { GithubAccessError } from "../../../platform/github-issues";
import { createBranchCatalogCache, createRemoteCatalogCache, openPrsCache, githubIssuesCache } from "../../../state/read-caches";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { CloudComputerSourcePicker } from "../cloud-computer-source";
import { CreateFromSource, LocalCreateTarget } from "../create-from-source";

const createdAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
const row = (number: number, title: string) => ({ number, title, createdAt });
const ISSUES: GithubIssueList = { issues: [row(30, "Logout fails"), row(28, "Login fails on Safari")] };
const whole = (number: number): GithubIssue => ({ ...row(number, "Login fails on Safari"), url: `https://github.com/acme/atlas/issues/${number}`, state: "open", author: "mira", labels: [], body: "It fails.", comments: [], omittedComments: 0 });
const place = { onPick: vi.fn(), onOpenSettings: vi.fn() }, onChange = vi.fn();
const project = { id: "atlas", name: "atlas", repoRoot: "/code/atlas", repoSlug: "atlas", originUrl: "https://github.com/acme/atlas" } as Project;

const local = () => createElement(CreateFromSource, { project, value: null, onChange, issueActions: place });
const cloudKey = (organization: string) => JSON.stringify(["ada", organization, "acme/atlas", "acme", "atlas"]);
const cloud = (organization = "org-1", issueActions: typeof place | null = place) => createElement(CloudComputerSourcePicker, {
  readKey: cloudKey(organization), repository: { owner: "acme", name: "atlas" }, defaultBranch: "main", value: null, onChange, active: true, disabled: false, ...(issueActions && { issueActions }) });

let root: Root, host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  h.prs.mockReset().mockResolvedValue([]);
  h.remote = { name: "origin", url: "https://github.com/acme/atlas", isGitHub: true };
  for (const cache of [githubIssuesCache, openPrsCache, createBranchCatalogCache, createRemoteCatalogCache]) cache.clear();
  for (const mock of [place.onPick, place.onOpenSettings, onChange, h.toast.error, h.toast.info]) mock.mockReset();
  for (const reads of [h.local, h.cloud]) { reads.list.mockReset().mockResolvedValue(ISSUES); reads.read.mockReset().mockImplementation(async (...args: unknown[]) => whole(args.at(-1) as number)); }
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const settle = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const render = async (element: ReactElement) => { await act(async () => root.render(createElement(TooltipProvider, { delayDuration: 0 } as never, element))); await settle(); };
const tab = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("[role=tab]")].find(node => node.textContent === name);
const openIssues = async () => {
  await act(async () => document.querySelector<HTMLElement>("[data-create-source-trigger]")!.click());
  await act(async () => { tab("Issues")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await settle();
};
const panel = () => document.querySelector<HTMLElement>("[role=tabpanel][data-state=active]")!;
const rows = () => [...panel().querySelectorAll<HTMLButtonElement>("[data-source-row]")];
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(node => node.textContent === text || node.getAttribute("aria-label") === text);
const click = async (node: HTMLElement | undefined) => { await act(async () => node!.click()); await settle(); };
const search = async (text: string) => {
  const input = document.querySelector<HTMLInputElement>("[role=dialog] input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

it("reads both lists at the configured alias's GitHub URL and keeps its remote name for checkout", async () => {
  const githubUrl = "https://github.com/team/project";
  h.remote = { name: "upstream", url: "git@work:team/project.git", isGitHub: true, githubUrl };
  h.prs.mockResolvedValueOnce([{ number: 42, title: "Fix", headBranch: "fix", url: githubUrl + "/pull/42" }]);
  await render(local());
  await openIssues();
  expect(h.local.list).toHaveBeenCalledWith(githubUrl, "");
  await act(async () => { tab("Pull requests")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await settle();
  expect(h.prs).toHaveBeenCalledWith({ originUrl: githubUrl, state: "open" });
  await click(rows()[0]);
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ localPullRequest: expect.objectContaining({ remote: "upstream", number: 42 }) }));
});

it("keeps access failures distinct from an empty list on retry with a direct remote", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  h.prs.mockRejectedValue(new Error("Repository access denied."));
  await render(local());
  await click(document.querySelector<HTMLElement>("[data-create-source-trigger]")!);
  await act(async () => { tab("Pull requests")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(panel().textContent).toContain("Repository access denied.");
  h.prs.mockReset().mockResolvedValue([]);
  await click(button("Try again"));
  expect(panel().textContent).toContain("No open pull requests on this repo.");
  expect(h.prs).toHaveBeenCalledWith({ originUrl: project.originUrl, state: "open" });
});

describe.each([["This Mac", local, h.local], ["Cloud", cloud, h.cloud]] as const)("the Issues tab on %s", (_, picker, reads) => {
  it("lists the open ones, and the picked one goes to the message without changing the branch", async () => {
    await render(picker());
    expect(reads.list).not.toHaveBeenCalled();
    await openIssues();
    expect(rows().map(node => node.textContent)).toEqual(["#30 · Logout fails3d ago", "#28 · Login fails on Safari3d ago"]);
    expect(document.querySelector("[role=dialog] input")!.getAttribute("placeholder")).toBe("Search by title or number");
    let answer!: (issue: GithubIssue) => void;
    reads.read.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    await click(rows()[1]);
    const busy = () => rows().map(node => [node.getAttribute("aria-busy"), node.getAttribute("aria-pressed"), !!node.querySelector("[data-slot=spinner], .animate-spin, [role=status]")]);
    expect(busy()).toEqual([[null, null, false], ["true", "true", false]]);
    await click(rows()[1]);
    expect(reads.read).toHaveBeenCalledOnce();
    expect(place.onPick).not.toHaveBeenCalled();
    await act(async () => answer(whole(28)));
    await settle();
    expect(place.onPick.mock.calls).toEqual([[whole(28)]]);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(h.toast.info).not.toHaveBeenCalled();
  });

  it("attaches only the last pick, and nothing once the menu is closed", async () => {
    await render(picker());
    await openIssues();
    const answers: ((issue: GithubIssue) => void)[] = [];
    reads.read.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    await click(rows()[0]);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    expect(h.toast.info.mock.calls).toEqual([["Issue #30 wasn't attached."]]);
    await act(async () => answers[0]!(whole(30)));
    expect(place.onPick).not.toHaveBeenCalled();
    await openIssues();
    expect(rows().some(node => node.getAttribute("aria-busy"))).toBe(false);
    await click(rows()[0]);
    await click(rows()[1]);
    await act(async () => answers[2]!(whole(28)));
    await act(async () => answers[1]!(whole(30)));
    expect(place.onPick.mock.calls).toEqual([[whole(28)]]);
    expect(h.toast.info).toHaveBeenCalledOnce();
  });

  it("keeps the list when the picked one can't be read", async () => {
    reads.read.mockRejectedValueOnce(new Error("This issue is no longer in this repository."));
    await render(picker());
    await openIssues();
    await click(rows()[1]);
    expect(h.toast.error.mock.calls).toEqual([["This issue is no longer in this repository.", { action: undefined }]]);
    expect(rows().map(node => node.getAttribute("aria-busy"))).toEqual([null, null]);
    reads.read.mockRejectedValueOnce(new GithubAccessError("No access."));
    await click(rows()[1]);
    h.toast.error.mock.calls[1]![1].action.onClick();
    expect(place.onOpenSettings).toHaveBeenCalledOnce();
    await click(rows()[1]);
    expect(place.onPick).toHaveBeenCalledOnce();
  });

  it("searches what it has, and asks GitHub only where there are more", async () => {
    await render(picker());
    await openIssues();
    await search("safari");
    await settle(350);
    expect(rows().map(node => node.title)).toEqual(["#28 · Login fails on Safari"]);
    await search("no such");
    expect(panel().textContent).toBe("No open issues match your search.");
    expect(reads.list).toHaveBeenCalledOnce();
    reads.list.mockImplementation(async (...args: unknown[]) => args.at(-1) ? { issues: [row(4, "Old safari report")] } : { ...ISSUES, more: true });
    await search("");
    await click(button("Refresh sources"));
    expect(panel().querySelector("[role=note]")!.textContent).toBe("These are the newest 2. Search to find older ones.");
    await search("saf");
    expect(panel().querySelector("[role=note]")).toBeNull();
    await search("safari");
    expect(rows().map(node => node.title)).toEqual(["#28 · Login fails on Safari"]);
    await settle(350);
    expect(rows().map(node => node.title)).toEqual(["#28 · Login fails on Safari", "#4 · Old safari report"]);
    expect(reads.list.mock.calls.map(args => args.at(-1))).toEqual(["", "", "safari"]);
  });

  it("says why there is nothing to pick", async () => {
    reads.list.mockResolvedValue({ issues: [] });
    await render(picker());
    await openIssues();
    expect(panel().textContent).toBe("No open issues on this repo.");
    reads.list.mockResolvedValue({ issues: [], off: true });
    await click(button("Refresh sources"));
    expect(panel().textContent).toBe("Issues are turned off in this repository.");
  });

  it("leads to the settings where GitHub refuses the connection", async () => {
    reads.list.mockRejectedValue(new GithubAccessError("Your GitHub connection can't read issues in this repository."));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await render(picker());
    await openIssues();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(panel().querySelector("[role=alert]")!.textContent).toBe("Your GitHub connection can't read issues in this repository.");
    await act(async () => button("Open GitHub settings")!.click());
    expect(place.onOpenSettings).toHaveBeenCalledOnce();
  });

  it("shows nothing from before once GitHub refuses", async () => {
    await render(picker());
    await openIssues();
    expect(rows()).toHaveLength(2);
    reads.list.mockRejectedValue(new GithubAccessError("No access."));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => button("Refresh sources")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(rows()).toHaveLength(0);
    expect(panel().querySelector("[role=alert]")!.textContent).toBe("No access.");
  });

  it("reads them on the way to the menu when it will open at them", async () => {
    localStorage.setItem("zeros:create-source-tab:v1", JSON.stringify({ local: "issues", cloud: "issues" }));
    await render(picker());
    await act(async () => document.querySelector<HTMLElement>("[data-create-source-trigger]")!.focus());
    expect(reads.list).toHaveBeenCalledOnce();
    await act(async () => document.querySelector<HTMLElement>("[data-create-source-trigger]")!.click());
    await settle();
    expect(rows()).toHaveLength(2);
    expect(reads.list).toHaveBeenCalledOnce();
  });
});

it("keeps one organization's issues from another", async () => {
  h.cloud.list.mockImplementation(async (organization: string) => ({ issues: [row(1, `Of ${organization}`)] }));
  await render(cloud("org-1"));
  await openIssues();
  expect(rows().map(node => node.title)).toEqual(["#1 · Of org-1"]);
  let answer!: (issue: GithubIssue) => void;
  h.cloud.read.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  await click(rows()[0]);
  await render(cloud("org-2"));
  expect(rows().map(node => node.title)).toEqual(["#1 · Of org-2"]);
  h.cloud.read.mockReturnValueOnce(new Promise(() => {}));
  await click(rows()[0]);
  await act(async () => answer(whole(1)));
  expect(place.onPick).not.toHaveBeenCalled();
});

it("offers none where the message takes no files", async () => {
  await render(cloud("org-1", null));
  await act(async () => document.querySelector<HTMLElement>("[data-create-source-trigger]")!.click());
  expect(tab("Pull requests")).toBeTruthy();
  expect(tab("Issues")).toBeUndefined();
});

it.each([
  [{ name: "origin", url: "git@unknown:team/project.git", isGitHub: false }, "This repository's remote isn't on GitHub"],
  [{ name: "origin", url: "https://gitlab.com/acme/atlas", isGitHub: false }, "This repository's remote isn't on GitHub"], [null, "This repository isn't on GitHub"],
])("greys the tab for a repository that isn't on GitHub, says why to the keyboard too, and opens at its branches", async (remote, why) => {
  localStorage.setItem("zeros:create-source-tab:v1", JSON.stringify({ local: "issues" }));
  h.remote = remote;
  await render(local());
  await act(async () => document.querySelector<HTMLElement>("[data-create-source-trigger]")!.click());
  await settle();
  const open = () => document.querySelector("[role=tab][data-state=active]")!.getAttribute("aria-label");
  expect([tab("Issues")!, tab("Pull requests")!].map(node => [node.getAttribute("aria-disabled"), node.getAttribute("aria-description")])).toEqual([["true", why], ["true", why]]);
  expect(open()).toBe("Local branches");
  await act(async () => document.querySelector<HTMLElement>("[role=tab][data-state=active]")!.focus());
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
  await settle(50);
  expect(document.activeElement).toBe(tab("Issues"));
  expect(document.querySelector("[role=tooltip]")?.textContent).toContain(why);
  expect(open()).toBe("Local branches");
  expect(h.local.list).not.toHaveBeenCalled();
});

it("leaves the caret in the message", async () => {
  function Page() {
    const [text, setText] = useState("");
    return createElement("div", null, createElement("textarea", { value: text, readOnly: true }),
      createElement(CreateFromSource, { project, value: null, onChange, issueActions: { ...place, onPick: () => { setText("Work on it"); document.querySelector("textarea")!.focus(); } } }));
  }
  await render(createElement(Page));
  await openIssues();
  await click(rows()[0]);
  await settle(50);
  expect(document.activeElement).toBe(document.querySelector("textarea"));
});

it.each(["source", "target"])("only downloads the full catalog on %s picker intent", async picker => {
  h.catalog.mockClear();
  await render(picker === "source" ? local() : createElement(LocalCreateTarget, {
    project, source: null, value: null, onChange, active: true, disabled: false,
  }));
  expect(h.catalog).toHaveBeenCalledWith(false);
  expect(h.catalog).not.toHaveBeenCalledWith(true);
  await click(document.querySelector<HTMLElement>(`[data-create-${picker}-trigger]`)!);
  expect(h.catalog).toHaveBeenCalledWith(true);
});
