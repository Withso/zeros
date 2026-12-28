import { expect, it, vi } from "vitest";
import { showCliSignIn } from "../cli-sign-in-notice";

it("skips this Mac, then opens Sessions and devices only for the original sign-in", async () => {
  const binding = { accountId: "one", sessionId: "first" };
  const notice = { title: "Zeros", body: "Studio", origin: "salt:here" };
  const session = vi.fn().mockResolvedValue(binding);
  const show = vi.fn(), open = vi.fn();
  const hooks = { show, open, session, machine: async () => "here" };
  await showCliSignIn(binding, notice, hooks);
  expect(show).not.toHaveBeenCalled();
  await showCliSignIn(binding, { ...notice, origin: "salt:away" }, hooks);
  expect(show).toHaveBeenCalledOnce();
  await show.mock.calls[0][2]();
  expect(open).toHaveBeenCalledOnce();
  session.mockResolvedValue({ ...binding, sessionId: "next" });
  await show.mock.calls[0][2]();
  await showCliSignIn(binding, { ...notice, origin: "salt:away" }, hooks);
  expect(open).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledOnce();
});
