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
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => fixture.bridge, useBridgeStatus: () => "connected" }));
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
      fixture.libraries.set(layer, (fixture.libraries.get(layer) ?? []).map((skill) => skill.id === params.name
        ? { ...skill, status: params.enabled ? "available" as const : "disabled" as const } : skill));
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
function Page({ repoRoot }: { repoRoot?: string }) {
  const skills = useCustomizeSkills({ repoRoot, repositoryName: repoRoot ? "Repo A" : undefined, active: true });
  return createElement(Fragment, null, skills.list,
    createElement(SideDrawer, { open: skills.drawer !== null, mode: "side", onClose: skills.close }, skills.drawer));
}
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const render = async (repoRoot?: string) => { await act(async () => root.render(createElement(Page, { repoRoot }))); await flush(); };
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

  it("copies into a repository library under a name the user library doesn't use", async () => {
    fixture.libraries.set("user", [...fixture.libraries.get("user")!, { id: "pdf", name: "pdf", description: "Mine", body: "Mine.", revision: "rp", sourcePath: "/u/pdf/SKILL.md", status: "available" }]);
    await render("/repo/a");
    await click(button(/^pdf/));
    await click(button("Copy to mine"));
    expect(fixture.calls.find((call) => call.op === "skills.saveZeros")?.params).toEqual({
      name: "pdf-2", description: "Read PDFs", body: "Use pdftotext.", repoRoot: "/repo/a", expectedRevision: null,
    });
    expect(host.querySelector("[role=dialog] h2")?.textContent).toBe("pdf-2");
  });

  it("creates in the repository layer and removes from the menu", async () => {
    await render("/repo/a");
    expect(host.textContent).toContain("In Repo A");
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
    await click(button("Create skill"));
    expect(fixture.calls.find((call) => call.op === "skills.saveZeros")?.params).toMatchObject({ name: "notes", repoRoot: "/repo/a", expectedRevision: null });
    expect(dialog().querySelector("h2")?.textContent).toBe("notes");
    expect(fixture.calls.find((call) => call.op === "skills.setZerosEnabled")?.params).toEqual({ name: "notes", enabled: false, repoRoot: "/repo/a" });
    expect(dialog().querySelector("[aria-label='Use notes'][role=switch]")?.getAttribute("aria-checked")).toBe("false");
    await drawerMenu(host, "Remove");
    expect(fixture.calls.find((call) => call.op === "skills.removeZeros")?.params).toEqual({ name: "notes", repoRoot: "/repo/a", expectedRevision: "saved" });
    expect(host.querySelector("[role=dialog]")).toBeNull();
    expect(host.textContent).toContain("No skills yet.");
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
