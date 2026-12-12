// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({ effective: {} as unknown, layers: [] as string[], write: vi.fn(async (_patch: unknown) => {}) }));
vi.mock("../use-settings", () => ({
  useResolvedSettings: () => ({ resolved: { effective: s.effective, sources: {} } }),
  useSettingsLayer: (layer: string) => { s.layers.push(layer); return { write: s.write }; },
  useSyncedDraft: (value: string) => [value, () => {}],
}));
vi.mock("../use-github-login", () => ({ useGithubLogin: () => null }));
import { TaskBranchNamesSection } from "../git-defaults-section";

let root: Root, container: HTMLDivElement;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); s.layers = []; s.write.mockClear(); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe("Settings › Git: Name branches after the task", () => {
  it("is off by default and saves to the personal layer", async () => {
    s.effective = { git: {} };
    act(() => root.render(createElement(TaskBranchNamesSection)));
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Name branches after the task"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("before the first push");
    await act(async () => { toggle.click(); });
    expect(s.layers.every(layer => layer === "user")).toBe(true);
    expect(s.write).toHaveBeenCalledWith({ git: { name_branch_from_first_message: true } });
  });

  it("shows a saved choice", () => {
    s.effective = { git: { name_branch_from_first_message: true } };
    act(() => root.render(createElement(TaskBranchNamesSection)));
    expect(container.querySelector('[aria-label="Name branches after the task"]')!.getAttribute("aria-checked")).toBe("true");
  });
});
