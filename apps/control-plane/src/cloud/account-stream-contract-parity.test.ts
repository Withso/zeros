import { beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_STREAM_DELTA_FEATURE, ACCOUNT_STREAM_DELTA_LIMITS, ACCOUNT_STREAM_FEATURE, ACCOUNT_STREAM_LIVE_FEATURE, ACCOUNT_STREAM_RENEW_FEATURE, ACCOUNT_STREAM_REAUTH_FEATURE, ACCOUNT_STREAM_REAUTH_REFUSED, ACCOUNT_STREAM_TOPIC_ENDS, ACCOUNT_STREAM_TOPIC_NAMES, ACCOUNT_STREAM_TOPICS_FEATURE, ACCOUNT_STREAM_LIMITS, ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, AccountStreamClientFrameSchema,
  type AccountStreamServerFrame } from "./account-stream-contract.js";
import { CLOUD_V2_LIVE_STATES } from "./chat-live.js";

type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown } };
type Protocol = { AccountStreamClientFrameSchema: Schema; parseAccountStreamServerFrame(text: string): { ok: boolean; frame?: unknown };
  ACCOUNT_STREAM_FEATURE: string; ACCOUNT_STREAM_PATH: string; ACCOUNT_STREAM_PROTOCOL: string;
  ACCOUNT_STREAM_IDS_PER_REQUEST: number; ACCOUNT_STREAM_WORKSPACES_PER_CONNECTION: number;
  ACCOUNT_STREAM_DELTA_FEATURE: string; ACCOUNT_STREAM_WATCHES_PER_CONNECTION: number; ACCOUNT_STREAM_LIVE_FEATURE: string; ACCOUNT_STREAM_RENEW_FEATURE: string; ACCOUNT_STREAM_REAUTH_FEATURE: string; ACCOUNT_STREAM_REAUTH_REFUSED_CODE: number; ACCOUNT_STREAM_LIVE_STATES: readonly string[];
  ACCOUNT_STREAM_TOPICS_FEATURE: string; ACCOUNT_STREAM_TOPIC_NAMES: readonly string[]; ACCOUNT_STREAM_TOPIC_ENDS: readonly string[] };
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
    expect(protocol.ACCOUNT_STREAM_DELTA_FEATURE).toBe(ACCOUNT_STREAM_DELTA_FEATURE);
    expect(protocol.ACCOUNT_STREAM_WATCHES_PER_CONNECTION).toBe(ACCOUNT_STREAM_DELTA_LIMITS.watchesPerConnection);
    expect(protocol.ACCOUNT_STREAM_LIVE_FEATURE).toBe(ACCOUNT_STREAM_LIVE_FEATURE);
    expect(protocol.ACCOUNT_STREAM_RENEW_FEATURE).toBe(ACCOUNT_STREAM_RENEW_FEATURE);
    expect([protocol.ACCOUNT_STREAM_REAUTH_FEATURE, protocol.ACCOUNT_STREAM_REAUTH_REFUSED_CODE]).toEqual([ACCOUNT_STREAM_REAUTH_FEATURE, ACCOUNT_STREAM_REAUTH_REFUSED.code]);
    expect(protocol.ACCOUNT_STREAM_LIVE_STATES).toEqual(CLOUD_V2_LIVE_STATES);
    expect([protocol.ACCOUNT_STREAM_TOPICS_FEATURE, protocol.ACCOUNT_STREAM_TOPIC_NAMES, protocol.ACCOUNT_STREAM_TOPIC_ENDS])
      .toEqual([ACCOUNT_STREAM_TOPICS_FEATURE, ACCOUNT_STREAM_TOPIC_NAMES, ACCOUNT_STREAM_TOPIC_ENDS]);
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
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "a", revision: 0 }, valid: true },
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "x".repeat(256), revision: Number.MAX_SAFE_INTEGER }, valid: true },
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "a" }, valid: false },
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "", revision: 0 }, valid: false },
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "x".repeat(257), revision: 0 }, valid: false },
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "a", revision: -1 }, valid: false },
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "a", revision: 1.5 }, valid: false },
    { frame: { type: "watch", id: "w", workspaceId: "nope", chatId: "a", revision: 0 }, valid: false },
    { frame: { type: "watch", id: "w", workspaceId: W, chatId: "a", revision: 0, content: true }, valid: false },
    { frame: { type: "unwatch", id: "u", workspaceId: W, chatId: "a" }, valid: true },
    { frame: { type: "unwatch", id: "u", workspaceId: W, chatId: "a", revision: 0 }, valid: false },
    { frame: { type: "unwatch", id: "u", workspaceId: W }, valid: false },
    { frame: { type: "renew", id: "r", token: "eyJhbGciOi.x-y_z.sig" }, valid: true },
    { frame: { type: "renew", id: "r", token: "t".repeat(16_384) }, valid: true },
    { frame: { type: "renew", id: "r", token: "t".repeat(16_385) }, valid: false },
    { frame: { type: "renew", id: "r", token: "" }, valid: false },
    { frame: { type: "renew", id: "r", token: "two words" }, valid: false },
    { frame: { type: "renew", id: "r", token: "line\nbreak" }, valid: false },
    { frame: { type: "renew", id: "r" }, valid: false },
    { frame: { type: "renew", id: "r", token: "t", sessionId: "s" }, valid: false },
    { frame: { type: "reauthenticate", id: "r", token: "eyJhbGciOi.x-y_z.sig" }, valid: true },
    { frame: { type: "reauthenticate", id: "r", token: "t".repeat(16_385) }, valid: false },
    { frame: { type: "reauthenticate", id: "r", token: "two words" }, valid: false },
    { frame: { type: "reauthenticate", id: "r", token: "t", sessionId: "s" }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "security" }] }, valid: true },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "security", afterOffset: 0 }, { topic: "device", device: { deviceId: W, registrationId: W, instanceId: W },
      options: { syncWanted: true, syncHints: true, heldHeartbeat: true, notifyTurnKey: false } }] }, valid: true },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "device", device: { deviceId: W, registrationId: W, instanceId: W } }] }, valid: true },
    { frame: { type: "topic.subscribe", id: "t", topics: [] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "security" }, { topic: "security" }] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "chat" }] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "security", afterOffset: -1 }] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "security", after: 1 }] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "device", device: { deviceId: W, registrationId: W } }] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "device", device: { deviceId: "d", registrationId: W, instanceId: W } }] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "device", device: { deviceId: W, registrationId: W, instanceId: W }, options: { teamSharing: true } }] }, valid: false },
    { frame: { type: "topic.subscribe", id: "t", topics: [{ topic: "security" }], token: "t" }, valid: false },
    { frame: { type: "topic.unsubscribe", id: "u", topic: "device" }, valid: true },
    { frame: { type: "topic.unsubscribe", id: "u", topic: "chat" }, valid: false },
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
      { type: "ready", state: "live", limits: ACCOUNT_STREAM_LIMITS, features: [ACCOUNT_STREAM_DELTA_FEATURE] },
      { type: "watched", id: "w", workspaceId: W, chatId: "a", state: "on" },
      { type: "watched", id: "w", workspaceId: W, chatId: "a", state: "refused" },
      { type: "unwatched", id: "u" },
      { type: "delta", workspaceId: W, chatId: "a", organizationId: W, delta: { resync: false, fromRevision: 4, revision: 6, messageCount: 9,
        rows: [{ index: 7, msgId: "m7", kind: "text", payload: "{}", createdAt: 1 }], senders: { m7: { userId: W }, m8: null } } },
      { type: "delta", workspaceId: W, chatId: "a", organizationId: W, delta: { resync: false, fromRevision: 6, revision: 7, messageCount: 9, rows: [] } },
      { type: "ready", state: "live", limits: ACCOUNT_STREAM_LIMITS, features: [ACCOUNT_STREAM_DELTA_FEATURE, ACCOUNT_STREAM_LIVE_FEATURE] },
      { type: "subscribed", id: "s", workspaces: [{ workspaceId: W, history: true, receipts: true, chats: [{ chatId: "a", revision: 3, queueRevision: 2,
        live: { revision: 4, state: "waiting", turn: { startedAt: 1, agentId: "claude", model: "m".repeat(256), userId: W } } }] }], refused: [], more: false },
      { type: "live", workspaceId: W, chatId: "a", revision: 5, state: "failed", turn: { startedAt: 1, agentId: "claude", reason: "start_failed" } },
      { type: "live", workspaceId: W, chatId: "a", revision: 6, state: "queued", turn: { agentId: "claude", userId: W } },
      { type: "live", workspaceId: W, chatId: "a", revision: 7, state: "idle" },
      { type: "ready", state: "live", limits: ACCOUNT_STREAM_LIMITS, features: [ACCOUNT_STREAM_RENEW_FEATURE] },
      { type: "expiring", closesAt: 1_765_000_000_000 },
      { type: "renewed", id: "r", closesAt: 1_765_000_300_000 },
      { type: "reauthenticated", id: "r", closesAt: 1_765_000_300_000 },
      { type: "ready", state: "live", limits: ACCOUNT_STREAM_LIMITS, features: [ACCOUNT_STREAM_TOPICS_FEATURE] },
      { type: "topic.subscribed", id: "t", topic: "security", ready: { cursor: 7, features: ["catalog-events-v1"] } },
      { type: "topic.subscribed", id: "t", topic: "device", ready: {}, features: ["device-socket-liveness-v1"] },
      { type: "topic.message", topic: "security", event: "security", data: { kind: "session.revoked" }, offset: 8 },
      { type: "topic.message", topic: "device", event: "heartbeat", data: {} },
      ...ACCOUNT_STREAM_TOPIC_ENDS.map(code => ({ type: "topic.ended" as const, topic: "device" as const, code })),
      { type: "topic.ended", id: "t", topic: "security", code: "unavailable" },
    ];
    for (const frame of frames) expect(protocol.parseAccountStreamServerFrame(JSON.stringify(frame)), frame.type).toEqual({ ok: true, frame });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "content", workspaceId: W }))).toEqual({ ok: false, reason: "ignored" });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "messages", workspaceId: W, chatId: "a", revision: -1 })))
      .toEqual({ ok: false, reason: "invalid" });
    expect(protocol.parseAccountStreamServerFrame("{")).toEqual({ ok: false, reason: "invalid" });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "topic.ended", topic: "device", code: "drained" })), "an end code added later")
      .toEqual({ ok: true, frame: { type: "topic.ended", topic: "device", code: "unavailable" } });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "topic.message", topic: "security", event: "", data: {} })), "no event name")
      .toEqual({ ok: false, reason: "invalid" });
    for (const [name, value] of [["an unknown state", { state: "thinking" }], ["revision 0", { revision: 0 }], ["a sender that is not an id", { turn: { userId: "me" } }]] as const)
      expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "live", workspaceId: W, chatId: "a", revision: 1, state: "idle", ...value })), name)
        .toEqual({ ok: false, reason: "invalid" });
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "subscribed", id: "s", workspaces: [{ workspaceId: W, chats: [] }],
      refused: [], more: false })), "a subscribed workspace without its grants").toEqual({ ok: false, reason: "invalid" });
    const delta = { resync: false, fromRevision: 4, revision: 6, messageCount: 9, rows: [] };
    expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "delta", workspaceId: W, chatId: "a", delta })), "no organization")
      .toEqual({ ok: false, reason: "invalid" });
    for (const [name, value] of [["a resync", { ...delta, resync: true }], ["no advance", { ...delta, revision: 4 }],
      ["no rows", { ...delta, rows: undefined }], ["a row without its index", { ...delta, rows: [{ msgId: "m", kind: "text", payload: "", createdAt: 1 }] }]] as const)
      expect(protocol.parseAccountStreamServerFrame(JSON.stringify({ type: "delta", workspaceId: W, chatId: "a", organizationId: W, delta: value })), name)
        .toEqual({ ok: false, reason: "invalid" });
  });

  it("read every row a stored history row may hold, and keep literal sender ids such as __proto__", () => {
    // JSON text, not an object literal: `__proto__` in a literal sets the prototype instead of naming a key.
    const text = `{"type":"delta","workspaceId":"${W}","chatId":"a","organizationId":"${W}","delta":{"resync":false,"fromRevision":1,` +
      `"revision":2,"messageCount":2,"rows":[{"index":0,"msgId":"__proto__","kind":"text","payload":"{}","createdAt":0},` +
      `{"index":1,"msgId":"e","kind":"","payload":"","createdAt":0}],"senders":{"__proto__":{"userId":"${W}"}}}}`;
    const parsed = protocol.parseAccountStreamServerFrame(text) as { ok: boolean; frame?: { delta: { rows: unknown[]; senders: object } } };
    expect(parsed.ok).toBe(true);
    expect(parsed.frame!.delta.rows).toEqual(JSON.parse(text).delta.rows);
    expect(Object.keys(parsed.frame!.delta.senders)).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(parsed.frame!.delta.senders, "__proto__")?.value).toEqual({ userId: W });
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
