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
}));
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
function Page({ repoRoot, organizationName }: { repoRoot?: string; organizationName?: string | null }) {
  const skills = useCustomizeSkills({ repoRoot, repositoryName: repoRoot ? "Repo A" : undefined, organizationName, active: true });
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

  it("says cloud chats and the organization's skills come later (Set-Prop-customize-skills #1)", async () => {
    const description = () => host.querySelector("[aria-label='Skills'] h2 + p")?.textContent;
    await render(undefined, "Acme");
    expect(description()).toBe("Agents use these in new chats here. Cloud chats and Acme skills come later.");
    // Local, with no organization: only cloud chats come later.
    await render(undefined, null);
    expect(description()).toBe("Agents use these in new chats here. Cloud chats come later.");
    await render("/repo/a", "Acme");
    expect(description()).toBe("In Repo A. Agents use these in new chats there.");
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

  it("closes the drawer when the layer changes", async () => {
    await render();
    await click(button(/^review/));
    expect(host.querySelector("[role=dialog]")).not.toBeNull();
    await render("/repo/a");
    expect(host.querySelector("[role=dialog]")).toBeNull();
  });
});
