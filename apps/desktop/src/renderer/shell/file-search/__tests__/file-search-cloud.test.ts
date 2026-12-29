// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FILE_SEARCH_PATTERN_CODE, type FileSearchPage } from "@zeros/protocol/file-search";

import type { CloudWorkspaceDocument } from "../../../platform/cloud-workspaces";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  search: vi.fn(), manage: vi.fn(), failed: vi.fn(), allowed: true, workspace: undefined as unknown, task: null as string | null,
  listeners: new Set<() => void>(),
}));
const subscribe = (listener: () => void) => {
  mocks.listeners.add(listener);
  return () => { mocks.listeners.delete(listener); };
};
vi.mock("../../../platform/git", async (original) => ({ ...await original<object>(), searchWorkspaceText: mocks.search }));
vi.mock("../../../features/team/cloud-workspace-account-access", async (original) => ({
  ...await original<object>(), useCloudWorkspaceAccountAccess: () => mocks.allowed,
}));
vi.mock("../../../state/cloud-workspace-catalog", async (original) => ({
  ...await original<object>(),
  cloudWorkspaceDocument: () => mocks.workspace,
  cloudWorkspaceLifecycleTask: (_: unknown, operation: string) => (mocks.task === operation ? Promise.resolve() : undefined),
  manageCloudWorkspace: mocks.manage,
  subscribeCloudWorkspaceLifecycleRequests: subscribe,
  subscribeCloudWorkspaces: subscribe,
}));
vi.mock("../../cloud-workspace-stop", async (original) => ({ ...await original<object>(), toastCloudLifecycleFailure: mocks.failed }));

const { FileSearchPopup } = await import("../file-search-popup");
const { keepFileSearchView } = await import("../file-search-memory");
const { NO_OPTIONS } = await import("../file-search-model");
const { publishCloudRepositoryLayouts } = await import("../../../platform/bridge/cloud-repository-routing");

const FOLDER = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const page = (...paths: string[]): FileSearchPage =>
  ({ files: paths.map((path) => ({ path, hits: [{ line: 7, column: 1, text: "cookie", ranges: [[0, 6]] }] })) });

let root: Root, host: HTMLElement;
const onOpen = vi.fn();
const settle = async (run: () => void) => {
  await act(async () => run());
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
};
const now = (status: string, more: Partial<CloudWorkspaceDocument> = {}) => settle(() => {
  mocks.workspace = {
    organizationId: "11111111-1111-4111-8111-111111111111", status, error: null,
    capabilities: { canManage: true, canStart: status === "stopped", startUnavailableReason: null }, ...more,
  };
  mocks.listeners.forEach((listener) => listener());
});
const field = () => host.querySelector<HTMLInputElement>("[role=combobox]")!;
const type = (text: string) => settle(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const press = (key: string) => settle(() => field().dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })));
const button = (name: string) => [...host.querySelectorAll("button")].find(({ textContent }) => textContent === name);
const said = () => host.querySelector("[role=status]")!.textContent;
const rows = () => [...host.querySelectorAll("[data-row]")].map((row) => row.getAttribute("data-row"));
const open = (props: Partial<Parameters<typeof FileSearchPopup>[0]> = {}) =>
  settle(() => root.render(createElement(FileSearchPopup, { folder: FOLDER, obstacle: null, onOpen, ...props })));

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  Object.assign(mocks, { allowed: true, workspace: undefined, task: null });
  for (const mock of [mocks.search, mocks.manage, mocks.failed, onOpen]) mock.mockReset();
  mocks.search.mockResolvedValue(page("a.ts"));
  mocks.manage.mockResolvedValue(undefined);
  keepFileSearchView(FOLDER, { text: "", options: NO_OPTIONS, folded: new Set(), selected: null, found: null });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(700);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  publishCloudRepositoryLayouts(new Map());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("starts a sleeping workspace only when asked, and then searches by itself", async () => {
  await now("stopped");
  await open();
  await type("cookie");
  await press("Enter");
  expect([said(), mocks.search.mock.calls.length, mocks.manage.mock.calls.length]).toEqual(["This cloud workspace is sleeping.", 0, 0]);
  expect(host.textContent).toContain("Start it to search its files. Your search runs when it is ready.");
  button("Start workspace")!.focus();
  await settle(() => button("Start workspace")!.click());
  expect(mocks.manage.mock.calls).toEqual([[expect.objectContaining({ workspaceId: "22222222-2222-4222-8222-222222222222" }), "wake"]]);
  mocks.task = "wake";
  await now("stopped");
  expect([said(), button("Start workspace")]).toEqual(["Starting the cloud workspace…", undefined]);
  // The button had the keyboard.
  expect(document.activeElement).toBe(field());
  mocks.task = null;
  await now("waking");
  expect(said()).toBe("Starting the cloud workspace…");
  await now("ready");
  expect([said(), rows()]).toEqual(["1 match in 1 file", ["a.ts", "a.ts:7"]]);
});

it("says so when the workspace doesn't start", async () => {
  mocks.manage.mockRejectedValue(new Error("No machine is free."));
  await now("stopped");
  await open();
  await settle(() => button("Start workspace")!.click());
  expect(mocks.failed).toHaveBeenCalledWith("wake", expect.objectContaining({ message: "No machine is free." }));
  await now("failed", { error: { code: "x", message: "The checkout couldn't be prepared." } as never });
  expect(host.textContent).toContain("Can’t reach the cloud workspace.The checkout couldn't be prepared.");
  expect(button("Start workspace")).toBeUndefined();
});

it("offers no button to a person who can't start or restart it", async () => {
  mocks.allowed = false;
  await now("stopped");
  await open();
  expect([said(), button("Start workspace")]).toEqual(["This cloud workspace is sleeping.", undefined]);
  expect(host.textContent).toContain("You can’t start it with this account.");
  mocks.allowed = true;
  await now("ready");
  await type("cookie");
  expect(rows()).toHaveLength(2);
  await now("ready", { sharing: { readOnly: true } as never });
  expect([said(), rows()]).toEqual(["This workspace’s files aren’t shared with you.", []]);
  await type("cookies");
  expect(mocks.search).toHaveBeenCalledOnce();
});

it("asks for a restart where the machine doesn't know the search yet", async () => {
  mocks.search.mockRejectedValue(Object.assign(new Error("This operation is not available in cloud workspaces yet."), { code: "CLOUD_V2_UNSUPPORTED" }));
  await now("ready");
  await open();
  await type("cookie");
  expect(said()).toBe("This workspace needs a restart to search in files.");
  await type("cookies");
  expect([said(), mocks.search.mock.calls.length]).toEqual(["This workspace needs a restart to search in files.", 1]);
  mocks.search.mockResolvedValue(page("a.ts"));
  await settle(() => button("Restart workspace")!.click());
  expect(mocks.manage.mock.calls[0]![1]).toBe("restart");
  mocks.task = "restart";
  await now("ready");
  expect(said()).toBe("Starting the cloud workspace…");
  mocks.task = null;
  for (const status of ["stopping", "waking"]) {
    await now(status);
    expect(said()).toBe("Starting the cloud workspace…");
  }
  await now("ready");
  expect(said()).toBe("1 match in 1 file");
  await now("stopping");
  await type("cookie");
  expect(said()).toBe("Stopping the cloud workspace…");
});

it("keeps what it found when the workspace falls asleep, until something else is asked", async () => {
  await now("ready");
  await open();
  await type("cookie");
  await now("stopped");
  expect(said()).toBe("1 match in 1 file");
  await press("Enter");
  expect(onOpen).toHaveBeenCalledWith("a.ts", expect.objectContaining({ line: 7 }));
  await type("cookies");
  expect([said(), rows(), mocks.search.mock.calls.length]).toEqual(["This cloud workspace is sleeping.", [], 1]);
});

const several = (...folders: string[]) =>
  publishCloudRepositoryLayouts(new Map([[FOLDER, { repositories: folders.map((folder) => ({ repository: `acme/${folder}`, folder })) }]]));

it("doesn't say that nothing matches before all of it was searched", async () => {
  several("web", "docs");
  mocks.search.mockImplementation(async (cwd: string) => {
    if (cwd.endsWith("/web")) throw new Error("socket closed");
    return { files: [] };
  });
  await now("ready");
  await open();
  await type("cookie");
  expect([said(), rows()]).toEqual(["The search stopped early. No matches so far.", ["web/"]]);
  mocks.search.mockReturnValue(new Promise(() => {}));
  await press("Enter");
  expect([rows(), host.textContent!.includes("No matches for")]).toEqual([["web/"], false]);
});

it("opens what one repository has when the pattern is too much for another", async () => {
  several("web", "api");
  await now("ready");
  await open();
  await type("cookie");
  mocks.search.mockImplementation(async (cwd: string) => {
    if (cwd.endsWith("/web")) throw Object.assign(new Error("This pattern takes too much work."), { code: FILE_SEARCH_PATTERN_CODE });
    return page("b.ts");
  });
  await type("cookies");
  expect([said(), rows()]).toEqual(["This pattern takes too much work.", ["web/", "api/", "api/b.ts", "api/b.ts:7"]]);
  await press("Enter");
  expect(onOpen).toHaveBeenCalledWith("api/b.ts", expect.objectContaining({ line: 7 }));
});

it("groups the files of several repositories, which the arrow keys pass over", async () => {
  several("web", "api", "docs");
  mocks.search.mockImplementation(async (cwd: string) => {
    if (cwd.endsWith("/docs")) throw new Error("socket closed");
    return page("src/a.ts", "b.ts");
  });
  await now("ready");
  await open();
  await type("cookie");
  expect(rows()).toEqual(["web/", "web/src/a.ts", "web/src/a.ts:7", "web/b.ts", "web/b.ts:7", "api/", "api/src/a.ts", "api/src/a.ts:7", "api/b.ts", "api/b.ts:7", "docs/"]);
  const row = (id: string) => host.querySelector(`[data-row="${id}"]`)!;
  expect(["web/", "docs/"].map((id) => row(id).textContent)).toEqual(["Wweb2 matches in 2 files", "DdocsThe search stopped early."]);
  // Its repository's folder is above it already.
  expect([row("web/src/a.ts").textContent, row("web/b.ts").textContent]).toEqual(["a.tssrc1", "b.ts1"]);
  expect(["web/", "web/b.ts", "web/b.ts:7"].map((id) => row(id).getAttribute("aria-level"))).toEqual(["1", "2", "3"]);
  expect(said()).toBe("The search stopped early. 4 matches in 4 files so far.");
  await press("ArrowDown");
  await press("ArrowDown");
  expect(host.querySelector("[aria-selected=true]")!.getAttribute("data-row")).toBe("api/src/a.ts:7");
  await press("Enter");
  expect(onOpen).toHaveBeenCalledWith("api/src/a.ts", expect.objectContaining({ line: 7 }));
});

it("says the wake's own words when the server runs the sleep rules", async () => {
  const rules = { wakesOnUseUntil: null };
  await now("stopped", rules);
  await open();
  expect([said(), button("Start workspace")]).toEqual(["The workspace is asleep", undefined]);
  await settle(() => button("Wake workspace")!.click());
  expect(mocks.manage.mock.lastCall?.[1]).toBe("wake");
  await now("waking", rules);
  expect([said(), button("Wake workspace")]).toEqual(["Waiting for workspace", undefined]);
  await now("failed", { ...rules, capabilities: { canManage: true, canStart: true, startUnavailableReason: null } as CloudWorkspaceDocument["capabilities"] });
  expect([button("Start workspace"), !!button("Wake workspace")]).toEqual([undefined, true]);
});
