// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  clone: vi.fn(),
  init: vi.fn(),
  inspect: vi.fn(),
  pick: vi.fn(),
}));
vi.mock("../../../features/team/team-store", async (original) => ({
  ...(await original<typeof import("../../../features/team/team-store")>()),
  useActiveOrganization: () => null,
  getActiveOrganizationSnapshot: () => null,
  useTeams: () => ({ me: null }),
}));
vi.mock("../../../features/team/cloud-workspace-pause", () => ({ useOrganizationCloudPaused: () => false }));
vi.mock("../../../platform/git", async (original) => ({
  ...(await original<typeof import("../../../platform/git")>()),
  workspaceClone: s.clone,
  workspaceInitRepo: s.init,
  workspaceInspectFolder: s.inspect,
  dialogPickFolder: s.pick,
}));
vi.mock("../../../state/use-projects", async (original) => ({
  ...(await original<typeof import("../../../state/use-projects")>()),
  notifyProjectsChanged: vi.fn(),
  notifyWorkspacesChanged: vi.fn(),
}));
vi.mock("../../../state/projects-store", async (original) => ({
  ...(await original<typeof import("../../../state/projects-store")>()),
  upsertProject: vi.fn(),
}));

import { getSetting, setSetting } from "../../../platform/settings";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { OpenGithubProjectDialog } from "../open-github-project";
import { QuickStartDialog } from "../quick-start";

const KEY = "project-parent-folder-v1";
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  s.clone.mockReset().mockResolvedValue({ repoRoot: "/code/zeros" });
  s.init.mockReset().mockResolvedValue({ repoRoot: "/code/new-app" });
  s.inspect.mockReset().mockResolvedValue({ isRepo: false });
  s.pick.mockReset().mockResolvedValue("/code");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

const show = (dialog: ReactElement) =>
  act(async () => root.render(createElement(TooltipProvider, null, dialog)));
const create = (open = true) => show(createElement(QuickStartDialog, { open, onOpenChange: () => {} }));
const github = (open = true) => show(createElement(OpenGithubProjectDialog, {
  open, onOpenChange: () => {}, initialUrl: "https://github.com/acme/zeros",
}));
const field = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(item => item.textContent?.trim().startsWith(label))!;
const click = (label: string) => act(async () => button(label).click());
function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the parent folder for new projects", () => {
  it("starts empty the first time", async () => {
    await create();
    expect(field("qs-parent")).toBe("");
    expect(s.inspect).not.toHaveBeenCalled();
  });

  it("is filled in for both dialogs after a project is created", async () => {
    await create();
    type("qs-name", "new-app");
    await click("Browse");
    await click("Create");
    await create(false);
    await create();
    expect(field("qs-parent")).toBe("/code");
    await create(false);
    await github();
    expect(field("og-parent")).toBe("/code");
    expect(button("Clone").disabled).toBe(false);
  });

  it("is filled in after a clone, and the last folder wins", async () => {
    setSetting(KEY, "/old");
    await github();
    expect(field("og-parent")).toBe("/old");
    await click("Browse");
    await click("Clone");
    expect(s.clone).toHaveBeenCalledWith({ url: "https://github.com/acme/zeros", parentFolder: "/code" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(getSetting(KEY, "")).toBe("/code");
  });

  it("keeps the old folder after Cancel or a failure", async () => {
    setSetting(KEY, "/old");
    s.init.mockRejectedValue(new Error("no space"));
    await create();
    type("qs-name", "new-app");
    await click("Browse");
    await click("Create");
    await click("Cancel");
    expect(getSetting(KEY, "")).toBe("/old");
  });

  it("is empty when the folder is gone, without touching what was typed since", async () => {
    setSetting(KEY, "/gone");
    s.inspect.mockRejectedValue(new Error("no such folder"));
    await create();
    expect(field("qs-parent")).toBe("");

    let fail!: (error: Error) => void;
    s.inspect.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    await create(false);
    await create();
    expect(field("qs-parent")).toBe("/gone");
    type("qs-parent", "/typed");
    await act(async () => fail(new Error("no such folder")));
    expect(field("qs-parent")).toBe("/typed");
  });

  it.each([null, 7, "code", { path: "/code" }])("ignores a damaged setting: %j", async (saved) => {
    setSetting(KEY, saved);
    await create();
    expect(field("qs-parent")).toBe("");
  });
});

it("keeps Cancel available during a Local clone and keeps both fields after stopping", async () => {
  let stop!: AbortSignal;
  s.clone.mockImplementationOnce((_args, { signal } = { signal: new AbortController().signal }) => new Promise((_resolve, reject) => {
    stop = signal;
    signal.addEventListener("abort", () => reject(new Error("cancelled")));
  }));
  await github();
  await click("Browse");
  await click("Clone");
  expect(button("Cancel").disabled).toBe(false);
  expect(button("Clone").disabled).toBe(true);
  await click("Cancel");
  expect(stop.aborted).toBe(true);
  expect(field("og-url")).toBe("https://github.com/acme/zeros");
  expect(field("og-parent")).toBe("/code");
  expect(button("Clone").disabled).toBe(false);
});

it("shows the stage and its own numbers, keeps progress on close and rejoins the same folder", async () => {
  let resolve!: (result: { repoRoot: string }) => void;
  const done = new Promise<{ repoRoot: string }>(finish => { resolve = finish; });
  s.clone.mockReturnValueOnce(done);
  await github();
  await click("Browse");
  await click("Clone");
  const { onProgress } = s.clone.mock.calls[0][1];
  act(() => onProgress({ stage: "receiving", percent: 62, bytes: 1.2 * 1024 ** 3, speed: 4.1 * 1024 ** 2 }));
  expect(document.body.textContent).toContain("62% · 1.2 GB · 4.1 MB/s");
  act(() => onProgress({ stage: "receiving", percent: 62, quiet: 25 }));
  expect(document.body.textContent).toContain("No data for 25 seconds. Still trying.");
  expect([...document.querySelectorAll("span")].find(node => node.textContent?.startsWith("No data"))?.classList.contains("text-fg3")).toBe(true);
  expect(document.querySelector('[role="progressbar"] > div')?.classList.contains("bg-yellow-text")).toBe(true);
  expect(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("62");
  await github(false);
  act(() => onProgress({ stage: "unpacking", percent: 2 }));
  await github();
  await click("Browse");
  await click("Clone");
  expect(s.clone).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("Unpacking files");
  expect(document.body.textContent).not.toContain("62%");
  await act(async () => resolve({ repoRoot: "/code/zeros" }));
});

it("does not navigate after closing, including when a background retry succeeds", async () => {
  const { useLocalClone } = await import("../local-clone");
  const finished = vi.fn();
  const open = vi.fn();
  const fail = vi.fn();
  let clone!: ReturnType<typeof useLocalClone>;
  function Host({ visible }: { visible: boolean }) {
    clone = useLocalClone(visible, finished);
    return null;
  }
  let reject!: (error: Error) => void;
  s.clone.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  await show(createElement(Host, { visible: true }));
  act(() => { void clone.start({ name: "zeros", url: "https://github.com/acme/zeros", parentFolder: "/code", open, fail }); });
  await show(createElement(Host, { visible: false }));
  const error = Object.assign(new Error("stopped"), { code: "CLONE_TIMEOUT" });
  await act(async () => reject(error));
  expect(fail).not.toHaveBeenCalled();
  expect(finished).toHaveBeenCalledWith("zeros", { error, retry: expect.any(Function) });
  await act(async () => {
    finished.mock.calls[0][1].retry();
    finished.mock.calls[0][1].retry();
  });
  expect(s.clone).toHaveBeenCalledTimes(2);
  expect(open).not.toHaveBeenCalled();
  expect(finished).toHaveBeenLastCalledWith("zeros", { open: expect.any(Function) });
  act(() => finished.mock.calls[1][1].open());
  expect(open).toHaveBeenCalledWith("/code/zeros", false, "https://github.com/acme/zeros");
});

it("truncates the preview of a long destination and keeps the full path available", async () => {
  await github();
  await click("Browse");
  const name = "long-name-".repeat(15);
  type("og-url", "https://github.com/acme/" + name);
  const preview = [...document.querySelectorAll("p")].find(node => node.textContent?.startsWith("Will create"));
  expect(preview?.title).toBe("/code/" + name);
  expect(preview?.classList.contains("truncate")).toBe(true);
});

it("registers the HTTPS origin when a background retry switched from SSH", async () => {
  const { useLocalClone } = await import("../local-clone");
  const finished = vi.fn();
  const open = vi.fn();
  let clone!: ReturnType<typeof useLocalClone>;
  function Host() { clone = useLocalClone(false, finished); return null; }
  s.clone.mockRejectedValueOnce({ code: "NOT_AUTHENTICATED" });
  await show(createElement(Host));
  await act(async () => clone.start({ name: "zeros", url: "git@github.com:acme/zeros", parentFolder: "/code", open, fail: vi.fn() }, true));
  const https = "https://github.com/acme/zeros.git";
  await act(async () => finished.mock.calls[0][1].retry(https));
  act(() => finished.mock.calls[1][1].open());
  expect(open).toHaveBeenCalledWith("/code/zeros", false, https);
});
