import { expect, it } from "vitest";
import { editMultilineValue, secretOffset } from "../environment-secret-value";

it("maps textarea selections across CRLF and leaves the encoded line boundaries intact", () => {
  const original = "first\r\nsecond\nthird\r\nfourth";
  expect(secretOffset(original, 5)).toBe(5);
  expect(secretOffset(original, 6)).toBe(7);
  expect(original.slice(secretOffset(original, 6), secretOffset(original, 19))).toBe("second\nthird\r\n");
});

it.each([
  ["insert LF before CRLF", "a\r\nb", "a\n\nb", 2, "a\n\r\nb"],
  ["insert LF after CRLF", "a\r\nb", "a\n\nb", 3, "a\r\n\nb"],
  ["delete the adjacent LF", "a\r\n\nb", "a\nb", 2, "a\r\nb"],
  ["delete the adjacent CRLF", "a\r\n\nb", "a\nb", 1, "a\nb"],
  ["replace a selection spanning CRLF", "a\r\nbc\r\nd\r\ne", "a\nbXd\ne", 4, "a\r\nbXd\r\ne"],
])("%s", (_name, previous, next, caret, expected) => {
  expect(editMultilineValue(previous, next, caret)).toBe(expected);
});
