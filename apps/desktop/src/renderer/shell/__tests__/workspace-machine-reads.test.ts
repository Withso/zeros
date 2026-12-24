import { expect, it } from "vitest";
import { readsWorkspaceMachine } from "../workspace-machine-reads";

const A = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const B = "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333";

it("reads every Local workspace, and a cloud workspace only while it is selected", () => {
  expect(readsWorkspaceMachine("/personal/project", null)).toBe(true);
  expect(readsWorkspaceMachine("/organization/project", A)).toBe(true);
  expect(readsWorkspaceMachine(A, A)).toBe(true);
  expect(readsWorkspaceMachine(A, `${A}/repository`)).toBe(true);
  expect(readsWorkspaceMachine(A, B)).toBe(false);
  expect(readsWorkspaceMachine(A, null)).toBe(false);
  expect(readsWorkspaceMachine(A, "/personal/project")).toBe(false);
});

it("never reads another computer for a row", () => {
  const there = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  expect(readsWorkspaceMachine(there, null)).toBe(false);
  expect(readsWorkspaceMachine(there, there)).toBe(false);
});
