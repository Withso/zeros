import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesignFrameRuntimeConnection } from "../../../platform/bridge/design-frame-runtime";
import { forgetDesignLayerVisibility, keepDesignLayerVisibility, restoreDesignLayerVisibility } from "../state/design-kept-visibility";

const told = async (workspaceId = "a", frame = "home.html") => {
  const setNodeVisibility = vi.fn(async (nodeId: string) => { if (nodeId === "gone") throw new Error("Not found"); });
  await restoreDesignLayerVisibility(workspaceId, frame, { setNodeVisibility } as unknown as DesignFrameRuntimeConnection);
  return setNodeVisibility.mock.calls;
};

describe("what the eye of a layer changed", () => {
  afterEach(() => { for (const workspaceId of ["a", "ab"]) forgetDesignLayerVisibility(workspaceId); });

  it("is told to every new document of the frame, without a layer that is gone holding it up", async () => {
    keepDesignLayerVisibility("a", "home.html", "gone", false);
    keepDesignLayerVisibility("a", "home.html", "copy", false);
    keepDesignLayerVisibility("a", "home.html", "banner", true);
    expect(await told()).toEqual([["gone", false], ["copy", false], ["banner", true]]);
    expect(await told()).toHaveLength(3);
    expect(await told("a", "pricing.html")).toEqual([]);
  });

  it("is over once it is taken back", async () => {
    keepDesignLayerVisibility("a", "home.html", "copy", false);
    keepDesignLayerVisibility("a", "home.html", "copy", false);
    keepDesignLayerVisibility("a", "home.html", "copy", true);
    expect(await told()).toEqual([]);
  });

  it("goes with its workspace only", async () => {
    keepDesignLayerVisibility("a", "home.html", "copy", false);
    keepDesignLayerVisibility("ab", "home.html", "copy", false);
    forgetDesignLayerVisibility("a");
    expect(await told()).toEqual([]);
    expect(await told("ab")).toEqual([["copy", false]]);
  });
});
