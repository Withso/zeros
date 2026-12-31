// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeAll, expect, it, vi } from "vitest";
import { visualizationHtml } from "../../apps/desktop/src/renderer/shared/visualize/html";

beforeAll(async () => {
  const html = await visualizationHtml({
    version: 1, title: "Report", columns: ["Count"], rows: [[2]], blocks: [{ kind: "mermaid", source: "graph TD; A-->B" }],
  }, true);
  const page = new DOMParser().parseFromString(html, "text/html");
  document.documentElement.setAttribute("data-embedded", "");
  document.body.replaceChildren(...Array.from(page.body.children));
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  await import("../../apps/desktop/src/renderer/shared/visualize/kit.js");
});

it("forwards Escape from a focused visualization control to the enclosing dialog", () => {
  const post = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  const data = document.querySelectorAll("nav button")[1];
  data.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(post).not.toHaveBeenCalled();
  data.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(post).toHaveBeenCalledWith({ type: "zeros-visualization-close" }, "*");
});

it("waits for the diagram before reporting the card height", async () => {
  const drawing = Promise.withResolvers<{ svg: string }>();
  vi.stubGlobal("diagramTheme", {
    configure: () => vi.fn(),
    parse: (svg: string) => new DOMParser().parseFromString(svg, "image/svg+xml").documentElement,
  });
  vi.stubGlobal("mermaid", { initialize: vi.fn(), render: () => drawing.promise });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const post = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {}).mockClear();
  window.dispatchEvent(new MessageEvent("message", {
    source: window.parent, data: { type: "zeros-appearance", variant: "dark" },
  }));
  expect(post).not.toHaveBeenCalled();
  Object.defineProperty(document.querySelector("main")!, "offsetHeight", { value: 633 });
  drawing.resolve({ svg: '<svg xmlns="http://www.w3.org/2000/svg" style="max-width: 100px"/>' });
  await drawing.promise;
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "zeros-visualization", height: 633 }), "*");
});

it("describes stacked bars by their values", async () => {
  await import("../../apps/desktop/src/renderer/shared/visualize/charts.js");
  const options = (globalThis as unknown as { chartOptions: (...input: unknown[]) => { aria: { label: { description: string } } } }).chartOptions(
    { chart: "stacked", x: "Week", y: ["Count"], group: "Team" }, [["W1", "API", 8], ["W1", "Web", 12]], ["Week", "Team", "Count"], ["#000"], {}, String);
  expect(options.aria.label.description).toBe("Stacked bar chart of 2 series. API: W1 8. Web: W1 12.");
});

it("keeps canvas edge-label styling off Mermaid sequence notes", () => {
  const css = readFileSync("apps/desktop/src/renderer/shared/visualize/kit.css", "utf8");
  const rules = css.split("}").filter(rule => /(^|[\s,])\.note\b/.test(rule.split("{")[0]));
  expect(rules.length).toBeGreaterThan(0);
  for (const rule of rules) expect(rule.split("{")[0]).toMatch(/\.stage \.note/);
});
