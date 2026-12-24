import { expect, it, vi } from "vitest";

vi.mock("@/renderer/platform/runtime", async original => ({ ...await original<object>(), isNativeRuntime: () => true }));

import { canPickWorkingDirectories } from "../working-directories-panel";

it("offers working folders only where this Mac's engine can set them", () => {
  expect(canPickWorkingDirectories("/repo/app")).toBe(true);
  expect(canPickWorkingDirectories("remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222")).toBe(false);
  expect(canPickWorkingDirectories(null)).toBe(false);
});
