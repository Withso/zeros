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
let actions: { [K in Exclude<keyof SkillDrawerActions, "use" | "usedIn">]-?: ReturnType<typeof vi.fn> };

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
    onOpenFile: vi.fn(),
    onRename: vi.fn(async () => null),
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
  it("creates a skill with a validated name and no expected revision, on unless switched off", async () => {
    await render(null);
    expect(host.querySelector("h2")?.textContent).toBe("New skill");
    // The frame's card first, and no line about where it applies (Cust-Skills-Drawer #2).
    const use = host.querySelector<HTMLButtonElement>("[role=dialog] [role=switch]")!;
    expect(use.getAttribute("aria-label")).toBe("Use this skill");
    expect(use.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).not.toContain("on this computer");
    expect(host.textContent).not.toContain("Fixed once created.");
    await type(field("Name") as HTMLInputElement, "Bad Name");
    await type(field("When to use it"), "Review changes");
    await type(field("Instructions"), "Read the diff.");
    await click(button("Create skill"));
    expect(actions.onSave).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Use lowercase letters, numbers, and hyphens.");
    await type(field("Name") as HTMLInputElement, "review");
    await click(button("Create skill"));
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "Read the diff." }, null, true, null);
    await click(use);
    expect(use.getAttribute("aria-checked")).toBe("false");
    await click(button("Create skill"));
    expect(actions.onSave).toHaveBeenLastCalledWith({ name: "review", description: "Review changes", body: "Read the diff." }, null, false, null);
    await click(button("Cancel"));
    expect(actions.onCancel).toHaveBeenCalled();
  });

  it("saves an edit as you leave the field, against its revision; Stored is last", async () => {
    await render(mine(entry()));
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

  it("renames as you leave Name, saving other edits first; a taken or bad name says so under the field (Cust-Skills-Drawer #1)", async () => {
    await render(mine(entry()));
    const name = () => field("Name") as HTMLInputElement;
    expect(name().readOnly).toBe(false);
    expect(host.textContent).not.toContain("Fixed once created.");
    // Leaving it unchanged renames nothing.
    await leave(name());
    expect(actions.onRename).not.toHaveBeenCalled();
    await type(name(), "Bad Name");
    await leave(name());
    expect(actions.onRename).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Use lowercase letters, numbers, and hyphens.");
    actions.onRename.mockResolvedValueOnce({ error: "A skill named changelog already exists." });
    await type(name(), "changelog");
    await leave(name());
    expect(actions.onRename).toHaveBeenCalledWith(expect.objectContaining({ id: "review", revision: "r1" }), "changelog");
    expect(host.textContent).toContain("A skill named changelog already exists.");
    expect(name().value).toBe("changelog");
    // An unsaved instruction saves first, then the rename uses its revision.
    await type(field("Instructions"), "Read the diff twice.");
    await type(name(), "review-twice");
    await leave(name());
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "Read the diff twice." }, "r1");
    expect(actions.onRename).toHaveBeenLastCalledWith(expect.objectContaining({ id: "review", revision: "r2" }), "review-twice");
  });

  it("keeps the name read-only for a skill that can't be renamed here", async () => {
    const { onRename: _onRename, ...rest } = actions;
    await act(async () => root.render(createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
      createElement(SkillDrawerContent, { row: mine(entry()), busy: false, actions: rest as unknown as SkillDrawerActions }))));
    expect((field("Name") as HTMLInputElement).readOnly).toBe(true);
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
    // Cust-Skills-States #3: the frame's words in a boxed notice, and one secondary action, Reload.
    const changed = host.querySelector("[data-skill-changed]")!;
    expect(changed.getAttribute("role")).toBe("status");
    expect(changed.textContent).toContain("This file changed on disk. Your edit is kept.");
    expect(changed.className).toContain("border");
    expect([...changed.querySelectorAll("button")].map((node) => [node.textContent, node.className.includes("border-border3")])).toEqual([["Reload", true]]);
    expect(button("Save mine")).toBeUndefined();
    expect(button("Use disk version")).toBeUndefined();
    await leave(field("Instructions"));
    expect(actions.onSave).not.toHaveBeenCalled();
    await click(button("Reload"));
    expect((field("Instructions") as HTMLTextAreaElement).value).toBe("Newer on disk.");
    expect(host.textContent).not.toContain("Your edit is kept.");
    // Edits after Reload save against the file's revision.
    await type(field("Instructions"), "Another edit");
    await leave(field("Instructions"));
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "Another edit" }, "r10");
  });

  it("removes from the menu and reports a skill removed on disk", async () => {
    await render(mine(entry()));
    await drawerMenu(host, "Remove");
    expect(actions.onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: "review", revision: "r1" }));
    await render(mine(entry()), true);
    expect(host.textContent).toContain("Removed on disk");
    expect(host.querySelector("button[aria-label^='More for']")).toBeNull();
  });

  it("shows a SKILL.md with unclosed front matter on a card with Open file and Edit here, and saves it well-formed", async () => {
    const broken = mine(entry({ warning: "Front matter isn’t closed.", description: "", body: "---\nname: review\n\nBody", revision: "rb" }));
    await render(broken);
    // Cust-Skills-More #3: a pill, the problem and its front matter, then the file's two ways out.
    expect(host.querySelector("header")?.textContent).toContain("Needs a fix");
    const problem = host.querySelector("[data-skill-problem]")!;
    expect(problem.textContent).toContain("SKILL.md needs a fix");
    expect(problem.textContent).toContain("Front matter isn’t closed.");
    expect(problem.querySelector("pre")?.textContent).toBe("---\nname: review");
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.querySelector("[role=switch]")).toBeNull();
    expect(host.textContent).toContain("Metadata");
    expect(host.textContent).toContain("~/.zeros/skills/review/SKILL.md");
    // Open file opens the SKILL.md itself, not Finder (Cust-Skills-More #3).
    await click(button("Open file"));
    expect(actions.onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ id: "review" }));
    expect(actions.onShowFile).not.toHaveBeenCalled();
    await click(button("Edit here"));
    expect(button("Edit here")).toBeUndefined();
    expect((field("Instructions") as HTMLTextAreaElement).value).toBe("---\nname: review\n\nBody");
    expect(document.activeElement).toBe(field("Instructions"));
    await type(field("When to use it"), "Review changes");
    await type(field("Instructions"), "Body");
    await leave(field("Instructions"));
    expect(actions.onSave).toHaveBeenCalledWith({ name: "review", description: "Review changes", body: "Body" }, "rb");
  });

  it("shows an unreadable SKILL.md with an Error pill and why; nothing to edit here", async () => {
    await render(mine(entry({ status: "invalid", statusDetail: "SKILL.md is larger than 128 KB.", body: undefined, revision: undefined })));
    expect(host.querySelector("header")?.textContent).toContain("Error");
    const problem = host.querySelector("[data-skill-problem]")!;
    expect(problem.textContent).toContain("SKILL.md can’t be read");
    expect(problem.textContent).toContain("SKILL.md is larger than 128 KB. Agents skip this skill until it’s fixed.");
    expect(problem.querySelector("pre")).toBeNull();
    expect(host.querySelector("textarea")).toBeNull();
    expect(button("Edit here")).toBeUndefined();
    expect(button("Open file")).toBeDefined();
    await click(button("Reload"));
    expect(actions.onReload).toHaveBeenCalled();
    // ⋯ reloads or shows the file; there's no revision to remove against.
    await drawerMenu(host, "Show in Finder");
    expect(actions.onShowFile).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Remove review");
    // The engine's own wording isn't said twice.
    await render(mine(entry({ status: "invalid", statusDetail: "SKILL.md can’t be read.", body: undefined, revision: undefined })));
    expect(host.querySelector("[data-skill-problem]")?.textContent).not.toContain("can’t be read. Agents");
    expect(host.querySelector("[data-skill-problem]")?.textContent).toContain("Agents skip this skill until it’s fixed.");
  });
});

describe("the read-only skill drawer", () => {
  it("names its source on a lock pill and copies another tool's skill", async () => {
    const lists = skillLists(
      { entries: [entry({ id: "builtin:zeros-design", name: "zeros-design", readOnly: true, sourceId: "builtin" })], warnings: [] },
      [{ provider: "claude", inventory: { entries: [entry({ id: "/c/pdf/SKILL.md", name: "pdf", revision: undefined })], warnings: [] } }],
    );
    const onCopy = vi.fn();
    const onUse = vi.fn();
    await act(async () => root.render(createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
      createElement(ReadOnlySkillDrawerContent, { row: lists.builtIn[0]!, busy: false, use: { on: true, onChange: onUse } }))));
    expect(host.querySelector("[data-skill-source]")?.textContent).toBe("Built into Zeros");
    expect(button("Copy to mine")).toBeUndefined();
    expect(host.querySelector("textarea")?.readOnly).toBe(true);
    // Cust-Skills-More #1: Use stays switchable (D13); Read-only; Metadata as card rows.
    const use = host.querySelector<HTMLButtonElement>("[role=switch]")!;
    expect(use.getAttribute("aria-label")).toBe("Use zeros-design");
    expect(use.getAttribute("aria-checked")).toBe("true");
    expect(use.disabled).toBe(false);
    await click(use);
    expect(onUse).toHaveBeenCalledWith(false);
    expect(host.textContent).toContain("Read-only");
    const metadata = [...host.querySelectorAll("section")].find((section) => section.querySelector("h3")?.textContent === "Metadata")!;
    expect(metadata.querySelector("dl")).toBeNull();
    expect(metadata.textContent).toContain("Stored atInside the app");
    expect(metadata.textContent).toContain("Identifierzeros-design");
    await act(async () => root.render(createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
      createElement(ReadOnlySkillDrawerContent, { row: lists.other[0]!, busy: false, onCopy }))));
    expect(host.querySelector("[data-skill-source]")?.textContent).toBe("Claude Code");
    expect(host.textContent).toContain("Edit it in Claude Code, or copy it to yours to change it here.");
    expect(host.querySelector("[role=switch]")).toBeNull();
    await click(button("Copy to mine"));
    expect(onCopy).toHaveBeenCalled();
  });
});
