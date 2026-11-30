import { expect, it } from "vitest";
// @ts-expect-error -- plain ESM script
import { pair, paints } from "../sync/pair-chat-paints.mjs";

const line = (epoch: string, sequence: number, paintedAtMs: number, receiptToPaintMs: number) =>
  JSON.stringify({ text: `chat_change_painted ${JSON.stringify({ epoch, sequence, receivedAtMs: paintedAtMs - receiptToPaintMs, paintedAtMs, receiptToPaintMs })}` });

it("pairs two Macs' paints of the same numbered change and summarizes skew and receipt-to-paint", () => {
  const a = [line("e", 1, 1_000, 20), line("e", 2, 2_000, 30), line("e", 3, 3_000, 10), "not json", JSON.stringify({ text: "chat_sync_window {}" })].join("\n");
  const b = [line("e", 1, 1_120, 40), line("e", 2, 2_090, 25), line("other", 9, 5_000, 5)].join("\n");
  expect(pair(paints(a), paints(b))).toEqual({ paired: 2, onlyA: 1, onlyB: 1,
    skewMs: { p50: 90, p95: 120, max: 120 }, receiptToPaintMsA: { p50: 20, p95: 30, max: 30 }, receiptToPaintMsB: { p50: 25, p95: 40, max: 40 } });
});
