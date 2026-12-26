import { expect, it } from "vitest";
import { nameForSetup, offeredComputerName } from "../computer-name";

it("offers the host name without .local, at most 64 letters, and nothing that can't be a device's name", () => {
  expect(offeredComputerName("studio.local")).toBe("studio");
  expect(offeredComputerName("build-box")).toBe("build-box");
  expect(offeredComputerName("a".repeat(80))).toBe("a".repeat(64));
  expect(offeredComputerName(".local")).toBeUndefined();
  expect(offeredComputerName("tab\there")).toBeUndefined();
});

it("proposes a word where the computer's own name is only an ID", () => {
  for (const id of ["908ecd2a-81c", "3f2a9c1b7d4e", "ip-172-31-5-9", "ip-172-31-5-9.ec2.internal", "localhost", "localhost.localdomain", "tab\there"]) expect(nameForSetup("linux", id)).toBe("linux-server");
  expect(nameForSetup("darwin", "908ecd2a-81c")).toBe("my-mac");
  expect(nameForSetup("win32", "908ecd2a-81c")).toBe("my-pc");
  for (const word of ["studio-linux", "db1", "pi4", "decade", "vps-31337-berlin", "Ada-MacBook-Pro-2", "DESKTOP-4F2A9C1"]) expect(nameForSetup("linux", word)).toBe(word);
});
