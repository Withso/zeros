import { expect, it } from "vitest";
import { offeredComputerName } from "../computer-name";

it("offers the host name without .local, at most 64 letters, and nothing that can't be a device's name", () => {
  expect(offeredComputerName("studio.local")).toBe("studio");
  expect(offeredComputerName("build-box")).toBe("build-box");
  expect(offeredComputerName("a".repeat(80))).toBe("a".repeat(64));
  expect(offeredComputerName(".local")).toBeUndefined();
  expect(offeredComputerName("tab\there")).toBeUndefined();
});
