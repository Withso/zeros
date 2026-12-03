import { beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_STREAM_FEATURE, ACCOUNT_STREAM_LIMITS, ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, AccountStreamClientFrameSchema,
  type AccountStreamServerFrame } from "./account-stream-contract.js";

type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown } };
type Protocol = { AccountStreamClientFrameSchema: Schema; parseAccountStreamServerFrame(text: string): { ok: boolean; frame?: unknown };
  ACCOUNT_STREAM_FEATURE: string; ACCOUNT_STREAM_PATH: string; ACCOUNT_STREAM_PROTOCOL: string;
  ACCOUNT_STREAM_IDS_PER_REQUEST: number; ACCOUNT_STREAM_WORKSPACES_PER_CONNECTION: number };
let protocol: Protocol;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("cloud-v2-account-stream.ts", root).href);
});

const W = "11111111-1111-4111-8111-111111111111";
const ids = (count: number) => Array.from({ length: count }, (_, index) => `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`);

describe("the desktop's account-stream parser and the server's own schema", () => {
  it("name the same feature, path, protocol and request bounds", () => {
    expect([protocol.ACCOUNT_STREAM_FEATURE, protocol.ACCOUNT_STREAM_PATH, protocol.ACCOUNT_STREAM_PROTOCOL])
      .toEqual([ACCOUNT_STREAM_FEATURE, ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL]);
    expect(protocol.ACCOUNT_STREAM_IDS_PER_REQUEST).toBe(ACCOUNT_STREAM_LIMITS.idsPerRequest);
    expect(protocol.ACCOUNT_STREAM_WORKSPACES_PER_CONNECTION).toBe(ACCOUNT_STREAM_LIMITS.workspacesPerConnection);
  });

  it.each([
    { frame: { type: "subscribe", id: "s1", workspaces: [W] }, valid: true },
    { frame: { type: "unsubscribe", id: "x".repeat(64), workspaces: ids(256) }, valid: true },
    { frame: { type: "subscribe", id: "s", workspaces: [W.toUpperCase()] }, valid: true },
    { frame: { type: "subscribe", id: "s", workspaces: ["00000000-0000-0000-0000-000000000000"] }, valid: true },
    { frame: { type: "subscribe", id: "s", workspaces: [] }, valid: false },
    { frame: { type: "subscribe", id: "s", workspaces: ids(257) }, valid: false },
    { frame: { type: "subscribe", id: "", workspaces: [W] }, valid: false },
    { frame: { type: "subscribe", id: "x".repeat(65), workspaces: [W] }, valid: false },
    { frame: { type: "subscribe", id: 1, workspaces: [W] }, valid: false },
    { frame: { type: "subscribe", id: "s", workspaces: ["not-a-uuid"] }, valid: false },
    { frame: { type: "subscribe", id: "s", workspaces: ["11111111-1111-9111-8111-111111111111"] }, valid: false },
    { frame: { type: "subscribe", id: "s", workspaces: ["11111111-1111-4111-c111-111111111111"] }, valid: false },
    { frame: { type: "subscribe", id: "s", workspaces: [W], chats: true }, valid: false },
    { frame: { type: "resubscribe", id: "s", workspaces: [W] }, valid: false },
    { frame: { type: "subscribe", id: "s", workspaces: W }, valid: false },
    { frame: null, valid: false },
  ])("accept and refuse a client frame alike: $frame", ({ frame, valid }) => {
    const server = AccountStreamClientFrameSchema.safeParse(frame), desktop = protocol.AccountStreamClientFrameSchema.safeParse(frame);
    expect(server.success).toBe(valid);
    expect(desktop.success).toBe(valid);
    if (valid) expect(desktop.data).toEqual(server.data);
  });

  it("parse every server frame the control plane sends, and ignore a frame type added later", () => {
    const frames: AccountStreamServerFrame[] = [
      { type: "ready", state: "live", limits: ACCOUNT_STREAM_LIMITS },
      { type: "subscribed", id: "s", workspaces: [{ workspaceId: W, history: true, receipts: true, chats: [{ chatId: "a", revision: 3, queueRevision: 0 },
        { chatId: "b", revision: 0, queueRevision: null }] }, { workspaceId: ids(1)[0]!, history: true, receipts: false, chats: null }], refused: [ids(2)[1]!], more: false },
      { type: "unsubscribed", id: "s" },
      { type: "state", state: "resync" },
      { type: "messages", workspaceId: W, chatId: "a", revision: 4 },
      { type: "receipt", workspaceId: W, frame: { type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision: 2, epoch: "1" } },
      { type: "receipt", workspaceId: W, frame: { type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision: 3, epoch: "1",
        userMessageId: "m", sequence: "1", state: "accepted", cancelRequested: false } },
      { type: "removed", workspaceId: W },
    ];
    for (const frame of frames) expect(protocol.parseAccountStreamServerFrame(JSON.stringify(frame)), frame.type).toEqual({ ok: true, frame });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "content", workspaceId: W }))).toEqual({ ok: false, reason: "ignored" });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "messages", workspaceId: W, chatId: "a", revision: -1 })))
      .toEqual({ ok: false, reason: "invalid" });
    expect(protocol.parseAccountStreamServerFrame("{")).toEqual({ ok: false, reason: "invalid" });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "subscribed", id: "s", workspaces: [{ workspaceId: W, chats: [] }],
      refused: [], more: false })), "a subscribed workspace without its grants").toEqual({ ok: false, reason: "invalid" });
  });

  it("accept a field added later at any level of a known server frame, dropping it, so released clients keep working", () => {
    const later = { delta: { added: 1 } };
    const sent = [
      { ...later, type: "ready", state: "live", limits: ACCOUNT_STREAM_LIMITS },
      { ...later, type: "subscribed", id: "s", workspaces: [{ ...later, workspaceId: W, history: true, receipts: true,
        chats: [{ ...later, chatId: "a", revision: 3, queueRevision: 0 }] }], refused: [], more: false },
      { ...later, type: "unsubscribed", id: "s" },
      { ...later, type: "state", state: "live" },
      { ...later, type: "messages", workspaceId: W, chatId: "a", revision: 4 },
      { ...later, type: "receipt", workspaceId: W, frame: { ...later, type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision: 2, epoch: "1" } },
      { ...later, type: "receipt", workspaceId: W, frame: { ...later, type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision: 3, epoch: "1",
        userMessageId: "m", sequence: "1", state: "accepted", cancelRequested: false } },
      { ...later, type: "removed", workspaceId: W },
    ];
    const strip = (value: unknown): unknown => Array.isArray(value) ? value.map(strip) : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "delta").map(([key, inner]) => [key, key === "limits" ? inner : strip(inner)])) : value;
    for (const frame of sent) expect(protocol.parseAccountStreamServerFrame(JSON.stringify(frame)), frame.type).toEqual({ ok: true, frame: strip(frame) });
  });

  it("never read a full receipt whose fields are wrong as a revision-only receipt", () => {
    for (const frame of [
      { type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision: 3, epoch: "1", userMessageId: "m", sequence: "1", state: "unknown", cancelRequested: false },
      { type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision: 3, epoch: "1", userMessageId: "m" },
      { type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision: 3, epoch: "1", state: "accepted" },
    ]) expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "receipt", workspaceId: W, frame })), JSON.stringify(frame))
      .toEqual({ ok: false, reason: "invalid" });
  });
});
