// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { MentionPicker } from "../mention-picker";
import { buildPathMentions } from "../mentions";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Element.prototype.scrollIntoView ??= () => {};

let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; });

async function render(paths: string[], query: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = () => { act(() => root.unmount()); host.remove(); };
  const items = buildPathMentions(paths.map(path => ({ path, kind: "file" as const })), query);
  await act(async () => root.render(createElement(TooltipProvider, null,
    createElement(MentionPicker, { items, query, highlightIndex: 0, onHover: () => {}, onPick: () => {} }))));
  return [...host.querySelectorAll("[data-match]")].map(node => node.textContent);
}

describe("@ results show which letters matched", () => {
  it("bolds a run in the file name", async () => {
    expect(await render(["src/my-button.tsx"], "butt")).toEqual(["butt"]);
  });

  it("bolds fuzzy letters across the folder hint and the name", async () => {
    // The name renders before its folder hint.
    expect(await render(["src/button.tsx"], "sbt")).toEqual(["b", "t", "s"]);
  });

  it("keeps the original letter case", async () => {
    expect(await render(["src/Button.tsx"], "BUT")).toEqual(["But"]);
  });

  it("bolds nothing for a bare @", async () => {
    expect(await render(["src/a.ts"], "")).toEqual([]);
  });
});
