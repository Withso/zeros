// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { htmlArtifactPrefix, visualizationPrefix } from "@zeros/protocol/visualize";
import type { AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "../renderers/types";
import { HtmlArtifactCard, VisualizationCard } from "../renderers/visualization-card";

vi.mock("../../../shared/theme/use-theme-variant", () => ({ useThemeVariant: () => "light", useAppThemeRevision: () => 0 }));
vi.mock("../../../shared/visualize/html", () => ({
  htmlArtifactHtml: () => "<h1>Custom</h1>",
  visualizationHtml: async () => "<p></p>",
  liveColors: () => ({}),
}));

async function open(host: HTMLElement, card: typeof VisualizationCard = VisualizationCard, snapshot = visualizationPrefix + JSON.stringify({
  version: 1, title: "Report", columns: ["Count"], rows: [[2]], blocks: [{ kind: "table" }],
})) {
  const root = createRoot(host);
  await act(async () => root.render(createElement(card, {
    message: { id: "tool", rawOutput: snapshot } as AgentToolMessage, ctx: { chatId: "chat" } as RendererContext,
  })));
  await vi.waitFor(() => expect(host.querySelector("iframe")).not.toBeNull());
  return { root, frame: host.querySelector("iframe")! };
}

it("restores a card's view when its chat is reopened", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const first = await open(host);
  const state = { filter: "API" };
  await act(async () => window.dispatchEvent(new MessageEvent("message", {
    source: first.frame.contentWindow, data: { type: "zeros-visualization", state },
  })));
  act(() => first.root.unmount());

  const { frame } = await open(host);
  const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  act(() => { frame.dispatchEvent(new Event("load")); });
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ restore: state }), "*");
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
