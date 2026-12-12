// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { visualizationPrefix } from "@zeros/protocol/visualize";
import type { AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "../renderers/types";
import { VisualizationCard } from "../renderers/visualization-card";

vi.mock("../../../shared/theme/use-theme-variant", () => ({ useThemeVariant: () => "light", useAppThemeRevision: () => 0 }));
vi.mock("../../../shared/visualize/html", () => ({ visualizationHtml: async () => "<p></p>", liveColors: () => ({}) }));

async function open(host: HTMLElement) {
  const snapshot = visualizationPrefix + JSON.stringify({ version: 1, title: "Report", columns: ["Count"], rows: [[2]], blocks: [{ kind: "table" }] });
  const root = createRoot(host);
  await act(async () => root.render(createElement(VisualizationCard, {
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
