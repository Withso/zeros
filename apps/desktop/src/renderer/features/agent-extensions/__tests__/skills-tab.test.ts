// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionEntry } from "@zeros/protocol/agent-extensions";
import { drawerMenu } from "./mcp-drawer-helpers";

const fixture = vi.hoisted(() => ({
  bridge: {
    executionIdentity: { kind: "local" } as { kind: string },
    onExecutionIdentityChange: () => () => {},
    on: () => () => {},
  },
  libraries: new Map<string, ExtensionEntry[]>(),
  calls: [] as { op: string; params: Record<string, unknown> }[],
  toasts: [] as { kind: string; text: string; action?: { label: string; onClick: () => void } }[],
  saveConflict: false,
  opened: [] as string[][],
  status: "connected",
}));
vi.mock("../../../platform/app", async (original) => ({
  ...await original<typeof import("../../../platform/app")>(),
  canOpenPathLocally: () => true,
  revealInFinder: vi.fn(async () => {}),
}));
vi.mock("../../../shell/workbench/file-download", () => ({
  openWorkspaceFile: vi.fn(async (folder: string, file: string) => { fixture.opened.push([folder, file]); }),
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => {
  const actual = await original<typeof import("../../../shared/ui/primitives/elements")>();
  const toast = Object.assign(
    vi.fn((text: string, options?: { action?: { label: string; onClick: () => void } }) => { fixture.toasts.push({ kind: "info", text, ...(options?.action ? { action: options.action } : {}) }); }),
    {
      success: vi.fn((text: string) => { fixture.toasts.push({ kind: "success", text }); }),
      error: vi.fn((text: string) => { fixture.toasts.push({ kind: "error", text }); }),
    },
  );
  return { ...actual, toast };
});
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => fixture.bridge, useBridgeStatus: () => fixture.status }));
vi.mock("../../../platform/bridge/workspace-bridge", async (original) => ({
  ...await original<typeof import("../../../platform/bridge/workspace-bridge")>(),
  workspaceOp: vi.fn(async (_bridge: unknown, op: string, params: Record<string, unknown>) => {
    fixture.calls.push({ op, params });
    const layer = String(params.repoRoot ?? "user");
    if (op === "extensions.list") {
      if (params.provider === "zeros") return { entries: fixture.libraries.get(layer) ?? [], warnings: [] };
      if (params.provider === "claude") return { entries: [{ id: "/c/pdf/SKILL.md", name: "pdf", description: "Read PDFs", body: "Use pdftotext.", sourcePath: "/c/pdf/SKILL.md", status: "configured" }], warnings: [] };
      throw new Error("Not available");
    }
    if (op === "skills.saveZeros" && fixture.saveConflict) {
      // Another editor wrote the file: the engine refuses, and the list now has the new revision.
      fixture.libraries.set(layer, (fixture.libraries.get(layer) ?? []).map((skill) => skill.id === params.name ? { ...skill, body: "Edited elsewhere.", revision: "disk" } : skill));
      throw new Error("This skill changed or already exists. Refresh it before saving.");
    }
    if (op === "skills.renameZeros") {
      const library = fixture.libraries.get(layer) ?? [];
      if (library.some((skill) => skill.id === params.newName)) throw new Error(`A skill named ${String(params.newName)} already exists.`);
      const renamed = library.find((skill) => skill.id === params.name)!;
      const next = { ...renamed, id: String(params.newName), name: String(params.newName), revision: `renamed-${String(params.newName)}`, sourcePath: `/${layer}/${String(params.newName)}/SKILL.md` };
      fixture.libraries.set(layer, [...library.filter((skill) => skill.id !== params.name), next]);
      return next;
    }
    if (op === "skills.saveZeros") {
      const saved: ExtensionEntry = { id: String(params.name), name: String(params.name), description: String(params.description), body: String(params.body),
        revision: "saved", sourcePath: `/${layer}/${String(params.name)}/SKILL.md`, status: "available" };
      fixture.libraries.set(layer, [...(fixture.libraries.get(layer) ?? []).filter((skill) => skill.id !== saved.id), saved]);
      return saved;
    }
    if (op === "skills.setZerosEnabled") {
      fixture.libraries.set(layer, (fixture.libraries.get(layer) ?? []).map((skill) => (params.builtin ? skill.readOnly && skill.name === params.name : skill.id === params.name)
        ? { ...skill, status: params.enabled ? "available" as const : "disabled" as const } : skill));
      return { ok: true };
    }
    if (op === "skills.setZerosUsedIn") {
      fixture.libraries.set("user", (fixture.libraries.get("user") ?? []).map((skill) => {
        if (skill.id !== params.name) return skill;
        const { usedIn: _usedIn, ...rest } = skill;
        return params.repoRoots ? { ...rest, usedIn: params.repoRoots as string[] } : rest;
      }));
      return { ok: true };
    }
    if (op === "skills.removeZeros") {
      fixture.libraries.set(layer, (fixture.libraries.get(layer) ?? []).filter((skill) => skill.id !== params.name));
      return { ok: true };
    }
    return {};
  }),
}));

const { useCustomizeSkills } = await import("../customize/skills-tab");
const { SideDrawer } = await import("../../../shared/ui/primitives/side-drawer");
const { extensionResource } = await import("../extensions-cache");

let host: HTMLDivElement;
let root: Root;
const REPOSITORIES = [{ repoRoot: "/repo/a", name: "Repo A" }, { repoRoot: "/repo/b", name: "Repo B" }];
function Page({ repoRoot, organizationName }: { repoRoot?: string; organizationName?: string | null }) {
  const skills = useCustomizeSkills({ repoRoot, repositories: REPOSITORIES, organizationName, active: true });
  return createElement(Fragment, null, skills.list,
    createElement(SideDrawer, { open: skills.drawer !== null, mode: "side", onClose: skills.close }, skills.drawer));
}
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const render = async (repoRoot?: string, organizationName?: string | null) => { await act(async () => root.render(createElement(Page, { repoRoot, organizationName }))); await flush(); };
const button = (name: string | RegExp) => [...host.querySelectorAll("button")].find((node) =>
  typeof name === "string" ? node.textContent?.trim() === name : name.test(node.textContent ?? ""));
const click = async (node: HTMLElement | undefined) => { await act(async () => { node!.click(); }); await flush(); };
const region = (name: string) => host.querySelector(`[aria-label="${name}"]`);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  extensionResource(fixture.bridge as never).cache.invalidateAll();
  fixture.calls = [];
  fixture.toasts = [];
  fixture.saveConflict = false;
  fixture.opened = [];
  fixture.status = "connected";
  fixture.libraries = new Map([
    ["user", [
      { id: "review", name: "review", description: "Review changes", body: "Read the diff.", revision: "r1", sourcePath: "/u/review/SKILL.md", status: "available" },
      { id: "broken", name: "broken", description: "", body: "---\nname: broken", revision: "rb", sourcePath: "/u/broken/SKILL.md", status: "available", warning: "Front matter isn’t closed." },
      { id: "builtin:zeros-design", name: "zeros-design", description: "Design", body: "Frames.", sourcePath: "/app/zeros-design/SKILL.md", status: "available", sourceId: "builtin", readOnly: true },
    ]],
    ["/repo/a", []],
  ]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the Skills tab", () => {
  it("lists this computer's skills, Needs attention, Built in and From other tools without a provider process", async () => {
    await render();
    expect(host.querySelector("h2")?.textContent).toBe("Skills on this computer");
    expect(region("Needs attention")?.textContent).toContain("Front matter isn’t closed.");
    expect(region("Your skills")?.textContent).not.toContain("broken");
    expect(region("Your skills")?.textContent).toContain("review");
    expect(region("Built into Zeros")?.textContent).toContain("zeros-design");
    expect(region("Also on this computer")?.textContent).toContain("From Claude Code");
    const native = fixture.calls.filter((call) => call.op === "extensions.list" && call.params.provider !== "zeros");
    expect(native.length).toBeGreaterThan(0);
    expect(native.every((call) => call.params.localOnly === true)).toBe(true);
    // Fix opens the broken file's problem; Edit here, its raw text.
    await click(button("Fix"));
    expect(host.querySelector("[role=dialog] h2")?.textContent).toBe("broken");
    expect(host.querySelector("[role=dialog] [data-skill-problem] pre")?.textContent).toBe("---\nname: broken");
    await click(button("Edit here"));
    expect(host.querySelector<HTMLTextAreaElement>("[role=dialog] textarea")?.value).toBe("---\nname: broken");
  });

  it("offline: Retry with its icon, your skills greyed, New skill still offered (Cust-Skills-States #2)", async () => {
    await render();
    fixture.status = "reconnecting";
    await render();
    const yours = region("Your skills")!;
    const notice = [...yours.querySelectorAll("[data-slot='message-row']")].find((node) => node.textContent?.includes("Can’t reach the engine on this computer"))!;
    const retry = [...notice.querySelectorAll("button")].find((node) => node.textContent === "Retry")!;
    // Secondary, outlined: the frame's Retry, not a ghost text button.
    expect(retry.className).toContain("border-border3");
    expect(retry.querySelector("svg")).not.toBeNull();
    const name = yours.querySelector("[data-skill-row] [data-skill-name]")!;
    expect(name.textContent).toBe("review");
    expect(name.className).toContain("text-fg3");
    expect(button("New skill")!.disabled).toBe(false);
  });

  it("says cloud chats and the organization's skills come later (Set-Prop-customize-skills #1)", async () => {
    const description = () => host.querySelector("[aria-label='Skills'] h2 + p")?.textContent;
    await render(undefined, "Acme");
    expect(description()).toBe("Agents use these in new chats here. Cloud chats and Acme skills come later.");
    // Local, with no organization: only cloud chats come later.
    await render(undefined, null);
    expect(description()).toBe("Agents use these in new chats here. Cloud chats come later.");
    // A repository view still lists your library, its own skills after them.
    await render("/repo/a", "Acme");
    expect(description()).toBe("Agents use these in new chats here. Cloud chats and Acme skills come later.");
  });

  it("copies another tool's skill to mine, then opens it", async () => {
    await render();
    await click(button(/^pdf/));
    expect(host.querySelector("[data-skill-source]")?.textContent).toBe("Claude Code");
    await click(button("Copy to mine"));
    expect(fixture.calls.find((call) => call.op === "skills.saveZeros")?.params).toEqual({
      name: "pdf", description: "Read PDFs", body: "Use pdftotext.", expectedRevision: null,
    });
    expect(host.querySelector("[role=dialog] h2")?.textContent).toBe("pdf");
    expect(host.querySelector("[role=dialog]")?.textContent).toContain("Stored");
    expect(region("Your skills")?.textContent).toContain("pdf");
  });

  it("lists a repository's .zeros/skills under Also on this computer with Open; Yours stays your library (Set-Prop-customize-skills)", async () => {
    fixture.libraries.set("/repo/a", [
      { id: "review", name: "review", description: "Repo review", body: "Repo.", revision: "rr", sourcePath: "/repo/a/.zeros/skills/review/SKILL.md", status: "available" },
      { id: "review-ui", name: "review-ui", description: "Review UI", body: "UI.", revision: "ru", sourcePath: "/repo/a/.zeros/skills/review-ui/SKILL.md", status: "available" },
      { id: "builtin:zeros-design", name: "zeros-design", description: "Design", body: "Frames.", sourcePath: "/app/zeros-design/SKILL.md", status: "available", sourceId: "builtin", readOnly: true },
    ]);
    await render("/repo/a");
    expect(host.querySelector("[aria-label='Skills'] h2 + p")?.textContent).toBe("Agents use these in new chats here. Cloud chats come later.");
    expect(region("Your skills")?.textContent).toContain("Review changes");
    const also = region("Also on this computer")!;
    expect(also.textContent).toContain("From Zeros · .zeros/skills, overrides yours for this repository");
    expect(also.textContent).toContain("review-ui");
    expect(region("Built into Zeros")?.querySelectorAll("[data-skill-row]")).toHaveLength(1);
    await click(also.querySelector<HTMLButtonElement>("[aria-label='Open review-ui']")!);
    expect(fixture.opened).toEqual([["/repo/a/.zeros/skills/review-ui", "SKILL.md"]]);
    // Its drawer is read-only, keeps the Use switch and opens the file.
    await click(button(/^review-uiFrom Zeros/));
    expect(host.querySelector("[data-skill-source]")?.textContent).toBe("Zeros");
    await click(host.querySelector<HTMLButtonElement>("[role=dialog] [aria-label='Use review-ui'][role=switch]")!);
    expect(fixture.calls.find((call) => call.op === "skills.setZerosEnabled")?.params).toEqual({ name: "review-ui", enabled: false, repoRoot: "/repo/a" });
    expect(host.querySelector("[role=dialog] [aria-label='Use review-ui'][role=switch]")?.getAttribute("aria-checked")).toBe("false");
    // Switching to a view without a repository drops the section and the drawer.
    await render();
    expect(host.querySelector("[role=dialog]")).toBeNull();
    expect(region("Also on this computer")?.textContent).not.toContain("review-ui");
  });

  it("creates in your library from a repository view, for some repositories, and removes from the menu", async () => {
    fixture.libraries.set("user", []);
    await render("/repo/a");
    expect(host.textContent).toContain("No skills yet.");
    await click(button("New skill"));
    const dialog = () => host.querySelector("[role=dialog]")!;
    const set = async (index: number, value: string) => {
      const input = dialog().querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")[index]!;
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      await act(async () => { Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    // New skill: the Use switch comes first; off, the skill is created off.
    await click(dialog().querySelector<HTMLButtonElement>("[role=switch]")!);
    await set(0, "notes");
    await set(1, "Take notes");
    await set(2, "Write them down.");
    // Used in: Repo B only (Cust-Skills-Drawer #2).
    await click(dialog().querySelector<HTMLButtonElement>("[aria-label='Used in: All repositories']")!);
    await click([...document.querySelectorAll<HTMLElement>("[data-skill-used-in] label")].find((node) => node.textContent === "Repo B"));
    expect(dialog().querySelector("[aria-label='Used in: Repo B']")).not.toBeNull();
    await click(button("Create skill"));
    expect(fixture.calls.find((call) => call.op === "skills.saveZeros")?.params).toEqual({ name: "notes", description: "Take notes", body: "Write them down.", expectedRevision: null });
    expect(dialog().querySelector("h2")?.textContent).toBe("notes");
    expect(fixture.calls.find((call) => call.op === "skills.setZerosEnabled")?.params).toEqual({ name: "notes", enabled: false });
    expect(fixture.calls.find((call) => call.op === "skills.setZerosUsedIn")?.params).toEqual({ name: "notes", repoRoots: ["/repo/b"] });
    expect(dialog().querySelector("[aria-label='Use notes'][role=switch]")?.getAttribute("aria-checked")).toBe("false");
    expect(region("Your skills")?.querySelector("[data-skill-where]")?.textContent).toBe("Repo B");
    await drawerMenu(host, "Remove");
    expect(fixture.calls.find((call) => call.op === "skills.removeZeros")?.params).toEqual({ name: "notes", expectedRevision: "saved" });
    expect(host.querySelector("[role=dialog]")).toBeNull();
    expect(host.textContent).toContain("No skills yet.");
  });

  it("changes where a skill is used from its drawer, and back to every repository (Cust-Skills-Drawer #1)", async () => {
    await render();
    expect(region("Your skills")?.querySelector("[data-skill-where]")?.textContent).toBe("All repositories");
    await click(button(/^review/));
    const dialog = host.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toMatch(/Used in.*Stored/);
    await click(dialog.querySelector<HTMLButtonElement>("[aria-label='Used in: All repositories']")!);
    await click([...document.querySelectorAll<HTMLElement>("[data-skill-used-in] label")].find((node) => node.textContent === "Repo A"));
    expect(fixture.calls.find((call) => call.op === "skills.setZerosUsedIn")?.params).toEqual({ name: "review", repoRoots: ["/repo/a"] });
    expect(region("Your skills")?.querySelector("[data-skill-where]")?.textContent).toBe("Repo A");
    await click([...document.querySelectorAll<HTMLElement>("[data-skill-used-in] label")].find((node) => node.textContent === "All repositories"));
    expect(fixture.calls.filter((call) => call.op === "skills.setZerosUsedIn").at(-1)?.params).toEqual({ name: "review", repoRoots: null });
    expect(region("Your skills")?.querySelector("[data-skill-where]")?.textContent).toBe("All repositories");
  });

  it("switches a built-in skill off and on from its drawer (Cust-Skills-More #1, D13)", async () => {
    await render();
    expect(region("Built into Zeros")?.querySelector("[data-skill-where]")?.textContent).toBe("Design tab");
    await click(button(/^zeros-design/));
    const toggle = () => host.querySelector<HTMLButtonElement>("[role=dialog] [aria-label='Use zeros-design'][role=switch]")!;
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(toggle().disabled).toBe(false);
    await click(toggle());
    expect(fixture.calls.find((call) => call.op === "skills.setZerosEnabled")?.params).toEqual({ name: "zeros-design", enabled: false, builtin: true });
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });

  it("turns a skill off from its row and on again from its drawer", async () => {
    await render();
    const toggle = () => host.querySelector<HTMLButtonElement>("[aria-label='Use review'][role=switch]")!;
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await click(toggle());
    expect(fixture.calls.find((call) => call.op === "skills.setZerosEnabled")?.params).toEqual({ name: "review", enabled: false });
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await click(button(/^review/));
    const card = host.querySelector<HTMLButtonElement>("[role=dialog] [aria-label='Use review'][role=switch]")!;
    expect(card.getAttribute("aria-checked")).toBe("false");
    await click(card);
    expect(fixture.calls.filter((call) => call.op === "skills.setZerosEnabled").at(-1)?.params).toEqual({ name: "review", enabled: true });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("renames your skill in your library from a repository's view", async () => {
    await render("/repo/a");
    await click(button(/^review/));
    const name = [...host.querySelectorAll<HTMLInputElement>("[role=dialog] input")][0]!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "code-review"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { name.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    await flush();
    expect(fixture.calls.filter((call) => call.op === "skills.renameZeros").at(-1)?.params).toEqual({ name: "review", newName: "code-review", expectedRevision: "r1" });
  });

  it("renames a skill from its drawer, keeps it open under the new name, and Undo renames it back (Cust-Skills-Drawer #1)", async () => {
    await render();
    await click(button(/^review/));
    const name = () => [...host.querySelectorAll<HTMLInputElement>("[role=dialog] input")][0]!;
    const type = async (input: HTMLInputElement, value: string) => {
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const leave = async (input: HTMLElement) => { await act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); await flush(); };
    // A clash says so under the field and changes nothing.
    fixture.libraries.set("user", [...fixture.libraries.get("user")!, { id: "notes", name: "notes", description: "Notes", body: "Write.", revision: "rn", sourcePath: "/u/notes/SKILL.md", status: "available" }]);
    await type(name(), "notes");
    await leave(name());
    expect(host.querySelector("[role=dialog]")?.textContent).toContain("A skill named notes already exists.");
    expect(fixture.toasts.filter((item) => item.kind === "error")).toEqual([]);
    await type(name(), "code-review");
    await leave(name());
    expect(fixture.calls.filter((call) => call.op === "skills.renameZeros").at(-1)?.params).toEqual({ name: "review", newName: "code-review", expectedRevision: "r1" });
    expect(host.querySelector("[role=dialog] h2")?.textContent).toBe("code-review");
    expect(region("Your skills")?.textContent).toContain("code-review");
    const renamed = fixture.toasts.find((item) => item.text === "Renamed to code-review")!;
    expect(renamed.action?.label).toBe("Undo");
    await act(async () => { renamed.action!.onClick(); });
    await flush();
    expect(fixture.calls.filter((call) => call.op === "skills.renameZeros").at(-1)?.params).toEqual({ name: "code-review", newName: "review", expectedRevision: "renamed-code-review" });
    expect(region("Your skills")?.textContent).not.toContain("code-review");
    expect(host.querySelector("[role=dialog] h2")?.textContent).toBe("review");
  });

  it("shows a save that lost to a change on disk in the drawer, with Reload and no error toast (Cust-Skills-States #3)", async () => {
    await render();
    await click(button(/^review/));
    const body = host.querySelector<HTMLTextAreaElement>("[role=dialog] textarea")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(body, "My edit"); body.dispatchEvent(new Event("input", { bubbles: true })); });
    fixture.saveConflict = true;
    await act(async () => { body.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    await flush();
    expect(fixture.toasts).toEqual([]);
    expect(host.querySelector("[role=dialog] [role=status]")?.textContent).toContain("This file changed on disk. Your edit is kept.");
    expect(host.querySelector<HTMLTextAreaElement>("[role=dialog] textarea")?.value).toBe("My edit");
    await click(button("Reload"));
    expect(host.querySelector<HTMLTextAreaElement>("[role=dialog] textarea")?.value).toBe("Edited elsewhere.");
  });

  it("closes the drawer when the layer changes", async () => {
    await render();
    await click(button(/^review/));
    expect(host.querySelector("[role=dialog]")).not.toBeNull();
    await render("/repo/a");
    expect(host.querySelector("[role=dialog]")).toBeNull();
  });
});
