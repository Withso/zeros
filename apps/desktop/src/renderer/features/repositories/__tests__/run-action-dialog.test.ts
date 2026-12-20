// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const LOCAL = "/Users/me/app";
const s = vi.hoisted(() => ({
  layer: null as null | { doc: Record<string, unknown> },
  local: [] as unknown[],
  layers: [] as Array<[string, string | undefined]>,
  write: vi.fn(async (_patch: unknown) => {}),
  refresh: vi.fn(),
  projects: [] as Array<{ repoRoot: string; originUrl: string | null }>,
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("../../settings/use-settings", () => ({
  useSettingsLayer: (layer: string, root?: string) => { s.layers.push([layer, root]); return { layer: s.layer, error: null, write: s.write }; },
  useResolvedSettings: (root?: string) => ({
    resolved: root === "/Users/me/app" ? { effective: { scripts: { run_actions: s.local } }, sources: {} } : { effective: {}, sources: {} },
    refresh: s.refresh,
  }),
}));
vi.mock("../../../state/use-projects", () => ({ useProjects: () => ({ projects: s.projects }) }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: s.toast }));
vi.mock("../../../shared/ui/primitives", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  CodeTextarea: (props: { value: string; onChange: (value: string) => void; "aria-label"?: string }) =>
    createElement("textarea", { value: props.value, "aria-label": props["aria-label"], onChange: (event: { target: { value: string } }) => props.onChange(event.target.value) }),
}));
import { RunActionDialog, useLocalCopyRoot } from "../run-action-dialog";

let root: Root, container: HTMLDivElement;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  s.layer = { doc: {} }; s.local = []; s.layers = []; s.projects = [];
  s.write.mockClear(); s.refresh.mockClear(); s.toast.success.mockClear(); s.toast.error.mockClear();
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const onOpenChange = vi.fn();
function open(localRoot?: string) {
  onOpenChange.mockClear();
  act(() => root.render(createElement(RunActionDialog, { open: true, onOpenChange, root: CLOUD, localRoot })));
}
function type(label: string, value: string) {
  const field = document.body.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  act(() => { setter.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
const button = (name: string) => [...document.body.querySelectorAll("button")].find(item => item.textContent === name);

describe("Add run action dialog", () => {
  it("saves the new action to the workspace's private layer as its default and closes", async () => {
    open();
    expect(document.body.textContent).toContain("Private to you in this workspace.");
    expect(button("Copy from this Mac")).toBeUndefined();
    type("Action name", "Dev server");
    type("Command for Dev server", "pnpm dev");
    await act(async () => { button("Save")!.click(); });
    expect(s.layers.every(([layer, at]) => layer === "repo-local" && at === CLOUD)).toBe(true);
    expect(s.write).toHaveBeenCalledExactlyOnceWith({ scripts: { run: null, run_actions: [
      expect.objectContaining({ name: "Dev server", command: "pnpm dev", default: true, run_on_create: false }),
    ] } });
    expect(s.refresh).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps the saved actions and their default when adding one", async () => {
    s.layer = { doc: { scripts: { run_actions: [{ id: "test", name: "Test", command: "pnpm test", default: true }] } } };
    open();
    type("Action name", "Dev");
    type("Command for Dev", "pnpm dev");
    await act(async () => { button("Save")!.click(); });
    const [patch] = s.write.mock.calls[0]! as [{ scripts: { run_actions: Array<{ id: string; default: boolean }> } }];
    expect(patch.scripts.run_actions.map(action => [action.id, action.default])).toEqual([["test", true], [expect.any(String), false]]);
  });

  it("waits for the saved list before a save can replace it", () => {
    s.layer = null;
    open();
    type("Action name", "Dev");
    type("Command for Dev", "pnpm dev");
    expect(button("Save")!.disabled).toBe(true);
  });

  it("copies this Mac's actions, skipping names the workspace already has", async () => {
    s.layer = { doc: { scripts: { run_actions: [{ id: "x", name: "Test", command: "npm test" }] } } };
    s.local = [{ id: "test", name: "test", command: "pnpm test" }, { id: "dev", name: "Dev", command: "pnpm dev", default: true }];
    open(LOCAL);
    await act(async () => { button("Copy from this Mac")!.click(); });
    const [patch] = s.write.mock.calls[0]! as [{ scripts: { run_actions: Array<{ id: string; default: boolean }> } }];
    expect(patch.scripts.run_actions.map(action => [action.id, action.default])).toEqual([["x", true], ["dev", false]]);
    expect(s.toast.success).toHaveBeenCalledWith("Copied 1 run action");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("finds this Mac's folder of the same GitHub repository, not a cloud one", () => {
    s.projects = [
      { repoRoot: `${CLOUD}`, originUrl: "https://github.com/acme/app.git" },
      { repoRoot: "/Users/me/other", originUrl: "git@github.com:acme/other.git" },
      { repoRoot: LOCAL, originUrl: "git@github.com:Acme/App.git" },
    ];
    let found: string | undefined;
    function Probe({ repository }: { repository?: string }) { found = useLocalCopyRoot(repository); return null; }
    act(() => root.render(createElement(Probe, { repository: "acme/app" })));
    expect(found).toBe(LOCAL);
    act(() => root.render(createElement(Probe, { repository: undefined })));
    expect(found).toBeUndefined();
  });
});
