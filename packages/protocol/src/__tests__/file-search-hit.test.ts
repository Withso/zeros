import { expect, it } from "vitest";
import { fileSearchHit } from "../file-search-hit";

it("turns places in bytes into places in the text", () => {
  const bytes = new TextEncoder().encode("é!\n");
  expect(fileSearchHit({ line: 3, bytes, matches: [{ start: 2, end: 3 }] })).toEqual({ line: 3, column: 2, text: "é!", ranges: [[1, 2]] });
  expect(fileSearchHit({ line: 3, bytes, matches: [{ start: 2, end: 2 }] })).toBeNull();
});
