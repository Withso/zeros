// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const engine = vi.hoisted(() => ({ state: vi.fn() }));
vi.mock("@/renderer/platform/files", async load => ({
  ...await load<typeof import("@/renderer/platform/files")>(), workspaceLfsFileState: engine.state,
}));

import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import { WorkbenchTabStatusScope } from "../../tab-status";
import { FileMediaPreview } from "../file-media-preview";

const cwd = "/work/atlanta", path = "public/sign-in.png", standIn = "data:image/png;base64,AAAA";
let root: Root, view: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  root = createRoot(view = document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  document.body.replaceChildren();
});

const render = (source: string, reload?: () => Promise<unknown>) => root.render(h(TooltipProvider, null,
  h(WorkbenchTabStatusScope, { active: true, children: h(FileMediaPreview, { kind: "image", cwd, path, source, reload, active: true, actionsContainer: null }) })));
/** The tab as it is after its picture couldn't be decoded. */
async function show(reload?: () => Promise<unknown>) {
  await act(async () => render(standIn, reload));
  await act(async () => { view.querySelector("img")!.dispatchEvent(new Event("error")); });
}
const button = () => [...view.querySelectorAll("button")].find(item => item.textContent === "Try again");
const loading = () => view.querySelector("[aria-label='Loading']");
const words = () => view.querySelector("[data-slot='empty-state'] p")?.textContent ?? null;

describe("a picture that can't be shown", () => {
  it("says so when the picture itself is broken, after one more read", async () => {
    const reload = vi.fn(async () => {});
    engine.state.mockResolvedValue("ready");
    await show(reload);
    expect(engine.state).toHaveBeenCalledExactlyOnceWith(cwd, path, false);
    expect(reload).toHaveBeenCalledOnce();
    expect(words()).toBe("This image can't be previewed. Download it to open it.");
    expect(button()).toBeUndefined();
  });

  it.each([
    ["the engine has no answer", async () => { throw new Error("unknown operation"); }],
    ["it is in the cloud or on a connected computer", async () => null],
  ])("says so when %s", async (_, answer) => {
    const reload = vi.fn(async () => {});
    engine.state.mockImplementation(answer);
    await show(reload);
    expect(words()).toBe("This image can't be previewed. Download it to open it.");
    expect(reload).not.toHaveBeenCalled();
  });

  it("asks for nothing when the picture isn't the one in the workspace", async () => {
    await show();
    expect(engine.state).not.toHaveBeenCalled();
    expect(words()).toBe("This image can't be previewed. Download it to open it.");
  });

  it("names Git LFS when it isn't installed, without a button", async () => {
    engine.state.mockResolvedValue("missing");
    await show(vi.fn(async () => {}));
    expect(words()).toBe("Install Git LFS to see this image");
    expect(button()).toBeUndefined();
  });

  it("only shows the loading sign while the picture downloads, and then the picture", async () => {
    let answer!: (state: string) => void;
    engine.state.mockResolvedValueOnce("pending").mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const reload = vi.fn(async () => render("data:image/png;base64,BBBB"));
    await show(reload);
    expect(loading()).toBeNull();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
    expect(loading()).not.toBeNull();
    expect(view.textContent).not.toMatch(/image|LFS|Loading/);
    await act(async () => answer("ready"));
    expect(engine.state.mock.calls).toEqual([[cwd, path, false], [cwd, path, false]]);
    expect(loading()).toBeNull();
    expect(words()).toBeNull();
    expect(view.querySelector("img")).toMatchObject({ hidden: false, src: expect.stringContaining("BBBB") });
  });

  it("offers another try after a failed download, and stops asking when the tab closes", async () => {
    const reload = vi.fn(async () => {});
    engine.state.mockResolvedValueOnce("failed");
    await show(reload);
    expect(words()).toBe("Couldn’t download this image");
    let answer!: (state: string) => void;
    engine.state.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    await act(async () => button()!.click());
    expect(engine.state).toHaveBeenLastCalledWith(cwd, path, true);
    expect(loading()).not.toBeNull();
    expect(words()).toBeNull();
    await act(async () => root.render(null));
    await act(async () => answer("pending"));
    expect(engine.state).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });
});
