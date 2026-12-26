import { expect, it } from "vitest";
import type { DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import { designNamedLayers } from "../design-palette";
import type { DesignFrameView } from "../state/design-frame-view";
import { provideDesignPalette, readDesignPalette } from "../state/design-palette-source";

const frame = (file: string, extra: object = {}) => ({
  file, frameId: file, title: file, kind: "frame", x: 0, y: 0, width: 320, height: 240, z: 0,
  nodeCount: 3, layerCount: 2, modifiedAt: 1, sourceVersion: "a".repeat(24), ...extra,
}) as unknown as DesignFrameView;
const node = (oid: string, tag: string, text: string | null, children: DesignRuntimeTreeNode[] = [], name = text ?? tag): DesignRuntimeTreeNode =>
  ({ oid, tag, name, text, visible: true, children }) as DesignRuntimeTreeNode;
const snapshot = (tree: DesignRuntimeTreeNode[]) => ({ tree, frame: { oid: "root" } });

it("lists layers that have a name of their own, in the order of Layers", () => {
  const tree = [node("root", "main", null, [
    node("box", "div", null, [node("title", "h1", "Plans"), node("picture", "img", null)]),
    node("price", "p", "$24", [], "Price"),
  ])];
  const found = designNamedLayers([frame("home.html")], () => snapshot(tree), () => undefined);
  expect(found.map(({ id, name, icon }) => [id, name, icon])).toEqual([["title", "Plans", "text"], ["price", "Price", "text"]]);
  expect(found.map(({ words }) => words)).toEqual([null, "$24"]);
});

it("leaves out frames that aren't loaded and loose texts, and stops at its limit", () => {
  const tree = [node("root", "main", null, [node("a", "p", "One"), node("b", "p", "Two"), node("c", "p", "Three")])];
  const frames = [frame("cold.html"), frame("note.html", { kind: "text" }), frame("home.html")];
  const read = (limit?: number) => designNamedLayers(frames, (file) => file === "cold.html" ? null : snapshot(tree), () => undefined, limit);
  expect(read().map(({ frame: { file }, id }) => `${file}#${id}`)).toEqual(["home.html#a", "home.html#b", "home.html#c"]);
  expect(read(2)).toHaveLength(2);
});

it("asks the canvas in view, and nothing once it is gone", () => {
  const entries = (id: string) => ({ entries: [{ id, group: "Frames", label: id, icon: "frame" as const, first: false, run: () => {} }], partial: true, focused: true });
  expect(readDesignPalette()).toEqual({ entries: [], partial: false, focused: false });
  const leaveOne = provideDesignPalette(() => entries("one"));
  const leaveTwo = provideDesignPalette(() => entries("two"));
  leaveOne();
  expect(readDesignPalette().entries[0]?.id).toBe("two");
  leaveTwo();
  expect(readDesignPalette().entries).toEqual([]);
});
