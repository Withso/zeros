import { beforeEach, describe, expect, it, vi } from "vitest";

const setVisibility = vi.hoisted(() => vi.fn(async (_input: { nodeId: string; frame: string; visible: boolean }) => ({})));
vi.mock("../state/design-selection", async (original) => ({ ...(await original<object>()), setDesignNodeVisibility: setVisibility }));

import { designSelectionHiding } from "../state/design-hide";
import { useDesignRuntimeStore } from "../state/design-runtime-store";
import { useDesignWorkspaceUiStore } from "../state/design-workspace-ui";

const select = (targets: { frame: string; nodeId?: string }[]) => useDesignWorkspaceUiStore.getState().setSelectedTargets("ws", targets);
const layers = (hidden: Record<string, "self" | "ancestor" | undefined>) => {
  const detailsByNode = Object.fromEntries(Object.entries(hidden).map(([oid, hiddenBy]) => [oid, { oid, sourceVersion: "v", hiddenBy }]));
  useDesignRuntimeStore.setState({ byWorkspace: { ws: { folder: "/w", frames: { "a.html": { detailsByNode, snapshot: { frame: { oid: "root" }, tree: [] } } } } } } as never);
};

describe("Hide for what is selected", () => {
  beforeEach(() => setVisibility.mockClear());

  it("hides every selected layer, and shows them once all are hidden", async () => {
    select([{ frame: "a.html", nodeId: "one" }, { frame: "a.html", nodeId: "two" }]);
    layers({ one: "self", two: undefined });
    expect(designSelectionHiding("ws")?.hidden).toBe(false);
    await designSelectionHiding("ws")!.toggle();
    expect(setVisibility.mock.calls.map(([{ nodeId, visible }]) => [nodeId, visible])).toEqual([["one", false], ["two", false]]);
    layers({ one: "self", two: "self" });
    setVisibility.mockClear();
    await designSelectionHiding("ws")!.toggle();
    expect(setVisibility.mock.calls.map(([{ nodeId, visible }]) => [nodeId, visible])).toEqual([["one", true], ["two", true]]);
  });

  it("goes back with a second press while the first is still on its way", async () => {
    select([{ frame: "a.html", nodeId: "one" }]);
    layers({ one: undefined });
    let answer = () => {};
    setVisibility.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({}); }));
    const first = designSelectionHiding("ws")!.toggle();
    expect(designSelectionHiding("ws")?.hidden).toBe(true);
    const second = designSelectionHiding("ws")!.toggle();
    await vi.waitFor(() => expect(setVisibility).toHaveBeenCalledTimes(1));
    answer();
    await Promise.all([first, second]);
    expect(setVisibility.mock.calls.map(([{ visible }]) => visible)).toEqual([false, true]);
    expect(designSelectionHiding("ws")?.hidden).toBe(false);
  });

  it("a layer in a hidden one still has its own eye", () => {
    select([{ frame: "a.html", nodeId: "one" }]);
    layers({ one: "ancestor" });
    expect(designSelectionHiding("ws")?.hidden).toBe(false);
  });

  it("goes by the tree while a new document has no details of the layer yet", async () => {
    const tree = [{ oid: "box", visible: false, children: [{ oid: "in-box", visible: false, children: [] }] }, { oid: "text", visible: true, children: [] }];
    useDesignRuntimeStore.setState({ byWorkspace: { ws: { folder: "/w", frames: { "a.html": { sourceVersion: "new", detailsByNode: {}, snapshot: { frame: { oid: "root" }, tree } } } } } } as never);
    for (const [nodeId, hidden] of [["box", true], ["in-box", false], ["text", false]] as const) {
      select([{ frame: "a.html", nodeId }]);
      expect(designSelectionHiding("ws")?.hidden).toBe(hidden);
    }
    await designSelectionHiding("ws")!.toggle();
    expect(setVisibility).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "text", sourceVersion: "new", visible: false }));
  });

  it("has nothing to hide in a frame, alone or with layers, or before a layer is known", () => {
    layers({ one: undefined, root: undefined });
    for (const targets of [[], [{ frame: "a.html" }], [{ frame: "a.html", nodeId: "root" }], [{ frame: "a.html", nodeId: "one" }, { frame: "b.html" }], [{ frame: "a.html", nodeId: "later" }]]) {
      select(targets);
      expect(designSelectionHiding("ws")).toBeNull();
    }
  });
});
