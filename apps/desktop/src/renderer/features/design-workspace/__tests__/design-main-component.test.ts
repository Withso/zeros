import { describe, expect, it } from "vitest";
import type { DesignFrameInstances } from "@zeros/protocol/design-catalog";
import { designComponentPartNodeId } from "@zeros/protocol/design-runtime";

import { designMainComponentOf, isDesignNestedInstance } from "../state/design-main-component";

const record = (hosts: DesignFrameInstances["hosts"], onCanvas = true): { instances: DesignFrameInstances } => ({
  instances: { key: "0".repeat(16), components: { card: { elements: [], reach: {}, file: "page-1/card.html", frame: onCanvas } }, hosts },
});
const host = { component: "card", attributes: {} };

describe("the main component of a selection", () => {
  it("is found for an instance, and with its layer for a part", () => {
    const frame = record({ hero: host });
    expect(designMainComponentOf(frame, "hero")).toEqual({ component: "card", file: "page-1/card.html", onCanvas: true, layer: null });
    expect(designMainComponentOf(frame, designComponentPartNodeId("hero", "title#2"))).toMatchObject({ component: "card", layer: "title" });
    expect(designMainComponentOf(record({ hero: host }, false), "hero")?.onCanvas).toBe(false);
  });

  it("is none for another layer, a nameless id or an instance whose component is gone", () => {
    const frame = record({ hero: host, gone: { component: "chip", attributes: {}, missing: true } });
    for (const id of ["title", "constructor", "gone", null, undefined]) expect(designMainComponentOf(frame, id), String(id)).toBeNull();
    expect(designMainComponentOf(null, "hero")).toBeNull();
  });

  it("tells a part that is an instance itself, while its main is known", () => {
    const frame = record({ hero: host }), main = record({ badge: { component: "badge", attributes: {} } });
    const frameOf = (file: string) => file === "page-1/card.html" ? main : undefined;
    expect(isDesignNestedInstance(frame, designComponentPartNodeId("hero", "badge"), frameOf)).toBe(true);
    expect(isDesignNestedInstance(frame, designComponentPartNodeId("hero", "title"), frameOf)).toBe(false);
    expect(isDesignNestedInstance(frame, "hero", frameOf)).toBe(false);
    expect(isDesignNestedInstance(frame, designComponentPartNodeId("hero", "badge"), () => undefined)).toBe(false);
  });
});
