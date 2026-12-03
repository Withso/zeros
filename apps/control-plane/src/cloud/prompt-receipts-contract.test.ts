import { beforeAll, expect, it } from "vitest";
import { CLOUD_PROMPT_RECEIPTS_FEATURE, CLOUD_PROMPT_RECEIPTS_PROTOCOL, CloudPromptReceiptFrameSchema, CloudPromptReceiptStreamFrameSchema } from "./prompt-contract.js";

type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown } };
let protocol: Record<string, unknown>;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("cloud-v2-prompts.ts", root).href);
});
function parity(left: Schema, right: Schema, value: unknown, valid: boolean) {
  const a = left.safeParse(value), b = right.safeParse(value);
  expect(a.success).toBe(valid); expect(b.success).toBe(valid);
  if (valid) expect(a.data).toEqual(b.data);
}
const status = { type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 3, epoch: "1", userMessageId: "one", sequence: "2", state: "accepted", cancelRequested: true };
it.each([
  { value: status, valid: true },
  { value: { type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 1, epoch: "0" }, valid: true },
  { value: { ...status, revision: 0 }, valid: false },
  { value: { ...status, revision: 1.5 }, valid: false },
  { value: { ...status, payload: { text: "x" } }, valid: false },
  { value: { ...status, state: "unknown" }, valid: false },
  { value: { ...status, cancelRequested: undefined }, valid: false },
  { value: { ...status, chatId: "cloud:x" }, valid: false },
])("mirrors receipt frame acceptance exactly: $value", ({ value, valid }) => {
  parity(CloudPromptReceiptFrameSchema, protocol.CloudPromptReceiptFrameSchema as Schema, value, valid);
});
it.each([
  ...["live", "resync", "paused"].map(state => ({ value: { type: "CLOUD_PROMPT_RECEIPTS", state }, valid: true })),
  { value: { type: "CLOUD_PROMPT_RECEIPTS", state: "other" }, valid: false },
  { value: { type: "CLOUD_PROMPT_RECEIPTS", state: "live", extra: 1 }, valid: false },
])("mirrors receipt stream frame acceptance exactly: $value", ({ value, valid }) => {
  parity(CloudPromptReceiptStreamFrameSchema, protocol.CloudPromptReceiptStreamFrameSchema as Schema, value, valid);
});
it("names the same feature and subprotocol", () => {
  expect([protocol.CLOUD_PROMPT_RECEIPTS_FEATURE, protocol.CLOUD_PROMPT_RECEIPTS_PROTOCOL]).toEqual([CLOUD_PROMPT_RECEIPTS_FEATURE, CLOUD_PROMPT_RECEIPTS_PROTOCOL]);
});
