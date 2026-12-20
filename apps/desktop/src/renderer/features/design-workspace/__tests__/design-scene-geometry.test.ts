import { expect, it } from "vitest";
import { DesignScene } from "../design-scene";
import { arrangeSceneFrames, sceneTransform } from "../design-scene-geometry";

const frames = [0, 31, 80].map((x, z) => ({ x, y: z * 3, width: 10, height: 10, z, title: "Card", file: "frame" + z }));
const modifiers = { altKey: false, shiftKey: false, ctrlKey: false, metaKey: false };

it("aligns and distributes in world coordinates without changing source geometry", () => {
  const original = structuredClone(frames);
  expect(arrangeSceneFrames(frames, "horizontal").map(item => item.x)).toEqual([0, 40, 80]);
  expect(arrangeSceneFrames(frames, "bottom").map(item => item.y)).toEqual([6, 6, 6]);
  expect(frames).toEqual(original);
});

it("uses the shared snap threshold in screen pixels and excludes selected peers", () => {
  const move = sceneTransform(new DesignScene(frames), frames.slice(0, 2));
  const snapped = move(38, 0, 2, modifiers);
  expect(snapped.guides.x).toBe(80);
  expect(snapped.changes.map(c => c.x)).toEqual([39, 70]);
  expect(move(38, 0, 10, modifiers).guides.x).toBeUndefined();
  expect(move(38, 0, 2, { ...modifiers, metaKey: true }).guides.x).toBeUndefined();
});
