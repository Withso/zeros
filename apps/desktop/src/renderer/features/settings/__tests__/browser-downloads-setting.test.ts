// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  native: true,
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock("../../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../../platform/runtime")>()),
  isNativeRuntime: () => fixture.native,
  nativeInvoke: fixture.invoke,
}));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...(await original<typeof import("../../../shared/ui/primitives/elements")>()),
  toast: fixture.toast,
}));
vi.mock("../../../shared/ui/primitives/select", async () => {
  const { createElement } = await import("react");
  type Props = { value?: string; disabled?: boolean; onValueChange?: (value: string) => void; children?: unknown };
  const Pass = ({ children }: Props) => createElement("span", null, children as never);
  return {
    // The menu itself is the shared primitive's; its choices stay visible here.
    Select: ({ value, disabled, onValueChange, children }: Props) =>
      createElement("select", { value, disabled, onChange: (event: { target: { value: string } }) => onValueChange?.(event.target.value) },
        createElement("option", { value: "" }), children as never),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: Props) => children as never,
    SelectItem: ({ value, children }: Props) => createElement("option", { value }, children as never),
    Pass,
  };
});

import { BrowserDownloadsSetting } from "../browser-downloads-setting";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.native = true;
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(h(BrowserDownloadsSetting)));
const select = () => container.querySelector("select")!;
const button = () => container.querySelector("button")!;
const choose = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select(), value);
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });

describe("Settings › Browser › Downloads", () => {
  it("shows where files go and the three choices", async () => {
    fixture.invoke.mockResolvedValue({ permission: "ask", folder: "Downloads folder" });
    await render();
    expect(fixture.invoke.mock.calls).toEqual([["browser:download-settings", {}]]);
    expect(container.querySelector("h2")?.textContent).toBe("Downloads");
    expect(container.textContent).toContain("Download locationDownloads folderChange");
    expect([...select().options].map(({ text }) => text)).toEqual(["", "Always allow", "Ask every time", "Never allow"]);
    expect(select().value).toBe("ask");
  });

  it("is not there without the Mac app", async () => {
    fixture.native = false;
    await render();
    expect(container.innerHTML).toBe("");
    expect(fixture.invoke).not.toHaveBeenCalled();
  });

  it("saves a choice, and sends no path when it changes the folder", async () => {
    fixture.invoke.mockResolvedValueOnce({ permission: "ask", folder: "Downloads folder" });
    await render();
    fixture.invoke.mockResolvedValueOnce({ permission: "never", folder: "Downloads folder" });
    await choose("never");
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-permission", { permission: "never" });
    expect(select().value).toBe("never");
    fixture.invoke.mockResolvedValueOnce({ permission: "never", folder: "~/Work/exports" });
    await act(async () => button().click());
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-folder", {});
    expect(container.textContent).toContain("~/Work/exports");
  });

  it("goes back to the old value when it can't be saved", async () => {
    fixture.invoke.mockResolvedValueOnce({ permission: "ask", folder: "Downloads folder" });
    await render();
    fixture.invoke.mockRejectedValueOnce(new Error("keychain"));
    await choose("always");
    expect(select().value).toBe("ask");
    expect(fixture.toast.error).toHaveBeenCalledExactlyOnceWith("Browser setting could not be saved.", { description: "Try again in a moment." });
  });
});
