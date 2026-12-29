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

it("checks a first send still in flight at reload with the original key", async () => {
  const first = await reload();
  send.mockReturnValueOnce(new Promise(() => {}));
  void first.sendToBot("org", "bot", key, "First request");
  const next = await reload();
  expect(next.pendingSend(key)).toMatchObject({ state: "blocked", text: "First request", blocker: { kind: "unconfirmed" } });
  expect(send).toHaveBeenCalledTimes(1);
  send.mockResolvedValueOnce({ receipt: { id: "saved" } });
  await next.sendToBot("org", "bot", key, "", { retry: "same-key" });
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
});

it("skips broken cards without losing a long refused message", async () => {
  const first = await reload();
  const text = "x".repeat(32_769);
  send.mockRejectedValueOnce(new TypeError("offline"));
  await first.sendToBot("org", "bot", key, text);
  const saved = "zeros.bots.pending.v1";
  sessionStorage.setItem(saved, JSON.stringify([{}, ...JSON.parse(sessionStorage.getItem(saved)!)]));
  expect((await reload()).pendingSend(key)?.text).toBe(text);
});

const haiku = { agent: "claude" as const, model: "claude-haiku-5-5", effort: "high", fast: false };
it("asks again with the same key and model through a reload, whatever is chosen by then", async () => {
  const first = await reload();
  send.mockRejectedValueOnce(new TypeError("offline"));
  await first.sendToBot("org", "bot", key, "Check once", { choice: haiku });
  const next = await reload();
  expect(next.pendingSend(key)?.choice).toEqual(haiku);
  send.mockResolvedValueOnce({ receipt: { id: "accepted" } });
  await next.sendToBot("org", "bot", key, "", { retry: "same-key", choice: { ...haiku, model: "claude-opus-5-5" } });
  expect(send.mock.calls[0]).toEqual(["org", "bot", "Check once", expect.any(String), haiku]);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
});

it("asks again without a model for a message an earlier version kept", async () => {
  const kept = "11111111-1111-4111-8111-111111111111";
  sessionStorage.setItem("zeros.bots.pending.v1", JSON.stringify([{ bot: key, key: kept, text: "Older", at: 1, kind: "unconfirmed" }]));
  const next = await reload();
  send.mockResolvedValueOnce({ receipt: { id: "accepted" } });
  await next.sendToBot("org", "bot", key, "", { retry: "same-key", choice: haiku });
  expect(send.mock.calls).toEqual([["org", "bot", "Older", kept]]);
});
