// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudV2Build } from "../../../platform/cloud-v2";

const organizationId = "11111111-1111-4111-8111-111111111111";
const state = vi.hoisted(() => ({
  log: undefined as string | undefined,
  logError: null as Error | null,
  logKeys: [] as string[],
  logFetch: null as null | (() => Promise<unknown>),
  getLog: vi.fn(async (_organization: string, _build: string) => "log"),
}));
vi.mock("../cloud-github-levels", () => ({ useGithubLevels: () => ({ projects: null }) }));
vi.mock("../../team/team-store", () => ({
  getOrganizationStoreGeneration: () => 0,
  useActiveOrganization: () => ({ id: "11111111-1111-4111-8111-111111111111", name: "Withso", isPersonal: false, role: "owner" }),
  useTeams: () => ({ me: { user: { id: "22222222-2222-4222-8222-222222222222" } } }),
}));
vi.mock("../cloud-repository-chooser", () => ({ CloudRepositoryChooser: () => null }));
vi.mock("../../../platform/cloud-v2", async original => ({
  ...(await original<typeof import("../../../platform/cloud-v2")>()),
  getCloudV2BuildLog: state.getLog,
}));
vi.mock("../../../state/use-recovering-read", () => ({
  useRecoveringRead: (_cache: unknown, key: string | null, fetcher: () => Promise<unknown>) => {
    if (key && (JSON.parse(key) as unknown[]).length === 2) {
      state.logKeys.push(key);
      state.logFetch = fetcher;
      return { data: state.log, error: state.logError, loading: state.log === undefined && !state.logError, refresh: () => {} };
    }
    return { data: key ? computer : undefined, error: null, loading: false, refresh: () => {} };
  },
}));
vi.mock("../../../shared/ui/primitives", async original => ({
  ...(await original<typeof import("../../../shared/ui/primitives")>()),
  CodeTextarea: ({ value, readOnly, "aria-label": label }: { value: string; readOnly?: boolean; "aria-label": string }) =>
    createElement("textarea", { "aria-label": label, readOnly, value, onChange: () => {} }),
}));

import { CloudComputerPanel } from "../cloud-computer-panel";
import { buildHasLog } from "../build-log-dialog";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
function build(version: number, patch: Partial<CloudV2Build> = {}): CloudV2Build {
  return {
    id: `00000000-0000-4000-8000-${String(version).padStart(12, "0")}`, organizationId,
    version, recipe: { repositories: [{ repository: "withso/zeros", commit: "a".repeat(40), branch: "main" }] },
    state: "succeeded", snapshotId: null, errorCode: null, createdAt: ago(60_000), startedAt: ago(60_000), finishedAt: ago(60_000),
    ...patch,
  };
}
const builds = [build(6, { state: "building", finishedAt: null }), build(5), build(4, { state: "failed" })];

let computer = { activeBuildId: builds[1]!.id, snapshotName: "zeros-alpha-v5", builds,
  recipe: { repositories: [{ repository: "withso/zeros" }] }, recipeRevision: 3 };
let container: HTMLDivElement;
let root: Root;
const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll("button")];
const button = (name: string, scope: ParentNode = document) =>
  buttons(scope).find(node => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name);

function openLog(name: string) {
  act(() => root.render(createElement(CloudComputerPanel)));
  act(() => button("History (3)")!.click());
  act(() => button(name)!.click());
  return document.querySelector('[role="dialog"]')!;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.log = undefined;
  state.logError = null;
  state.logKeys = [];
  state.logFetch = null;
  state.getLog.mockClear();
  computer = { ...computer, builds };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("Cloud Computer build log", () => {
  it("offers View log on finished builds only", () => {
    expect(builds.map(buildHasLog)).toEqual([false, true, true]);
    act(() => root.render(createElement(CloudComputerPanel)));
    expect(button("View log for build #5")).toBeUndefined();
    act(() => button("History (3)")!.click());
    expect(button("View log for build #5")).toBeDefined();
    expect(button("View log for build #4")).toBeDefined();
    expect(button("View log for build #6")).toBeUndefined();
  });

  it("opens the failed build's log from the status line", () => {
    const failed = build(7, { state: "failed", errorCode: "computer_install_script_failed" });
    computer = { ...computer, builds: [failed, ...builds.slice(1)] };
    state.log = "exit 1";
    act(() => root.render(createElement(CloudComputerPanel)));
    expect(document.body.textContent).toContain("The install script failed. Its output is in the build's log.");
    act(() => button("View log")!.click());
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Build #7 log");
    expect(JSON.parse(state.logKeys.at(-1)!)[1]).toBe(failed.id);
  });

  it("reads the chosen build's log once, read-only, with Copy log and Close", async () => {
    state.log = "Installing tools\nDone";
    const dialog = openLog("View log for build #4");
    expect(dialog.querySelector("h2")?.textContent).toBe("Build #4 log");
    const text = dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="Build #4 log"]');
    expect(text?.value).toBe("Installing tools\nDone");
    expect(text?.readOnly).toBe(true);
    expect(button("Copy log", dialog)?.disabled).toBe(false);
    expect(new Set(state.logKeys).size).toBe(1);
    expect(JSON.parse(state.logKeys[0]!)[1]).toBe(builds[2]!.id);
    await state.logFetch!();
    expect(state.getLog).toHaveBeenCalledWith(organizationId, builds[2]!.id);
    act(() => button("Close", dialog)!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("holds the space while loading and says so plainly when a build saved nothing or the read failed", () => {
    let dialog = openLog("View log for build #5");
    expect(dialog.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
    expect(button("Copy log", dialog)?.disabled).toBe(true);
    state.log = "";
    act(() => root.render(createElement(CloudComputerPanel)));
    dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("This build saved no output.");
    expect(button("Copy log", dialog)?.disabled).toBe(true);
    state.log = undefined;
    state.logError = new Error("forbidden");
    act(() => root.render(createElement(CloudComputerPanel)));
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("The log could not be loaded.");
  });
});
