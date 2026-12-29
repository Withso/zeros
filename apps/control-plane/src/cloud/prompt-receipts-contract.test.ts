import { beforeAll, expect, it } from "vitest";
import { CLOUD_PROMPT_STOPPER_FEATURE, CLOUD_MODEL_OVERLOAD_FEATURE, BOT_FAILURE_REASON_HEADER, MODEL_OVERLOADED_HEADER, CLOUD_PROMPT_BEGUN_FEATURE, CLOUD_PROMPT_RECEIPTS_FEATURE, CLOUD_PROMPT_RECEIPTS_PROTOCOL, CloudPromptReceiptFrameSchema, CloudPromptReceiptStreamFrameSchema, CloudV2PromptStatusSchema } from "./prompt-contract.js";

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
// The control plane sends `begun` only to a Mac that names this feature; the Mac's strict status decoder must accept it.
it("names the same begun feature", () => {
  expect(protocol.CLOUD_PROMPT_BEGUN_FEATURE).toBe(CLOUD_PROMPT_BEGUN_FEATURE);
});
it("agrees on the overload opt-in and worker outcome headers", () => {
  expect(protocol.CLOUD_MODEL_OVERLOAD_FEATURE).toBe(CLOUD_MODEL_OVERLOAD_FEATURE);
  expect(protocol.BOT_FAILURE_REASON_HEADER).toBe(BOT_FAILURE_REASON_HEADER);
  expect(protocol.MODEL_OVERLOADED_HEADER).toBe(MODEL_OVERLOADED_HEADER);
});
const promptStatus = { receipt: { workspaceId: "00000000-0000-4000-8000-000000000001", chatId: "chat", userMessageId: "prompt", sequence: "1", epoch: "0",
  acceptedAt: new Date(0).toISOString(), workspaceState: "running" }, state: "failed", payload: null, cancelRequested: false };
it.each([
  { value: promptStatus, valid: true },
  { value: { ...promptStatus, modelOverloaded: true }, valid: true },
  { value: { ...promptStatus, modelOverloaded: false }, valid: false },
  { value: { ...promptStatus, modelOverloaded: "true" }, valid: false },
  { value: { ...promptStatus, begun: true }, valid: true },
  { value: { ...promptStatus, begun: false }, valid: false },
  { value: { ...promptStatus, begun: "yes" }, valid: false },
])("mirrors prompt status acceptance exactly: $value", ({ value, valid }) => {
  parity(CloudV2PromptStatusSchema, protocol.CloudV2PromptStatusSchema as Schema, value, valid);
});

it("accepts only a user id or null for the optional Stop attribution in both contracts", () => {
  expect(protocol.CLOUD_PROMPT_STOPPER_FEATURE).toBe(CLOUD_PROMPT_STOPPER_FEATURE);
  for (const stoppedByUserId of [promptStatus.receipt.workspaceId, null, "unknown"]) {
    parity(CloudV2PromptStatusSchema, protocol.CloudV2PromptStatusSchema as Schema,
      { ...promptStatus, state: "cancelled", stoppedByUserId }, stoppedByUserId !== "unknown");
  }
});
