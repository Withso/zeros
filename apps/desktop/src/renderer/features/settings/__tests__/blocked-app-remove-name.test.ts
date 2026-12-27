// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  apps: [] as string[],
  computerUse: true,
  sources: {} as Record<string, string>,
  write: vi.fn(async (_patch: unknown) => ({})),
  names: vi.fn(async (_ids: string[]): Promise<Record<string, string | null>> => ({})),
  other: [] as string[],
  listens: [] as string[],
}));
vi.mock("../../../shared/lib/keyed-async-cache", async original => {
  const module = await original<typeof import("../../../shared/lib/keyed-async-cache")>();
  return { ...module, KeyedAsyncCache: class<T> extends module.KeyedAsyncCache<T> {
    constructor(...options: ConstructorParameters<typeof module.KeyedAsyncCache<T>>) {
      super(...options);
      const subscribe = this.subscribe;
      this.subscribe = (key, listener) => { state.listens.push(key); return subscribe(key, listener); };
    }
  } };
});
vi.mock("../../team/team-store", () => ({
  useActiveOrganization: () => null,
  getActiveOrganizationIdSnapshot: () => "",
}));
vi.mock("../../../state/use-active-workspace", () => ({ useActiveWorkspace: () => ({ workspace: null }) }));
vi.mock("../use-settings", () => {
  const layer = { write: state.write }, resolved = new Map<string, unknown>();
  return {
    useResolvedSettings: () => {
      const key = JSON.stringify([state.apps, state.sources]);
      if (!resolved.has(key)) resolved.set(key, { effective: { computer_use: { blocked_apps: state.apps } }, sources: state.sources });
      return { resolved: resolved.get(key), refresh() {} };
    },
    useSettingsLayer: () => layer,
  };
});
vi.mock("../agent-control-rollout", () => ({ useAgentControlFeatureActive: (feature: string) => feature !== "computerUse" || state.computerUse }));
vi.mock("../computer-use-status", () => ({
  useComputerUseStatus: () => null,
  refreshComputerUseStatus: vi.fn(),
  requestComputerUsePermissions: vi.fn(),
}));
vi.mock("../../../platform/runtime", () => ({
  nativeInvoke: async (command: string, args: { bundleIds: string[] }) => {
    if (command === "native_app_names") return state.names(args.bundleIds);
    if (command !== "native_app_icons") state.other.push(command);
    return {};
  },
  isElectron: () => true,
  useNativeRuntime: () => ({ ready: true }),
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: vi.fn() } }));

import { ComputerUseSettingsSection } from "../computer-use-panel";

let root: Root, container: HTMLElement;
const removeButtons = () => [...container.querySelectorAll("button")].filter(button => button.textContent === "Remove");
const names = () => removeButtons().map(button => button.getAttribute("aria-label") ?? button.textContent);
const show = async (apps: string[], sources: Record<string, string> = {}, surfaceActive = true) => {
  state.apps = apps;
  state.sources = sources;
  await act(async () => { root.render(createElement(ComputerUseSettingsSection, { device: true, surfaceActive })); });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // A new bridge is a new name cache.
  (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__ = {};
  vi.clearAllMocks();
  state.other = [];
  state.listens = [];
  state.computerUse = true;
  state.names.mockImplementation(async ids => Object.fromEntries(ids.map(id =>
    [id, { "com.example.notes": "Harbor Notes", "com.example.beta.notes": "Harbor Notes", "com.example.mail": "Harbor Mail" }[id] ?? null])));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__;
});

describe("Remove in Blocked apps", () => {
  it("names the app it takes off the list and still reads Remove", async () => {
    await show(["com.example.notes", "com.example.mail"]);
    expect(names()).toEqual(["Remove Harbor Notes from blocked apps", "Remove Harbor Mail from blocked apps"]);
  });

  it("tells two apps with the same name apart by their bundle IDs", async () => {
    await show(["com.example.notes", "com.example.beta.notes", "com.example.mail"]);
    expect(names()).toEqual([
      "Remove Harbor Notes (com.example.notes) from blocked apps",
      "Remove Harbor Notes (com.example.beta.notes) from blocked apps",
      "Remove Harbor Mail from blocked apps",
    ]);
    await show(["com.example.notes", "com.example.mail"]);
    expect(names()[0]).toBe("Remove Harbor Notes from blocked apps");
  });

  it("says a bundle ID once when no name is known, and follows a name that arrives late", async () => {
    let answer!: (value: Record<string, string | null>) => void;
    state.names.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await show(["com.example.notes", "com.example.unknown", "com.apple.keychainaccess"]);
    // Zeros knows the apps it blocks by default without asking the Mac.
    expect(names()).toEqual(["Remove com.example.notes from blocked apps", "Remove com.example.unknown from blocked apps", "Remove Keychain Access from blocked apps"]);
    await act(async () => answer({ "com.example.notes": "Harbor Notes", "com.example.unknown": null }));
    expect(names().slice(0, 2)).toEqual(["Remove Harbor Notes from blocked apps", "Remove com.example.unknown from blocked apps"]);
    expect(container.textContent).toContain("Harbor Notes");
  });

  it("removes exactly that app, only when pressed", async () => {
    await show(["com.example.notes", "com.example.beta.notes"]);
    const second = removeButtons()[1]!;
    await act(async () => second.focus());
    expect(state.write).not.toHaveBeenCalled();
    await act(async () => second.click());
    expect(state.write).toHaveBeenCalledTimes(1);
    expect(state.write).toHaveBeenCalledWith({ computer_use: { blocked_apps: ["com.example.notes"] } });
    expect(state.other).toEqual([]);
  });

  it("keeps the name on a managed list, where Remove is off", async () => {
    await show(["com.example.notes"], { "computer_use.blocked_apps": "managed" });
    expect(names()).toEqual(["Remove Harbor Notes from blocked apps"]);
    expect(removeButtons()[0]!.disabled).toBe(true);
  });

  it("asks and listens for no name while only the browser's cursor setting shows", async () => {
    state.computerUse = false;
    await show(["com.example.notes"]);
    expect(container.textContent).not.toContain("Blocked apps");
    expect(container.querySelector("#computer-use-show-agent-cursor")).not.toBeNull();
    expect(state.names).not.toHaveBeenCalled();
    expect(state.listens).toEqual([]);

    state.computerUse = true;
    await show(["com.example.notes"]);
    expect(names()).toEqual(["Remove Harbor Notes from blocked apps"]);
    expect(state.names.mock.calls).toEqual([[["com.example.notes"]]]);
    expect(state.listens).toContain("com.example.notes");

    state.computerUse = false;
    state.listens = [];
    await show(["com.example.notes", "com.example.mail"]);
    expect(removeButtons()).toEqual([]);
    expect(state.names).toHaveBeenCalledTimes(1);
    expect(state.listens).toEqual([]);
  });

  it("asks and listens for no name on an inactive surface, and keeps the names it has", async () => {
    await show(["com.example.notes"], {}, false);
    expect(names()).toEqual(["Remove com.example.notes from blocked apps"]);
    expect(state.names).not.toHaveBeenCalled();

    let answer!: (value: Record<string, string | null>) => void;
    state.names.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    await show(["com.example.notes"]);
    await show(["com.example.notes"], {}, false);
    await act(async () => answer({ "com.example.notes": "Harbor Notes" }));
    expect(names()).toEqual(["Remove com.example.notes from blocked apps"]);

    await show(["com.example.notes"]);
    expect(names()).toEqual(["Remove Harbor Notes from blocked apps"]);
    await show(["com.example.notes"], {}, false);
    expect(names()).toEqual(["Remove Harbor Notes from blocked apps"]);
    expect(state.names).toHaveBeenCalledTimes(1);
  });
});
