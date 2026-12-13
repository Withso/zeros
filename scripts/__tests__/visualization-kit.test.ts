// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { visualizationHtml } from "../../apps/desktop/src/renderer/shared/visualize/html";

it("forwards Escape from a focused visualization control to the enclosing dialog", async () => {
  const html = await visualizationHtml({
    version: 1, title: "Report", columns: ["Count"], rows: [[2]], blocks: [{ kind: "table" }],
  }, true);
  const page = new DOMParser().parseFromString(html, "text/html");
  document.documentElement.setAttribute("data-embedded", "");
  document.body.replaceChildren(...Array.from(page.body.children));
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const post = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  await import("../../apps/desktop/src/renderer/shared/visualize/kit.js");
  const data = document.querySelectorAll("nav button")[1];
  data.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(post).not.toHaveBeenCalled();
  data.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(post).toHaveBeenCalledWith({ type: "zeros-visualization-close" }, "*");
});

it("describes stacked bars by their values", async () => {
  await import("../../apps/desktop/src/renderer/shared/visualize/charts.js");
  const options = (globalThis as unknown as { chartOptions: (...input: unknown[]) => { aria: { label: { description: string } } } }).chartOptions(
    { chart: "stacked", x: "Week", y: ["Count"], group: "Team" }, [["W1", "API", 8], ["W1", "Web", 12]], ["Week", "Team", "Count"], ["#000"], {}, String);
  expect(options.aria.label.description).toBe("Stacked bar chart of 2 series. API: W1 8. Web: W1 12.");
});

it("keeps canvas edge-label styling off Mermaid sequence notes", async () => {
  const html = await visualizationHtml({ version: 1, title: "Flow", columns: [], rows: [], blocks: [{ kind: "text", text: "Summary" }] });
  expect(html).not.toMatch(/(^|[},\s])\.note[^{]*\{[^}]*position: absolute/m);
  expect(html).toContain(".stage .note {");
});
