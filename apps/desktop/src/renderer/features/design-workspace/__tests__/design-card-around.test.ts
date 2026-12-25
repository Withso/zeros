import { designComponentPartNodeId, designComponentSlotNodeId } from "@zeros/protocol/design-runtime";
import { describe, expect, it } from "vitest";

import { designLayoutAround } from "../design-card-around";

type Node = NonNullable<Parameters<typeof designLayoutAround>[0]>;

const node = (layout: Partial<NonNullable<Node["layout"]>> = {}, position = "static", oid = "title") => ({
  oid,
  styles: { position },
  layout: { parentId: "hero", parentDisplay: "flex", ...layout },
}) as unknown as Node;

const frame = (hosts: string[] = []) => ({
  instances: { hosts: Object.fromEntries(hosts.map((id) => [id, {}])) },
}) as unknown as Parameters<typeof designLayoutAround>[1];

describe("the layer around, at the end of the style card", () => {
  it("is the row, column or grid a layer stands in", () => {
    for (const parentDisplay of ["flex", "inline-flex", "grid", "inline-grid"])
      expect(designLayoutAround(node({ parentDisplay }), frame())).toBe("hero");
    expect(designLayoutAround(node({}, "relative"), null)).toBe("hero");
  });

  it("is missing where nothing lays the layer out", () => {
    expect(designLayoutAround(null, frame())).toBeNull();
    expect(designLayoutAround(node({ parentId: undefined }), frame())).toBeNull();
    expect(designLayoutAround(node({ parentDisplay: "block" }), frame())).toBeNull();
    expect(designLayoutAround(node({}, "absolute"), frame())).toBeNull();
    expect(designLayoutAround(node({}, "fixed"), frame())).toBeNull();
  });

  it("is missing inside a copy, whose layout is its component's", () => {
    expect(designLayoutAround(node({}, "static", designComponentPartNodeId("card", "title")), frame(["card"]))).toBeNull();
    expect(designLayoutAround(node({ parentId: designComponentPartNodeId("card", "body") }), frame(["card"]))).toBeNull();
    expect(designLayoutAround(node({ parentId: designComponentSlotNodeId("card", "actions") }), frame(["card"]))).toBeNull();
    expect(designLayoutAround(node({ parentId: "card" }), frame(["card"]))).toBeNull();
    expect(designLayoutAround(node({ parentId: "hero" }, "static", "card"), frame(["card"]))).toBe("hero");
  });
});
