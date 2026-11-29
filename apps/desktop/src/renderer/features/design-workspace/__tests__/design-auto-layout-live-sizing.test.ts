// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { DesignAutoLayoutControls } from "../design-auto-layout-controls";
import { publishDesignLivePreviewStyles, resetDesignLivePreviewForTests } from "../state/design-live-preview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  resetDesignLivePreviewForTests();
});

const details = {
  sourceVersion: "a".repeat(24), oid: "button", tag: "button", visible: true, breadcrumb: [],
  rect: { x: 0, y: 0, width: 143, height: 40 },
  styles: { display: "inline-flex", width: "143px", height: "40px", position: "static" },
  layout: { parentId: "frame", parentDisplay: "flex", parentFlexDirection: "column", widthValue: "max-content", heightValue: "auto", x: 0, y: 0 },
} as unknown as DesignRuntimeNodeDetails;

it("reads a pending sizing preview's mode from its previewed size", () => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(React.createElement(TooltipProvider, null, React.createElement(DesignAutoLayoutControls, {
    details,
    livePreviewOwner: { workspaceId: "w", frame: "home.html", nodeId: "button" },
    renderField: () => null,
    onAction: () => {},
    onCommit: () => {},
  } as never))));
  const sizing = () => host.querySelector('[aria-label^="Width sizing: "]')?.getAttribute("aria-label");
  expect(sizing()).toBe("Width sizing: Hug");
  act(() => { publishDesignLivePreviewStyles("w", "home.html", "button", { width: "210px" }); });
  expect(sizing()).toBe("Width sizing: Fixed");
});

it("renders only W, H and their sizing menus when asked for Size alone", async () => {
  const { DesignStyleEditor } = await import("../design-style-editor");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const fields: string[] = [];
  act(() => root!.render(React.createElement(TooltipProvider, null, React.createElement(DesignStyleEditor, {
    details,
    only: "size",
    renderField: (label: string) => { fields.push(label); return React.createElement("input", { "aria-label": label }); },
    onLayoutAction: async () => {},
    onPreviewStyles: () => {},
    onCancelStylePreview: () => {},
    onCommitStyles: async () => {},
  } as never))));
  expect(host.querySelector("[data-design-size-section]")?.textContent).toContain("Size");
  expect([...host.querySelectorAll("[data-design-size-axis]")].map((axis) => axis.getAttribute("data-design-size-axis"))).toEqual(["x", "y"]);
  expect(host.querySelector('[aria-label^="Width sizing: "]')).not.toBeNull();
  expect(fields).toEqual(["W", "H"]);
  for (const other of ["[data-design-layout-section]", "[data-design-style-editor]"]) expect(host.querySelector(other)).toBeNull();
  expect(host.textContent).not.toMatch(/Fill|Typography|Position|Appearance|Flow/);
});

it("sizes a frame root written at 100% in px, since the canvas sets its size", () => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const frameRoot = {
    ...details, oid: "main", tag: "main",
    rect: { x: 0, y: 0, width: 270, height: 244 },
    styles: { display: "block", width: "270px", height: "244px", position: "relative" },
    layout: { parentId: null, parentDisplay: "", widthValue: "100%", heightValue: "100vh", x: 0, y: 0 },
  } as unknown as DesignRuntimeNodeDetails;
  const fields: Array<[string, string]> = [];
  act(() => root!.render(React.createElement(TooltipProvider, null, React.createElement(DesignAutoLayoutControls, {
    details: frameRoot,
    frameSelected: true,
    renderField: (label: string, _property: string, value: string) => { fields.push([label, value]); return null; },
    onAction: () => {},
    onCommit: () => {},
  } as never))));
  const width = host.querySelector('[aria-label^="Width sizing: "]');
  expect(width?.getAttribute("aria-label")).toBe("Width sizing: Fixed");
  expect(width?.textContent).toBe("px");
  expect(fields).toContainEqual(["W", "270px"]);
});

it("keeps a main component root written at 100% relative, since that size is its own", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const mainRoot = {
    ...details, oid: "main", tag: "main",
    rect: { x: 0, y: 0, width: 270, height: 244 },
    styles: { display: "block", width: "270px", height: "244px", position: "relative" },
    layout: { parentId: null, parentDisplay: "", widthValue: "100%", heightValue: "244px", x: 0, y: 0 },
  } as unknown as DesignRuntimeNodeDetails;
  const fields: Array<[string, string]> = [];
  act(() => root!.render(React.createElement(TooltipProvider, null, React.createElement(DesignAutoLayoutControls, {
    details: mainRoot,
    frameSelected: true,
    componentMainSelected: true,
    renderField: (label: string, _property: string, value: string) => { fields.push([label, value]); return null; },
    onAction: () => {},
    onCommit: () => {},
  } as never))));
  const width = host.querySelector('[aria-label^="Width sizing: "]');
  expect(width?.getAttribute("aria-label")).toBe("Width sizing: Relative");
  expect(fields).toContainEqual(["W", "100%"]);
  const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperties(down, { pointerId: { value: 1 }, isPrimary: { value: true } });
  await act(async () => { width!.dispatchEvent(down); });
  const relative = [...document.querySelectorAll('[role="menuitemradio"]')]
    .find(item => item.textContent === "Relative");
  expect(relative?.getAttribute("aria-checked")).toBe("true");
  expect(relative?.hasAttribute("data-disabled")).toBe(true);
});
