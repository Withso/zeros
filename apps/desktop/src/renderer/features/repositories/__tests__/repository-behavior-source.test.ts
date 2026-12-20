// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BehaviorRows } from "../repository-behavior-settings";
import type { SettingsSource } from "../../settings/settings-ui";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const render = (part: "git" | "actions", sources: Record<string, SettingsSource> | null, save = vi.fn(async () => {})) => {
  const values: Record<string, unknown> = { "git.delete_branch_on_archive": true, "git.archive_on_merge": true, "scripts.auto_run_after_setup": true, "scripts.run_mode": "nonconcurrent", "models.review": "gpt-5" };
  act(() => root.render(createElement(BehaviorRows, {
    part, cloud: sources === null, providers: [], disabled: false, save,
    value: (table, key) => values[`${table}.${key}`],
    source: sources ? (table, key) => sources[`${table}.${key}`] : undefined,
  })));
  return save;
};
const row = (label: string) => [...host.querySelectorAll<HTMLElement>("div.flex")].find(element =>
  element.querySelector(":scope > div > span, :scope > div > span > span")?.textContent?.startsWith(label) && element.querySelector("button"))!;
const resetIn = (label: string) => [...row(label).querySelectorAll("button")].find(button => button.textContent === "Reset");

it("tags inherited Git rows with their layer and offers Reset on rows this repository sets", async () => {
  const save = render("git", {
    "git.delete_branch_on_archive": "user", "git.archive_on_merge": "repo-local",
    "models.review": "default", "models.review_effort": "repo-local",
  });
  expect(row("Delete branch on archive").textContent).toContain("User");
  expect(resetIn("Delete branch on archive")).toBeUndefined();
  expect(row("Archive on merge").textContent).not.toContain("This Mac");
  act(() => resetIn("Archive on merge")!.click());
  expect(save).toHaveBeenCalledWith("git", { archive_on_merge: null });
  act(() => resetIn("Review model")!.click());
  expect(save).toHaveBeenLastCalledWith("models", { review: null, review_effort: null, review_fast: null });
});

it("tags inherited action rows, leaves defaults untagged, and resets Run mode", () => {
  const save = render("actions", { "scripts.auto_run_after_setup": "team", "scripts.run_mode": "repo-local" });
  expect(row("Auto-run after setup").textContent).toContain("Team");
  act(() => resetIn("Run mode")!.click());
  expect(save).toHaveBeenCalledWith("scripts", { run_mode: null });
  render("actions", { "scripts.auto_run_after_setup": "default" });
  expect(row("Auto-run after setup").textContent).not.toContain("Default");
  expect(resetIn("Auto-run after setup")).toBeUndefined();
});

it("shows neither on cloud rows, which have no layers", () => {
  render("git", null);
  expect(host.textContent).not.toMatch(/User|This Mac|Reset/);
});
