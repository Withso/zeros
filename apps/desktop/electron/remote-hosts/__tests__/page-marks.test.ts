import { expect, it } from "vitest";
import { readPageMarks } from "../page-marks";

const box = { x: 47.5, y: -3, width: 306, height: 38 };

it("passes on what a picker marks", () => {
  const pin = { box, look: { zIndex: "6", border: "2px solid rgb(51, 92, 255)", background: "rgba(51, 92, 255, 0.14)", font: '600 11px / 20px system-ui, -apple-system, "Segoe UI", sans-serif', padding: "0px 5px", boxShadow: "rgb(255, 255, 255) 0px 0px 0px 2px, rgba(0, 0, 0, 0.25) 0px 2px 6px", borderRadius: "999px" }, text: "1" };
  expect(readPageMarks([pin])).toEqual([pin]);
});

it("takes nothing from a page that could be fetched, looked up or placed elsewhere", () => {
  const looks: unknown[] = [
    { background: "url(http://localhost:5173/secret)" }, { background: "image-set('a' 1x)" }, { background: "var(--accent)" }, { color: "red;position:fixed" }, { background: "URL (x)" }, { font: "\\75rl(x)" },
    { boxShadow: "0 0 0 9999px rgb(var(--x))" }, { border: "a".repeat(301) }, { border: 3 }, { position: "fixed" }, { toString: "x" }, { backgroundImage: "red" }, null, "red", ["red"],
  ];
  expect(readPageMarks(looks.map(look => ({ box, look, text: 7 })))).toEqual(looks.map(() => ({ box, look: {}, text: "" })));
  expect(readPageMarks([{ box, look: { color: "red" }, text: "a".repeat(5_000) }])[0]!.text).toHaveLength(400);
});

it("leaves out what has no place, and all that is too much", () => {
  expect(readPageMarks([null, 1, {}, { box: null }, { box: { ...box, x: "1" } }, { box: { ...box, x: NaN } }, { box: { ...box, x: 1e9 } }, { box: { ...box, width: -1 } }, { box: { x: 1, y: 1 } }])).toEqual([]);
  expect([readPageMarks(undefined), readPageMarks({ length: 1, 0: { box } }), readPageMarks(Array(5_000).fill({ box })).length]).toEqual([[], [], 400]);
});
