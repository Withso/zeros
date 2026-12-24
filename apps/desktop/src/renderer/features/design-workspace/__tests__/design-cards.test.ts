import { beforeEach, describe, expect, it } from "vitest";

import { collapseDesignFrameLayers, designFrameDisclosure, resetDesignLayerDisclosureForTests, toggleDesignLayerExpanded } from "../state/design-layer-disclosure";
import { forgetDesignCards, shownDesignCard, toggleDesignLayersCard, toggleDesignStyleCard } from "../state/design-cards";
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
