// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { htmlArtifactPrefix, visualizationPrefix } from "@zeros/protocol/visualize";
import { htmlFrameKind } from "../../../../../shared/html-frame-name";
import type { AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "../renderers/types";
import { HtmlArtifactCard, VisualizationCard } from "../renderers/visualization-card";

vi.mock("../../../shared/theme/use-theme-variant", () => ({ useThemeVariant: () => "light", useAppThemeRevision: () => 0 }));
const native = vi.hoisted(() => ({ active: false, invoke: vi.fn(), read: vi.fn() }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<object>(), isNativeRuntime: () => native.active, nativeInvoke: native.invoke }));
vi.mock("../../../platform/files", () => ({ readWorkspaceFile: native.read }));
const cloud = vi.hoisted(() => ({ status: null as string | null }));
vi.mock("../../../shell/sidebar-cloud-mark", () => ({ useCloudWorkspaceStatus: () => cloud.status }));
vi.mock("../../../shared/visualize/html", () => ({
  htmlArtifactHtml: (html: string) => html.replace("Map", "Custom"),
  visualizationHtml: vi.fn(async () => "<p></p>"),
  liveColors: () => ({}),
}));

const chart = visualizationPrefix + JSON.stringify({
  version: 1, title: "Report", columns: ["Count"], rows: [[2]], blocks: [{ kind: "table" }],
});

function mount(host: HTMLElement, card = VisualizationCard, snapshot = chart, chatId = "chat", cwd?: string) {
  const root = createRoot(host);
  act(() => root.render(createElement(card, {
    message: { id: "tool", rawOutput: snapshot } as AgentToolMessage, ctx: { chatId, attachmentCwd: cwd } as RendererContext,
  })));
  return root;
}

async function open(host: HTMLElement, card = VisualizationCard, snapshot = chart, chatId?: string, cwd?: string) {
  const root = mount(host, card, snapshot, chatId, cwd);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.querySelector("iframe")).not.toBeNull();
  return { root, frame: host.querySelector("iframe")! };
}

function expectLoading(host: HTMLElement, height: number, action: string) {
  const card = host.querySelector('section[aria-busy="true"]')!;
  expect(card).not.toBeNull();
  expect(card.querySelector<HTMLElement>("div[aria-hidden]")?.style.height).toBe(`${height}px`);
  expect(Array.from(card.querySelectorAll("button"), button => [button.textContent, button.disabled]))
    .toEqual([["Save HTML", true], [action, true]]);
}

function report(frame: HTMLIFrameElement, height: number, state = {}) {
  act(() => { window.dispatchEvent(new MessageEvent("message", {
    source: frame.contentWindow, data: { type: "zeros-visualization", state, height },
  })); });
}

it.each(["/personal", "/organization", "cloud://org/workspace"])("restores a card's view and height when its chat is reopened in %s", async cwd => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const first = await open(host, VisualizationCard, chart, "first", cwd);
  expect(first.frame.height).toBe("360");
  const state = { filter: "API" };
  report(first.frame, 633, state);
  act(() => first.root.unmount());

  const other = mount(host, VisualizationCard, chart, "second", cwd);
  expectLoading(host, 360, "Expand");
  act(() => other.unmount());
  const root = mount(host, VisualizationCard, chart, "first", cwd);
  expectLoading(host, 633, "Expand");
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.querySelector("iframe")?.height).toBe("633");
  const frame = host.querySelector("iframe")!;
  const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  act(() => { frame.dispatchEvent(new Event("load")); });
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ restore: state }), "*");
  report(frame, 521, state);
  expect(frame.height).toBe("521");
  expect(host.querySelector("button")?.disabled).toBe(false);
  act(() => root.unmount());
});

it("replaces the reserved frame with the load error if the kit fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { visualizationHtml } = await import("../../../shared/visualize/html");
  vi.mocked(visualizationHtml).mockRejectedValueOnce(new Error("Unavailable"));
  const host = document.body.appendChild(document.createElement("div"));
  const root = mount(host);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.querySelector("section")).toBeNull();
  expect(host.textContent).toContain("Unable to load the visualization kit.");
  act(() => root.unmount());
});

it("keeps the inline height when the expanded chart measures a wider layout", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const { root, frame } = await open(host, VisualizationCard, chart, "wide");
  report(frame, 612);
  act(() => host.querySelectorAll("button")[1].click());
  const dialog = document.querySelector<HTMLIFrameElement>('[role="dialog"] iframe')!;
  report(dialog, 410);
  expect(host.querySelector<HTMLElement>("section > div")?.style.height).toBe("612px");
  act(() => { window.dispatchEvent(new MessageEvent("message", {
    source: dialog.contentWindow, data: { type: "zeros-visualization-close" },
  })); });
  expect(host.querySelector("iframe")?.height).toBe("612");
  act(() => root.unmount());
});

it("keeps only 64 measured cards and restores only bounded heights", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  for (let i = 0; i < 65; i++) {
    const { root, frame } = await open(host, VisualizationCard, chart, String(i));
    report(frame, i === 1 ? 10 : 900);
    report(frame, NaN);
    act(() => root.unmount());
  }
  for (const [id, height] of [["0", 360], ["1", 160], ["64", 660]] as const) {
    const root = mount(host, VisualizationCard, chart, id);
    expectLoading(host, height, "Expand");
    act(() => root.unmount());
  }
});

it.each([{ html: "<p>Hello</p>" }, { path: "pending.html" }])("reserves the whole artifact until its page loads for %o", async doc => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const snapshot = htmlArtifactPrefix + JSON.stringify({ version: 1, title: "Map", ...doc });
  native.read.mockResolvedValue({ kind: "text", content: "<p>Hello</p>" });
  const holdLoad = (event: Event) => event.stopPropagation();
  host.addEventListener("load", holdLoad, true);
  const root = mount(host, HtmlArtifactCard, snapshot, "chat", "/project");
  expectLoading(host, 360, "Open");
  expect(host.textContent).toContain("MapHTML artifact");
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.querySelector("iframe")?.height).toBe("360");
  expect(host.querySelector("button")?.disabled).toBe(true);
  host.removeEventListener("load", holdLoad, true);
  act(() => { host.querySelector("iframe")!.dispatchEvent(new Event("load")); });
  expect(host.querySelector("button")?.disabled).toBe(false);
  act(() => root.unmount());
});

it("shows an artifact in its own card and never sends it the Zeros appearance", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const snapshot = htmlArtifactPrefix + JSON.stringify({ version: 1, title: "Map", html: "<h1>Map</h1>" });
  const { frame } = await open(host, HtmlArtifactCard, snapshot);
  const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  act(() => { frame.dispatchEvent(new Event("load")); });
  expect(post).not.toHaveBeenCalled();
  expect(frame.srcdoc).toBe("<h1>Custom</h1>");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  // Main knows the frame by this name; the page and its saved copy hold nothing of it.
  expect(htmlFrameKind(frame.name)).toBe("card");
  expect(host.textContent).toContain("HTML artifact");
  expect(host.textContent).toContain("Save HTML");
});

it("does not draw an artifact as a kit visualization or the reverse", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const artifact = htmlArtifactPrefix + JSON.stringify({ version: 1, title: "Map", html: "<h1>Map</h1>" });
  const render = async (card: typeof VisualizationCard, rawOutput: string) => {
    const host = document.body.appendChild(document.createElement("div"));
    await act(async () => createRoot(host).render(createElement(card, {
      message: { id: "tool", rawOutput } as AgentToolMessage, ctx: { chatId: "chat" } as RendererContext,
    })));
    return host;
  };
  expect((await render(VisualizationCard, artifact)).querySelector("iframe")).toBeNull();
  expect((await render(HtmlArtifactCard, visualizationPrefix + "{}")).querySelector("iframe")).toBeNull();
});

async function artifact(doc: object, cwd?: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(HtmlArtifactCard, {
    message: { id: "tool", rawOutput: htmlArtifactPrefix + JSON.stringify({ version: 1, title: "Map", ...doc }) } as AgentToolMessage,
    ctx: { chatId: "chat", attachmentCwd: cwd } as RendererContext,
  })));
  return { host, root };
}

it("loads an artifact from the app's own address so its script is not blocked, and releases it", async () => {
  native.active = true;
  native.invoke.mockImplementation(async (command: string) => command === "artifact_open" ? "zeros-artifact://artifact/" + "a".repeat(64) : undefined);
  try {
    const { host, root } = await artifact({ html: "<h1>Map</h1>" });
    await vi.waitFor(() => expect(host.querySelector("iframe")).not.toBeNull());
    const frame = host.querySelector("iframe")!;
    expect(native.invoke).toHaveBeenCalledWith("artifact_open", { html: "<h1>Custom</h1>" });
    expect(frame.getAttribute("src")).toBe("zeros-artifact://artifact/" + "a".repeat(64));
    expect(frame.hasAttribute("srcdoc")).toBe(false);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    act(() => root.unmount());
    expect(native.invoke).toHaveBeenCalledWith("artifact_close", { url: "zeros-artifact://artifact/" + "a".repeat(64) });
  } finally { native.active = false; native.invoke.mockReset(); }
});

it("shows a file artifact from the chat's workspace, Local or Cloud", async () => {
  native.read.mockImplementation(async (_cwd: string, path: string) => ({ kind: "text", path, bytes: 12, content: "<h1>Map</h1>" }));
  for (const cwd of ["/Users/me/project", "cloud://org/workspace"]) {
    const { host } = await artifact({ path: "artifacts/map.html" }, cwd);
    await vi.waitFor(() => expect(host.querySelector("iframe")?.srcdoc).toBe("<h1>Custom</h1>"));
    expect(native.read).toHaveBeenCalledWith(cwd, "artifacts/map.html");
  }
});

it("explains a file artifact that is missing, too large, or has no workspace", async () => {
  native.read.mockImplementation(async (_cwd: string, path: string) => path === "big.html"
    ? { kind: "too-large", path, bytes: 3_000_000 } : { kind: "error", path, bytes: 0, error: "file no longer exists on disk" });
  const missing = await artifact({ path: "gone.html" }, "/Users/me/other");
  await vi.waitFor(() => expect(missing.host.textContent).toContain("Unable to read gone.html"));
  const big = await artifact({ path: "big.html" }, "/Users/me/other");
  await vi.waitFor(() => expect(big.host.textContent).toContain("larger than 2 MB"));
  expect((await artifact({ path: "map.html" })).host.textContent).toContain("Open the workspace to show map.html");
});

it("asks to start a stopped Cloud workspace instead of waking it, and reads the file once it runs", async () => {
  native.read.mockReset();
  native.read.mockImplementation(async (_cwd: string, path: string) => ({ kind: "text", path, bytes: 12, content: "<h1>Map</h1>" }));
  cloud.status = "stopped";
  try {
    const { host, root } = await artifact({ path: ".context/demo/sleep.html" }, "cloud://org/asleep");
    expect(host.textContent).toContain("Start the workspace to show .context/demo/sleep.html");
    expect(native.read).not.toHaveBeenCalled();
    cloud.status = "running";
    await act(async () => root.render(createElement(HtmlArtifactCard, {
      message: { id: "tool", rawOutput: htmlArtifactPrefix + JSON.stringify({ version: 1, title: "Map", path: ".context/demo/sleep.html" }) } as AgentToolMessage,
      ctx: { chatId: "chat", attachmentCwd: "cloud://org/asleep" } as RendererContext,
    })));
    await vi.waitFor(() => expect(host.querySelector("iframe")?.srcdoc).toBe("<h1>Custom</h1>"));
  } finally { cloud.status = null; }
});
