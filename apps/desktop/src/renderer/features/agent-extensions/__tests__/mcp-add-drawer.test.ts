// @vitest-environment jsdom
// The Add drawer's two steps (Cust-MCP-Add, Cust-MCP-Add-flows): a paste box
// and Custom server, then the server's form with Back.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SideDrawer } from "../../../shared/ui/primitives/side-drawer";
import { McpAddDrawerContent, sharedServerName } from "../customize/mcp-add-drawer";
import { draftError, secureDraftFromServer, type Draft } from "../mcp-server-model";
import { pngLogo } from "./mcp-custom-logo-fixture";

// The import step scans other tools over the bridge; here it is a marker with its two exits.
vi.mock("../customize/mcp-import-step", async () => {
  const { createElement: h } = await import("react");
  return {
    McpImportStep: ({ onBack, onDone }: { onBack: () => void; onDone: () => void }) => h("div", { "data-import-step": "" },
      h("button", { onClick: onBack }, "Back to pick"), h("button", { onClick: onDone }, "Done importing")),
  };
});

vi.mock("../customize/mcp-logo-file", async (original) => ({ ...await original<object>(), mcpLogoFromFile: async () => pngLogo() }));

let host: HTMLDivElement;
let root: Root;
const onAdd = vi.fn(async (_draft: Draft, _where: { thisComputer: boolean; required?: boolean; toolRules?: unknown; excluded?: string[]; logo?: string }) => true);
const onCancel = vi.fn();

type Extra = Partial<Parameters<typeof McpAddDrawerContent>[0]>;
const render = (canImport = false, initialStep?: "import", thisComputerOption = false, extra: Extra = {}) => act(async () => root.render(
  createElement(SideDrawer, { open: true, mode: "side", onClose: () => {} },
    createElement(McpAddDrawerContent, {
      targetLabel: "Myself", targetHint: "runs on this computer and in your cloud chats.", takenNames: new Set<string>(),
      canImport, ...(initialStep ? { initialStep } : {}), thisComputerOption, findDuplicate: () => null, onAdd, onCancel, ...extra,
    })),
));
const exact = (name: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const before = (first: string, second: string) => {
  const text = host.textContent ?? "";
  return text.indexOf(first) >= 0 && text.indexOf(first) < text.indexOf(second);
};
const button = (name: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim().startsWith(name));
const title = () => host.querySelector("h2")!.textContent;
const paste = () => host.querySelector<HTMLInputElement>("input[aria-label='Paste a URL or a config']");
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onAdd.mockClear(); onCancel.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the Add drawer", () => {
  it("starts with the paste box, Custom server and where it adds, and no form", async () => {
    await render();
    expect(title()).toBe("Add MCP server");
    expect(paste()).not.toBeNull();
    expect(button("Custom server")!.textContent).toContain("A URL or a command");
    expect(button("Import from other tools")).toBeUndefined();
    expect(host.textContent).toContain("Adds to Myself: runs on this computer and in your cloud chats.");
    expect(button("Add server")).toBeUndefined();
  });

  it("offers Import only where it applies (D28)", async () => {
    await render(true);
    await act(async () => button("Import from other tools")!.click());
    expect(host.querySelector("[data-import-step]")).not.toBeNull();
    await act(async () => button("Back to pick")!.click());
    expect(title()).toBe("Add MCP server");
    await act(async () => button("Import from other tools")!.click());
    await act(async () => button("Done importing")!.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("opens on the import step for the first-run offer, only where Import applies", async () => {
    await render(true, "import");
    expect(host.querySelector("[data-import-step]")).not.toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(false, "import");
    expect(host.querySelector("[data-import-step]")).toBeNull();
    expect(title()).toBe("Add MCP server");
  });

  it("offers a pasted URL as a custom server, fills the form, and Back returns to the paste box", async () => {
    await render();
    await type(paste()!, "https://docs.example/mcp");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    // An unknown address: no Found row, only "Add as a custom server" (Cust-MCP-Add-flows #1).
    expect(title()).toBe("Add MCP server");
    expect(host.querySelector("[aria-label='Found']")).toBeNull();
    expect(host.textContent).toContain("Pasting JSON or TOML from another tool lists every server it holds, ready to import.");
    await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("Add as a custom server"))!.click());
    expect(title()).toBe("Custom server");
    expect(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("https://docs.example/mcp");
    // Sign in is the default, so the button says what happens next.
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transport: "http", url: "https://docs.example/mcp" }), { thisComputer: false });
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label='Back']")!.click());
    expect(title()).toBe("Add MCP server");
  });

  it("says You can change it. under the logo line, and adds the server with the logo picked (Cust-MCP-Add-flows #2)", async () => {
    await render();
    await type(paste()!, "https://mcp.acme.dev/mcp");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("Add as a custom server"))!.click());
    expect(host.textContent).toContain("You can change it.");
    const input = host.querySelector<HTMLInputElement>("input[type='file']")!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "logo.png", { type: "image/png" })], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(host.textContent).toContain("Your own logo.");
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: "https://mcp.acme.dev/mcp" }), { thisComputer: false, logo: pngLogo() });
  });

  it("finds a known product from its address and names it after the product", async () => {
    await render();
    await type(paste()!, "https://mcp.linear.app/mcp");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const found = host.querySelector<HTMLElement>("[aria-label='Found']")!;
    expect(found.textContent).toContain("Linear");
    expect(found.textContent).toContain("mcp.linear.app · known server");
    // One card holds the product and the custom fallback; Custom server and
    // the note leave while a paste is found (Cust-MCP-Add-flows #1).
    expect(found.textContent).toContain("Add as a custom server");
    expect(found.textContent).toContain("https://mcp.linear.app/mcp");
    expect(button("Custom server")).toBeUndefined();
    expect(host.textContent).not.toContain("Adds to");
    await act(async () => [...found.querySelectorAll("button")].find((node) => node.textContent === "Add")!.click());
    expect(title()).toBe("Custom server");
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "linear", auth: "oauth", url: "https://mcp.linear.app/mcp" }), { thisComputer: false });
  });

  it.each([
    ["local", "This computer", "Linear is already on This computer. Add your own copy anyway?", false],
    ["org", "Acme", "Acme already shares this server. Add your own copy anyway?", false],
    // Adding to a cloud target asks the same way, once.
    ["org", "Acme", "Acme already shares this server. Add your own copy anyway?", true],
  ])("asks once in the drawer when %s has the same address, and Add server adds anyway (D37, Q6 A; in cloud: %s)", async (view, viewLabel, warning, inCloud) => {
    const existing = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
    await render(false, undefined, false, { inCloud, findDuplicate: () => ({ view: view as "local" | "org", viewLabel, server: existing }) });
    await type(paste()!, "https://mcp.linear.app/mcp");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => [...host.querySelector<HTMLElement>("[aria-label='Found']")!.querySelectorAll("button")].find((node) => node.textContent === "Add")!.click());
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).not.toHaveBeenCalled();
    expect(host.querySelector("[role='alert']")!.textContent).toBe(warning);
    // One Cancel, the drawer's; the add button stays and adds anyway.
    expect([...host.querySelectorAll("button")].filter((node) => node.textContent === "Cancel")).toHaveLength(1);
    expect(exact("Add anyway")).toBeUndefined();
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: "https://mcp.linear.app/mcp" }), { thisComputer: false });
  });

  it("says when pasted text holds nothing to add, and stays on the first step", async () => {
    await render();
    await type(paste()!, "{ \"mcpServers\": ");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(title()).toBe("Add MCP server");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("adds to This computer from Myself when This computer only is ticked", async () => {
    await render(false, undefined, true);
    await type(paste()!, "https://docs.example/mcp");
    await act(async () => paste()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("Add as a custom server"))!.click());
    expect(host.textContent).toContain("Install for");
    const box = [...host.querySelectorAll("label")].find((node) => node.textContent?.includes("This computer only"))!;
    await act(async () => box.click());
    expect(host.textContent).toContain("Only on this computer, in every organization.");
    // Install for sits above Advanced, and the step has no footnote (Cust-MCP-Add-flows #2).
    expect(before("Install for", "Advanced client identity")).toBe(true);
    expect(host.textContent).not.toContain("Adds to");
    await act(async () => button("Add and sign in")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: "https://docs.example/mcp" }), { thisComputer: true });
  });

  it("opens an empty form from Custom server", async () => {
    await render();
    await act(async () => button("Custom server")!.click());
    expect(title()).toBe("Custom server");
    expect(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!.value).toBe("");
    await act(async () => button("Cancel")!.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("labels a command's variables, adds them from a card row and says Add server (Cust-MCP-States #3)", async () => {
    await render(false, undefined, true);
    await act(async () => button("Custom server")!.click());
    // A new server has no one signed in yet: no edit note (Cust-MCP-Edit-flows #1).
    expect(host.textContent).toContain("Sign-in");
    expect(host.textContent).not.toContain("asks every account to sign in again");
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[role='radio'], button")].find((node) => node.textContent === "Command")!.click());
    expect(host.textContent).toContain("Environment variables");
    expect(host.querySelector("input[aria-label='Variable name 1']")).toBeNull();
    await act(async () => button("Add variable")!.click());
    expect(host.querySelector("input[aria-label='Variable name 1']")).not.toBeNull();
    expect(before("Install for", "Advanced")).toBe(true);
    expect(button("Add server")).toBeDefined();
  });

  it("shows the owner as a select members can't change, and the repository it adds to (Cust-MCP-Edit-flows #5)", async () => {
    await render(false, undefined, false, {
      targetLabel: "withso/zeros", targetHint: "only chats in this repository get it.", owner: "user",
      owners: [{ value: "user", label: "Myself" }, { value: "organization", label: "Acme" }], repository: "withso/zeros",
    });
    const owner = host.querySelector<HTMLButtonElement>("button[aria-label='Owner']")!;
    expect(owner.textContent).toContain("Myself");
    expect(owner.disabled).toBe(true);
    expect(host.textContent).toContain("Admins can pick Acme");
    const repository = host.querySelector<HTMLInputElement>("input[aria-label='Repository']")!;
    expect(repository.value).toBe("withso/zeros");
    expect(repository.readOnly).toBe(true);
    expect(host.textContent).toContain("Only chats in this repository get it");
    expect(host.textContent).not.toContain("Adds to");
  });

  it("lets an admin pick the owner", async () => {
    const onOwnerChange = vi.fn();
    await render(false, undefined, false, {
      owner: "user", owners: [{ value: "user", label: "Myself" }, { value: "organization", label: "Acme" }], onOwnerChange, repository: "withso/zeros",
    });
    expect(host.querySelector<HTMLButtonElement>("button[aria-label='Owner']")!.disabled).toBe(false);
    expect(host.textContent).not.toContain("Admins can pick");
  });

  it("shares a server with the organization from its own form (Cust-MCP-Edit-flows #2)", async () => {
    const repositories = { data: [{ value: "acme/app", label: "acme/app" }, { value: "acme/web", label: "acme/web" }], error: null };
    await render(false, undefined, false, { targetLabel: "Acme", shareWith: "Acme", takenNames: new Set(["notion"]), repositories });
    expect(title()).toBe("Share a server with Acme");
    expect(paste()).toBeNull();
    expect(host.textContent).toContain("Each member signs in");
    expect(host.textContent).toContain("Shared API key");
    // No None, no Name and no client identity of its own.
    expect([...host.querySelectorAll("[role='radio']")].map((node) => node.textContent)).not.toContain("None");
    expect(host.querySelector("input[placeholder='e.g. context7']")).toBeNull();
    expect(host.textContent).not.toContain("Advanced client identity");
    const members = host.querySelector<HTMLInputElement>("input[type='checkbox']")!;
    expect(members.checked).toBe(true);
    await type(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://mcp.notion.com/mcp");
    // Used in can leave repositories out before it's shared.
    const usedIn = host.querySelector<HTMLButtonElement>("button[aria-label^='Used in']")!;
    expect(usedIn.disabled).toBe(false);
    expect(usedIn.textContent).toBe("All repositories");
    await act(async () => usedIn.click());
    const web = [...document.querySelectorAll<HTMLElement>("[data-mcp-share-used-in] label")].find((node) => node.textContent === "acme/web")!;
    await act(async () => web.click());
    expect(usedIn.textContent).toBe("All but acme/web");
    await act(async () => exact("Share")!.click());
    // Named for its address, after the name the organization already has.
    expect(onAdd).toHaveBeenLastCalledWith(expect.objectContaining({ name: "notion-2", url: "https://mcp.notion.com/mcp", auth: "oauth" }),
      { thisComputer: false, required: false, excluded: ["acme/web"], toolRules: { v: 1, defaults: { changes: "ask" } } });
  });

  it("sets the most a shared server's tools may do: Off, Ask or Allow (Cust-MCP-Edit-flows #2)", async () => {
    await render(false, undefined, false, { targetLabel: "Acme", shareWith: "Acme" });
    const ceiling = host.querySelector<HTMLElement>("[role='radiogroup'][aria-label='Most it may do']")!;
    const choice = (label: string) => [...ceiling.querySelectorAll<HTMLButtonElement>("[role='radio']")].find((node) => node.textContent === label)!;
    // D4: changing tools ask first unless the admin chooses otherwise.
    expect(choice("Ask").getAttribute("aria-checked")).toBe("true");
    // U9: each member can make it stricter for themselves.
    expect(ceiling.closest("div")!.parentElement!.textContent).toContain("Members can be stricter, never looser");
    await type(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://mcp.notion.com/mcp");
    onAdd.mockResolvedValueOnce(false);
    await act(async () => choice("Off").click());
    await act(async () => exact("Share")!.click());
    expect(onAdd).toHaveBeenLastCalledWith(expect.objectContaining({ name: "notion" }),
      { thisComputer: false, required: false, excluded: [], toolRules: { v: 1, defaults: { read_only: "off", changes: "off" } } });
    await act(async () => choice("Allow").click());
    await act(async () => exact("Share")!.click());
    expect(onAdd).toHaveBeenLastCalledWith(expect.anything(), { thisComputer: false, required: false, excluded: [], toolRules: { v: 1 } });
  });

  it("leaves the most it may do out for a shared command, whose tools aren't checked", async () => {
    await render(false, undefined, false, { targetLabel: "Acme", shareWith: "Acme" });
    await commandForm("npx -y db-mcp");
    expect(host.textContent).not.toContain("Most it may do");
    await act(async () => exact("Share")!.click());
    expect(onAdd).toHaveBeenLastCalledWith(expect.anything(), { thisComputer: false, required: false, excluded: [] });
  });

  it("requires a shared server when members can't turn it off", async () => {
    onAdd.mockResolvedValueOnce(false);
    await render(false, undefined, false, { targetLabel: "Acme", shareWith: "Acme" });
    await type(host.querySelector<HTMLInputElement>("input[placeholder='https://mcp.example.com/mcp']")!, "https://mcp.notion.com/mcp");
    const box = [...host.querySelectorAll("label")].find((node) => node.textContent?.includes("Members can turn it off"))!;
    await act(async () => box.click());
    await act(async () => exact("Share")!.click());
    expect(onAdd).toHaveBeenLastCalledWith(expect.objectContaining({ name: "notion" }),
      { thisComputer: false, required: true, excluded: [], toolRules: { v: 1, defaults: { changes: "ask" } } });
  });

  it("shows This computer only ticked and fixed in the This computer view (Cust-MCP-States #3)", async () => {
    await render(false, undefined, false, { targetLabel: "This computer", thisComputerFixed: true, secretsStayHere: true });
    await act(async () => button("Custom server")!.click());
    const box = [...host.querySelectorAll("label")].find((node) => node.textContent?.includes("This computer only"))!;
    const input = box.querySelector<HTMLInputElement>("input[type=checkbox]") ?? host.querySelector<HTMLInputElement>(`#${box.getAttribute("for")}`)!;
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
    expect(host.textContent).toContain("Install for");
  });

  const commandForm = async (line: string) => {
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[role='radio'], button")].find((node) => node.textContent === "Command")!.click());
    await type(host.querySelector<HTMLInputElement>("input[placeholder='npx -y @acme/mcp']")!, line);
    // The Share form names a command for its package.
    const name = host.querySelector<HTMLInputElement>("input[placeholder='e.g. context7']");
    if (name) await type(name, "db");
  };

  it("keeps a command that is a file on this Mac on This computer from Myself, ticked and locked with the reason (D19, D77)", async () => {
    await render(false, undefined, true, { inCloud: true });
    await act(async () => button("Custom server")!.click());
    await commandForm("/Users/me/bin/db-mcp --readonly");
    const box = [...host.querySelectorAll("label")].find((node) => node.textContent?.includes("This computer only"))!;
    const input = box.querySelector<HTMLInputElement>("input[type=checkbox]") ?? host.querySelector<HTMLInputElement>(`#${box.getAttribute("for")}`)!;
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
    expect(host.textContent).toContain("Its command is a file on this Mac.");
    await act(async () => exact("Add server")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: "/Users/me/bin/db-mcp" }), { thisComputer: true });
  });

  it("refuses to share a command whose working folder is on this Mac (D77)", async () => {
    await render(false, undefined, false, { targetLabel: "Acme", shareWith: "Acme", inCloud: true });
    await commandForm("npx -y db-mcp");
    await act(async () => button("Advanced")!.click());
    await type(host.querySelector<HTMLInputElement>("input[placeholder='Workspace folder']")!, "/Users/me/db");
    await act(async () => exact("Share")!.click());
    expect(host.querySelector("[role='alert']")!.textContent).toBe("Its working folder is on this Mac. Cloud chats can’t start it.");
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("adds a command that runs anywhere to Myself", async () => {
    await render(false, undefined, true, { inCloud: true });
    await act(async () => button("Custom server")!.click());
    await commandForm("npx -y db-mcp");
    await act(async () => exact("Add server")!.click());
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: "npx" }), { thisComputer: false });
  });

  it("says a command's values stay in this computer's Keychain only when it goes there (Cust-MCP-States #3)", async () => {
    await render(false, undefined, true);
    await act(async () => button("Custom server")!.click());
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[role='radio'], button")].find((node) => node.textContent === "Command")!.click());
    expect(host.textContent).toContain("Stored securely.");
    const box = [...host.querySelectorAll("label")].find((node) => node.textContent?.includes("This computer only"))!;
    await act(async () => box.click());
    expect(host.textContent).toContain("Values stay in this computer’s Keychain.");
    await act(async () => root.unmount());
    root = createRoot(host);
    await render(false, undefined, false, { targetLabel: "This computer", secretsStayHere: true });
    await act(async () => button("Custom server")!.click());
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[role='radio'], button")].find((node) => node.textContent === "Command")!.click());
    expect(host.textContent).toContain("Values stay in this computer’s Keychain.");
  });
});

describe("a shared server's name (Cust-MCP-Edit-flows #2)", () => {
  const draft = (extra: Partial<Parameters<typeof sharedServerName>[0]>) => ({ transport: "http" as const, url: "", command: "", args: [] as string[], ...extra });
  it("names it for its product, address or package, numbered when the name is taken", () => {
    expect(sharedServerName(draft({ url: "https://mcp.linear.app/mcp" }), new Set())).toBe("linear");
    expect(sharedServerName(draft({ url: "https://tools.acme.dev/mcp" }), new Set(["tools", "tools-2"]))).toBe("tools-3");
    expect(sharedServerName(draft({ transport: "stdio", command: "npx", args: ["-y", "@acme/db-mcp"] }), new Set())).toBe("db-mcp");
    expect(sharedServerName(draft({ transport: "stdio", command: "/usr/local/bin/tool" }), new Set())).toBe("tool");
    expect(sharedServerName(draft({ url: "not a url" }), new Set())).toBe("server");
  });

  it("keeps a generated name one the save accepts: not reserved, at most 128 characters with its number", () => {
    const valid = (name: string) => draftError({ ...secureDraftFromServer(null), transport: "http", url: "https://example.com/mcp", name }, new Set());
    expect(sharedServerName(draft({ transport: "stdio", command: "zeros-gateway" }), new Set())).toBe("zeros-gateway-2");
    const long = "a".repeat(200);
    const first = sharedServerName(draft({ transport: "stdio", command: `/bin/${long}` }), new Set());
    expect(first).toBe("a".repeat(128));
    expect(valid(first)).toBeNull();
    const second = sharedServerName(draft({ transport: "stdio", command: `/bin/${long}` }), new Set([first]));
    expect(second).toBe(`${"a".repeat(126)}-2`);
    expect(valid(second)).toBeNull();
    // A cut that ends in spaces is trimmed before it's checked, as the save trims it.
    const spaced = sharedServerName(draft({ transport: "stdio", command: `/bin/zeros-gateway${" ".repeat(115)}x` }), new Set());
    expect(spaced).toBe("zeros-gateway-2");
    expect(valid(spaced)).toBeNull();
  });
});
