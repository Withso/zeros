import { beforeEach, describe, expect, it } from "vitest";

import { collapseDesignFrameLayers, designFrameDisclosure, resetDesignLayerDisclosureForTests, toggleDesignLayerExpanded } from "../state/design-layer-disclosure";
import { closeDesignLayersCard, shownDesignLayersCard, toggleDesignLayersCard } from "../state/design-layers-card";
import { useDesignWorkspaceUiStore } from "../state/design-workspace-ui";

const select = (frame: string, nodeId: string | null = null) =>
  useDesignWorkspaceUiStore.getState().setSelection("ws", frame, nodeId, undefined, { frameSelected: nodeId === null });
const selectNothing = () => useDesignWorkspaceUiStore.getState().setSelectedTargets("ws", [], { activeFrame: "home.html" });
const shown = () => shownDesignLayersCard("ws");

describe("the Layers card", () => {
  beforeEach(() => {
    closeDesignLayersCard("ws");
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
