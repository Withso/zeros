import { beforeEach, describe, expect, it } from "vitest";

import { collapseDesignFrameLayers, designFrameDisclosure, resetDesignLayerDisclosureForTests, toggleDesignLayerExpanded } from "../state/design-layer-disclosure";
import { closeDesignLayersCard, setDesignLayersCardOutOfView, shownDesignLayersCard, toggleDesignLayersCard } from "../state/design-layers-card";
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

  it("opens again when its frame took it out of view", () => {
    toggleDesignLayersCard("ws");
    const away = shown()!;
    setDesignLayersCardOutOfView(away, true);
    toggleDesignLayersCard("ws");
    expect(shown()).toEqual({ frame: "home.html" });
    expect(shown()).not.toBe(away);
    toggleDesignLayersCard("ws");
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
