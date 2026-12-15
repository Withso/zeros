// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionEntry } from "@zeros/protocol/agent-extensions";

import { SideDrawer } from "../../../shared/ui/primitives/side-drawer";
import { ReadOnlySkillDrawerContent, SkillDrawerContent, type SkillDrawerActions } from "../customize/skill-drawer";
import { skillLists, type SkillRow } from "../customize/skills-view-model";
import { drawerMenu } from "./mcp-drawer-helpers";

let host: HTMLDivElement;
let root: Root;
let actions: { [K in Exclude<keyof SkillDrawerActions, "use">]-?: ReturnType<typeof vi.fn> };

const entry = (extra: Partial<ExtensionEntry> = {}): ExtensionEntry => ({
  id: "review", name: "review", description: "Review changes", body: "Read the diff.", revision: "r1",
  sourcePath: "/Users/me/.zeros/skills/review/SKILL.md", status: "available", ...extra,
});
const mine = (value: ExtensionEntry): SkillRow => {
  const lists = skillLists({ entries: [value], warnings: [] }, []);
  return [...lists.mine, ...lists.attention][0]!;
};
const render = (row: SkillRow | null, gone = false) => act(async () => root.render(
  createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
    createElement(SkillDrawerContent, { row, gone, busy: false, actions: actions as unknown as SkillDrawerActions })),
));
const button = (name: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const field = (label: string) => {
  const node = [...host.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label));
  return document.getElementById(node!.htmlFor) as HTMLInputElement | HTMLTextAreaElement;
};
const type = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => { Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const click = (node: HTMLElement | undefined) => act(async () => { node!.click(); });
const leave = (node: HTMLElement) => act(async () => { node.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  actions = {
    onSave: vi.fn(async (input: { name: string; description: string; body: string }) => entry({ ...input, id: input.name, revision: "r2" })),
    onReload: vi.fn(async () => entry()),
    onRemove: vi.fn(async () => true),
    onCancel: vi.fn(),
    onShowFile: vi.fn(),
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the skill drawer", () => {
  it("creates a skill with a validated name and no expected revision", async () => {
    await render(null);
    expect(host.querySelector("h2")?.textContent).toBe("New skill");
    await type(field("Name") as HTMLInputElement, "Bad Name");
    await type(field("When to use it"), "Review changes");
    await type(field("Instructions"), "Read the diff.");
    await click(button("Create skill"));
    expect(actions.onSave).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Use lowercase letters, numbers, and hyphens.");
    await type(field("Name") as HTMLInputElement, "review");
    await click(button("Create skill"));
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "Read the diff." }, null);
    await click(button("Cancel"));
    expect(actions.onCancel).toHaveBeenCalled();
  });

  it("saves an edit as you leave the field, against its revision; the name is fixed and Stored is last", async () => {
    await render(mine(entry()));
    expect((field("Name") as HTMLInputElement).readOnly).toBe(true);
    expect(field("When to use it").getAttribute("aria-describedby")).toBeTruthy();
    expect(host.textContent).toContain("Agents read this to decide when to load the skill.");
    expect(button("Save changes")).toBeUndefined();
    // Leaving an untouched field saves nothing.
    await leave(field("Instructions"));
    expect(actions.onSave).not.toHaveBeenCalled();
    await type(field("Instructions"), "Read the diff twice.");
    await leave(field("Instructions"));
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "Read the diff twice." }, "r1");
    expect(host.textContent).toContain("Saved");
    expect(host.textContent).toContain("~/.zeros/skills/review/SKILL.md");
    expect(host.textContent).not.toContain("Metadata");
  });

  it("reloads from the menu: Up to date, or Changed on disk when the revision moved", async () => {
    await render(mine(entry()));
    await drawerMenu(host, "Reload from disk");
    expect(actions.onReload).toHaveBeenCalled();
    expect(host.textContent).toContain("Up to date");
    // An untouched form takes the new version.
    await render(mine(entry({ revision: "r9", body: "New on disk." })));
    expect(host.textContent).toContain("Changed on disk");
    expect((field("Instructions") as HTMLTextAreaElement).value).toBe("New on disk.");
    // An edit is kept, and leaving the field doesn't save over the disk version.
    await type(field("Instructions"), "My edit");
    await render(mine(entry({ revision: "r10", body: "Newer on disk." })));
    expect((field("Instructions") as HTMLTextAreaElement).value).toBe("My edit");
    expect(host.textContent).toContain("Changed on disk. Your edit is kept.");
    await leave(field("Instructions"));
    expect(actions.onSave).not.toHaveBeenCalled();
    await click(button("Save mine"));
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "My edit" }, "r10");
    await type(field("Instructions"), "Another edit");
    await render(mine(entry({ revision: "r11", body: "Newest on disk." })));
    await click(button("Use disk version"));
    expect((field("Instructions") as HTMLTextAreaElement).value).toBe("Newest on disk.");
  });

  it("removes from the menu and reports a skill removed on disk", async () => {
    await render(mine(entry()));
    await drawerMenu(host, "Remove");
    expect(actions.onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: "review", revision: "r1" }));
    await render(mine(entry()), true);
    expect(host.textContent).toContain("Removed on disk");
    expect(host.querySelector("button[aria-label^='More for']")).toBeNull();
  });

  it("opens a SKILL.md with unclosed front matter with its warning and whole text, and saves it well-formed", async () => {
    const broken = mine(entry({ warning: "Front matter isn’t closed.", description: "", body: "---\nname: review\nBody", revision: "rb" }));
    await render(broken);
    expect(host.textContent).toContain("Front matter isn’t closed.");
    expect((field("Instructions") as HTMLTextAreaElement).value).toBe("---\nname: review\nBody");
    await type(field("When to use it"), "Review changes");
    await type(field("Instructions"), "Body");
    await leave(field("Instructions"));
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "Body" }, "rb");
    // An unreadable file: an Error pill, why, and Reload; nothing to edit here (Cust-Skills-More #3).
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(mine(entry({ status: "invalid", statusDetail: "SKILL.md is larger than 128 KB.", body: undefined, revision: undefined })));
    expect(host.querySelector("header")?.textContent).toContain("Error");
    expect(host.textContent).toContain("SKILL.md is larger than 128 KB. Agents skip this skill until it’s fixed.");
    expect(host.querySelector("textarea")).toBeNull();
    await click(button("Reload"));
    expect(actions.onReload).toHaveBeenCalled();
  });
});

describe("the read-only skill drawer", () => {
  it("names its source on a lock pill and copies another tool's skill", async () => {
    const lists = skillLists(
      { entries: [entry({ id: "builtin:zeros-design", name: "zeros-design", readOnly: true, sourceId: "builtin" })], warnings: [] },
      [{ provider: "claude", inventory: { entries: [entry({ id: "/c/pdf/SKILL.md", name: "pdf", revision: undefined })], warnings: [] } }],
    );
    const onCopy = vi.fn();
    await act(async () => root.render(createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
      createElement(ReadOnlySkillDrawerContent, { row: lists.builtIn[0]!, busy: false }))));
    expect(host.querySelector("[data-skill-source]")?.textContent).toBe("Built into Zeros");
    expect(button("Copy to mine")).toBeUndefined();
    expect(host.querySelector("textarea")?.readOnly).toBe(true);
    await act(async () => root.render(createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
      createElement(ReadOnlySkillDrawerContent, { row: lists.other[0]!, busy: false, onCopy }))));
    expect(host.querySelector("[data-skill-source]")?.textContent).toBe("Claude Code");
    expect(host.textContent).toContain("Edit it in Claude Code, or copy it to yours to change it here.");
    await click(button("Copy to mine"));
    expect(onCopy).toHaveBeenCalled();
  });
});
