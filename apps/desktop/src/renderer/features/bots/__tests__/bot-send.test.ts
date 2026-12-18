import { beforeEach, describe, expect, it, vi } from "vitest";

const sendBotMessage = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/cloud-bots", () => ({ sendBotMessage }));

import { ControlPlaneError } from "../../team/control-plane";
import {
  discardPendingSend,
  forgetPendingSends,
  pendingSend,
  sendToBot,
  settlePendingSend,
  takePendingSend,
} from "../bot-send";

const KEY = JSON.stringify(["user", "org", "bot"]);

beforeEach(() => {
  sendBotMessage.mockReset();
  forgetPendingSends("");
});

describe("sendToBot", () => {
  it("shows an accepted message until history carries its receipt", async () => {
    sendBotMessage.mockResolvedValue({ receipt: { id: "r1", ordinal: 1, sentAt: "2026-12-18T10:00:00.000Z" } });
    await expect(sendToBot("org", "bot", KEY, "Why did checkout time out?")).resolves.toEqual({ kind: "accepted", receiptId: "r1" });
    expect(pendingSend(KEY)).toMatchObject({ state: "accepted", text: "Why did checkout time out?" });
    settlePendingSend(KEY, new Set(["other"]), null);
    expect(pendingSend(KEY)).not.toBeNull();
    settlePendingSend(KEY, new Set(["r1"]), null);
    expect(pendingSend(KEY)).toBeNull();
  });

  it("hands a queued message to history at once, with no local bubble", async () => {
    sendBotMessage.mockResolvedValue({ queued: { id: "q1", text: "Also refunds", revision: 1, editing: false } });
    await expect(sendToBot("org", "bot", KEY, "Also refunds")).resolves.toMatchObject({ kind: "queued" });
    expect(pendingSend(KEY)).toBeNull();
  });

  it("checks an unknown receipt with the same key and text, never a fresh send", async () => {
    sendBotMessage.mockRejectedValueOnce(new TypeError("fetch failed"));
    await sendToBot("org", "bot", KEY, "Check retries");
    const held = pendingSend(KEY)!;
    expect(held).toMatchObject({ state: "blocked", blocker: { kind: "unconfirmed" } });
    // The kept text cannot become an editable draft while it may already be accepted.
    expect(takePendingSend(KEY)).toBeNull();

    sendBotMessage.mockResolvedValueOnce({ receipt: { id: "r2", ordinal: 2, sentAt: "2026-12-18T10:00:00.000Z" } });
    await sendToBot("org", "bot", KEY, "ignored draft", { retry: "same-key" });
    const [, , retryText, retryKey] = sendBotMessage.mock.calls[1]!;
    expect(retryText).toBe("Check retries");
    expect(retryKey).toBe(held.key);
  });

  it("retries a refused message with a new key and lets the owner edit or delete it", async () => {
    sendBotMessage.mockRejectedValue(new ControlPlaneError(409, "bot_delivery_unavailable", "Unavailable"));
    await sendToBot("org", "bot", KEY, "Fix it");
    const first = pendingSend(KEY)!;
    await sendToBot("org", "bot", KEY, "", { retry: "new-key" });
    expect(sendBotMessage.mock.calls[1]![2]).toBe("Fix it");
    expect(sendBotMessage.mock.calls[1]![3]).not.toBe(first.key);

    expect(takePendingSend(KEY)).toBe("Fix it");
    expect(pendingSend(KEY)).toBeNull();

    await sendToBot("org", "bot", KEY, "Again");
    discardPendingSend(KEY);
    expect(pendingSend(KEY)).toBeNull();
  });

  it("forgets only the cleared owner's pending sends", async () => {
    sendBotMessage.mockRejectedValue(new ControlPlaneError(409, "project_changed", ""));
    const other = JSON.stringify(["user2", "org", "bot"]);
    await sendToBot("org", "bot", KEY, "a");
    await sendToBot("org", "bot", other, "b");
    forgetPendingSends(JSON.stringify(["user", "org"]).slice(0, -1));
    expect(pendingSend(KEY)).toBeNull();
    expect(pendingSend(other)).not.toBeNull();
  });
});
