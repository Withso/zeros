import { beforeEach, describe, expect, it } from "vitest";

import { collapseDesignFrameLayers, designFrameDisclosure, resetDesignLayerDisclosureForTests, toggleDesignLayerExpanded } from "../state/design-layer-disclosure";
import { bringDesignPanelsBack, designCardSpot, designOnlyCanvas, forgetDesignCards, setDesignCardSpot, setDesignOnlyCanvas, shownDesignCard, toggleDesignFullPanel, toggleDesignLayersCard, toggleDesignStyleCard } from "../state/design-cards";
import { designWorkspaceView, useDesignWorkspaceUiStore } from "../state/design-workspace-ui";

const select = (frame: string, nodeId: string | null = null) =>
  useDesignWorkspaceUiStore.getState().setSelection("ws", frame, nodeId, undefined, { frameSelected: nodeId === null });
const selectNothing = () => useDesignWorkspaceUiStore.getState().setSelectedTargets("ws", [], { activeFrame: "home.html" });
const shown = () => shownDesignCard("ws", "layers");

describe("the Layers card", () => {
  beforeEach(() => {
    forgetDesignCards("ws");
    resetDesignLayerDisclosureForTests();
    select("home.html");
  });

  it("opens on the selected frame with its layers unfolded, and closes again", () => {
    toggleDesignLayersCard("ws");
    expect(shown()).toEqual({ frame: "home.html" });
    expect(designFrameDisclosure("ws", "home.html").treeExpanded).toBe(true);
    toggleDesignLayersCard("ws");
    expect(shown()).toBeNull();
  });

  it("lists a page's frames as one row each, and a page's only frame unfolded", () => {
    toggleDesignLayersCard("ws");
    toggleDesignLayerExpanded("ws", "home.html", "home-hero");
    selectNothing();
    toggleDesignLayersCard("ws", ["home.html", "pricing.html"]);
    expect(shown()).toEqual({ frame: null });
    expect(designFrameDisclosure("ws", "home.html")).toEqual({ treeExpanded: false, expandedNodeIds: ["home-hero"] });
    toggleDesignLayersCard("ws");
    toggleDesignLayersCard("ws", ["home.html"]);
    expect(designFrameDisclosure("ws", "home.html")).toEqual({ treeExpanded: true, expandedNodeIds: ["home-hero"] });
  });

  it("keeps the place a person gave it until it is closed", () => {
    const spot = { side: "left", x: 40, y: 60 } as const;
    toggleDesignLayersCard("ws");
    expect(designCardSpot(shown())).toBeNull();
    setDesignCardSpot(shown()!, spot);
    select("pricing.html");
    expect(designCardSpot(shown())).toBeNull();
    select("home.html", "home-hero");
    expect(designCardSpot(shown())).toEqual(spot);
    setDesignOnlyCanvas("ws", true);
    bringDesignPanelsBack("ws");
    expect(designCardSpot(shown())).toEqual(spot);
    toggleDesignLayersCard("ws");
    toggleDesignLayersCard("ws");
    expect(shown()).not.toBeNull();
    expect(designCardSpot(shown())).toBeNull();
  });

  it("stays with its frame: hidden on another one, back on its own", () => {
    toggleDesignLayersCard("ws");
    const card = shown();
    select("home.html", "home-hero");
    expect(shown()).toBe(card);
    select("pricing.html");
    expect(shown()).toBeNull();
    selectNothing();
    expect(shown()).toBeNull();
    select("home.html");
    expect(shown()).toBe(card);
  });

  it("stays when the selected layer is deleted, and goes when a person clears the selection", () => {
    const { setSelection, setSelectedTargets } = useDesignWorkspaceUiStore.getState();
    select("home.html", "home-hero");
    toggleDesignLayersCard("ws");
    const card = shown();
    setSelection("ws", "home.html", null, undefined, { removed: true });
    expect(shown()).toBe(card);
    toggleDesignLayersCard("ws");
    expect(shown()).toBeNull();
    toggleDesignLayersCard("ws");
    expect(shown()).toEqual({ frame: "home.html" });

    // A layer an agent took away empties the selection without a person's choice.
    select("home.html", "home-copy");
    setSelectedTargets("ws", [], { explicit: false });
    expect(shown()).toEqual({ frame: "home.html" });

    select("home.html", "home-copy");
    selectNothing();
    expect(shown()).toBeNull();
    // Nothing was selected, so nothing was taken away.
    setSelection("ws", "home.html", null, undefined, { removed: true });
    expect(shown()).toBeNull();
    select("home.html");
    setSelection("ws", "home.html", null, undefined, { removed: true });
    select("pricing.html");
    expect(shown()).toBeNull();
  });

  it("opens for the frame at hand when it was left open on another", () => {
    toggleDesignLayersCard("ws");
    select("pricing.html", "pricing-title");
    toggleDesignLayersCard("ws");
    expect(shown()).toEqual({ frame: "pricing.html" });
    select("home.html");
    expect(shown()).toBeNull();
  });

  it("lists the page with nothing selected and stays for every selection", () => {
    selectNothing();
    toggleDesignLayersCard("ws");
    expect(shown()).toEqual({ frame: null });
    select("pricing.html");
    expect(shown()).toEqual({ frame: null });
  });

  it("folds what is inside one frame and leaves the rest", () => {
    toggleDesignLayersCard("ws");
    toggleDesignLayerExpanded("ws", "home.html", "home-hero");
    toggleDesignLayerExpanded("ws", "pricing.html", "pricing-plans");
    collapseDesignFrameLayers("ws", "home.html");
    expect(designFrameDisclosure("ws", "home.html")).toEqual({ treeExpanded: true, expandedNodeIds: [] });
    expect(designFrameDisclosure("ws", "pricing.html").expandedNodeIds).toEqual(["pricing-plans"]);
  });
});

describe("the style card", () => {
  const style = () => shownDesignCard("ws", "style");
  const panel = () => designWorkspaceView("ws").propertiesOpen;
  const setPanel = (propertiesOpen: boolean) => useDesignWorkspaceUiStore.getState().setPanels("ws", { propertiesOpen });
  beforeEach(() => {
    forgetDesignCards("ws");
    setPanel(false);
    select("home.html", "home-hero");
  });

  it("belongs to one frame, like Layers, and both stand together", () => {
    toggleDesignLayersCard("ws");
    toggleDesignStyleCard("ws");
    const card = style();
    expect(card).toEqual({ frame: "home.html" });
    expect(shown()).toEqual({ frame: "home.html" });
    select("home.html", "home-title");
    expect(style()).toBe(card);
    select("pricing.html");
    expect(style()).toBeNull();
    select("home.html");
    expect(style()).toBe(card);
    toggleDesignStyleCard("ws");
    expect(style()).toBeNull();
    expect(shown()).toEqual({ frame: "home.html" });
  });

  it("goes when the selected layer is deleted, and is back with the next one", () => {
    toggleDesignStyleCard("ws");
    const card = style();
    useDesignWorkspaceUiStore.getState().setSelection("ws", "home.html", null, undefined, { removed: true });
    expect(style()).toBeNull();
    select("home.html", "home-hero");
    expect(style()).toBe(card);
  });

  it("gives its place to the full panel and has it back after", () => {
    toggleDesignStyleCard("ws");
    setPanel(true);
    expect(style()).toBeNull();
    setPanel(false);
    expect(style()).toEqual({ frame: "home.html" });
    setPanel(true);
    toggleDesignStyleCard("ws");
    expect(panel()).toBe(false);
    expect(style()).toEqual({ frame: "home.html" });
  });

  it("opens the full panel when nothing is selected", () => {
    selectNothing();
    toggleDesignStyleCard("ws");
    expect(style()).toBeNull();
    expect(panel()).toBe(true);
    toggleDesignStyleCard("ws");
    expect(panel()).toBe(false);
  });
});

describe("only the canvas", () => {
  const panel = () => designWorkspaceView("ws").propertiesOpen;
  beforeEach(() => {
    forgetDesignCards("ws");
    useDesignWorkspaceUiStore.getState().setPanels("ws", { propertiesOpen: false });
    select("home.html");
  });

  it("puts the cards away without closing them", () => {
    toggleDesignLayersCard("ws");
    toggleDesignStyleCard("ws");
    setDesignOnlyCanvas("ws", true);
    expect([shown(), shownDesignCard("ws", "style")]).toEqual([null, null]);
    expect(designOnlyCanvas("other")).toBe(false);
    expect(bringDesignPanelsBack("ws")).toBe(true);
    expect([shown(), shownDesignCard("ws", "style")]).toEqual([{ frame: "home.html" }, { frame: "home.html" }]);
    expect(bringDesignPanelsBack("ws")).toBe(false);
  });

  it("comes back with the key of a card, which then stays open", () => {
    toggleDesignLayersCard("ws");
    setDesignOnlyCanvas("ws", true);
    toggleDesignLayersCard("ws");
    expect([designOnlyCanvas("ws"), shown()]).toEqual([false, { frame: "home.html" }]);
    setDesignOnlyCanvas("ws", true);
    toggleDesignStyleCard("ws");
    expect(shownDesignCard("ws", "style")).not.toBeNull();
    setDesignOnlyCanvas("ws", true);
    toggleDesignFullPanel("ws");
    expect(panel()).toBe(true);
    setDesignOnlyCanvas("ws", true);
    toggleDesignFullPanel("ws");
    expect(panel()).toBe(true);
    toggleDesignFullPanel("ws");
    expect(panel()).toBe(false);
  });
});
