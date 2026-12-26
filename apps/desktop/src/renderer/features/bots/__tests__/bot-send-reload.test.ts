// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/cloud-bots", () => ({ sendBotMessage: send }));
const key = JSON.stringify(["user", "org", "bot"]);
const reload = async () => {
  vi.resetModules();
  return import("../bot-send");
};

beforeEach(() => {
  sessionStorage.clear();
  send.mockReset();
});

it("restores a refused message only for its Bot and clears it when edited", async () => {
  const first = await reload();
  const { ControlPlaneError } = await import("../../team/control-plane");
  send.mockRejectedValue(new ControlPlaneError(409, "bot_delivery_unavailable", "Unavailable"));
  await first.sendToBot("org", "bot", key, "Check the tests");
  const next = await reload();
  expect(next.pendingSend(key)).toEqual(first.pendingSend(key));
  expect(next.pendingSend(JSON.stringify(["another", "org", "bot"]))).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  expect(next.takePendingSend(key)).toBe("Check the tests");
  expect((await reload()).pendingSend(key)).toBeNull();
});

it("keeps the same request key through a reload with an unknown receipt", async () => {
  const first = await reload();
  send.mockRejectedValueOnce(new TypeError("offline"));
  await first.sendToBot("org", "bot", key, "Check once");
  const next = await reload();
  expect(next.pendingSend(key)?.blocker?.kind).toBe("unconfirmed");
  send.mockResolvedValueOnce({ receipt: { id: "accepted" } });
  await next.sendToBot("org", "bot", key, "", { retry: "same-key" });
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect((await reload()).pendingSend(key)).toBeNull();
});

it("never restores a late error after the owner lost access", async () => {
  const first = await reload();
  send.mockRejectedValueOnce(new TypeError("unavailable"));
  const sending = first.sendToBot("org", "bot", key, "Old request");
  first.forgetPendingSends(JSON.stringify(["user", "org"]).slice(0, -1));
  await sending;
  expect((await reload()).pendingSend(key)).toBeNull();
});
