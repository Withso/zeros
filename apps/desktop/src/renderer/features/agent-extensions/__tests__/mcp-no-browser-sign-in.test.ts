// @vitest-environment jsdom
// Signing in without a browser (Cust-MCP-Signin #2): a dialog over the page
// with the link to copy and the code to paste. It says the engine can't open
// a browser only when the engine chose this path.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { McpNoBrowserSignInDialog, type McpNoBrowserState } from "../customize/mcp-no-browser-sign-in";

let host: HTMLDivElement;
let root: Root;
const onCancel = vi.fn();
const onComplete = vi.fn();

const render = (state: McpNoBrowserState | null, busy = false) => act(async () => root.render(
  createElement(McpNoBrowserSignInDialog, { state, busy, onCancel, onComplete }),
));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (name: string) => [...dialog()!.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onCancel.mockReset();
  onComplete.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("signing in without a browser (Cust-MCP-Signin #2)", () => {
  it("says the engine can't open a browser when it chose this, and finishes with the pasted code", async () => {
    await render({ server: "figma", url: "https://figma.example/authorize?x=1", engine: true });
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Sign in to figma");
    expect(dialog()!.textContent).toContain("This engine can’t open a browser. Open this link on any device, then paste the code or the page’s address.");
    expect(dialog()!.querySelector<HTMLInputElement>("input[readonly]")!.value).toBe("https://figma.example/authorize?x=1");
    expect(button("Finish sign-in")!.disabled).toBe(true);
    await type(dialog()!.querySelector<HTMLInputElement>("input[type=password]")!, " code=abc ");
    await act(async () => button("Finish sign-in")!.click());
    expect(onComplete).toHaveBeenCalledExactlyOnceWith("code=abc");
    await act(async () => button("Cancel")!.click());
    expect(onCancel).toHaveBeenCalled();
  });

  it("leaves the engine line out when the person chose to sign in without a browser", async () => {
    await render({ server: "figma", url: "https://figma.example/authorize", engine: false });
    expect(dialog()!.textContent).not.toContain("This engine can’t open a browser.");
    expect(dialog()!.textContent).toContain("Open this link on any device, then paste the code or the page’s address.");
  });

  it("returns focus to where sign-in started when it closes", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    await render({ server: "figma", url: "https://figma.example/authorize", engine: false });
    expect(document.activeElement).not.toBe(opener);
    await render(null);
    // Radix moves focus on close after a task.
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("shows nothing without a sign-in", async () => {
    await render(null);
    expect(dialog()).toBeNull();
  });
});
