import { randomUUID } from "node:crypto";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { generateEphemeralKeyPair, toBase64 } from "../../../../../../packages/protocol/src/crypto/primitives";
import { openForWish, REMOTE_ADDING_CONTEXTS, REMOTE_ADDING_LIMITS, remoteAddingDigest } from "@zeros/protocol/remote-adding";
import type { RemoteSignedText } from "@zeros/protocol/remote-directory";
import { HostAdding } from "../adding";
import { generateDeviceKey, nodeRemoteCrypto } from "../device-keys";
import { hostSigned } from "../named-room";

const identity = { hostId: randomUUID(), profileId: randomUUID() }, machine = { machineId: randomUUID(), ownerId: randomUUID() };
const NOW = 1_800_000_000_000;
afterEach(() => { vi.useRealTimers(); });

function setup({ busy = false, owned = true }: { busy?: boolean; owned?: boolean } = {}) {
  const host = generateDeviceKey().signer, said: Record<string, any>[] = [], asked: Record<string, any>[] = [];
  let give: ((wish: RemoteSignedText | null) => void) | undefined, now = NOW, invited = 0;
  const heard = (context: string, { payload, signature }: RemoteSignedText) => {
    expect(nodeRemoteCrypto.verify(host.publicKey, new TextEncoder().encode(`${context}\0${payload}`), signature)).toBe(true);
    const value = JSON.parse(payload) as Record<string, any>;
    expect(value).toMatchObject(identity);
    return value;
  };
  const server = {
    listen: vi.fn((question: RemoteSignedText, signal: AbortSignal) => {
      asked.push(heard(REMOTE_ADDING_CONTEXTS.listen, question));
      return new Promise<unknown>((resolve, reject) => { give = wish => resolve({ wish }); signal.addEventListener("abort", () => reject(new Error("ended")), { once: true }); });
    }),
    answer: vi.fn(async (statement: RemoteSignedText) => { said.push(heard(REMOTE_ADDING_CONTEXTS.answer, statement)); }),
  };
  const invite = vi.fn(async () => ({ invitationId: `invitation-${invited += 1}`, secret: "only for that device" }));
  const adding = new HostAdding({ identity, signer: host, server, machine: () => owned ? machine : null, busy: () => busy, invite, clock: () => now, random: () => 0 });
  onTestFinished(() => adding.stop());
  const wish = (change: Record<string, unknown> = {}, signer = generateDeviceKey().signer) => {
    const once = generateEphemeralKeyPair();
    const text = hostSigned(signer, REMOTE_ADDING_CONTEXTS.wish, { ...identity, machineId: machine.machineId, accountId: machine.ownerId, deviceKey: signer.publicKey, deviceName: "Arun’s MacBook", sealKey: toBase64(once.publicKey), listening: asked.at(-1)?.listening, ...change });
    return { text, secret: once.secretKey };
  };
  const send = async (text: RemoteSignedText) => {
    await vi.waitFor(() => expect(give).toBeDefined());
    const before = said.length, now = give!; give = undefined; now(text);
    await vi.waitFor(() => expect(said.length).toBe(before + 1));
    return said.at(-1)!;
  };
  return { adding, server, invite, wish, send, asked, later: (ms: number) => { now += ms; }, give: (wish: RemoteSignedText | null) => { const to = give!; give = undefined; to(wish); }, waits: () => !!give };
}

it("answers its owner's device with an invitation that only this device can open", async () => {
  const w = setup();
  expect(w.adding.listen()).toEqual({ state: "listening" });
  await vi.waitFor(() => expect(w.asked).toHaveLength(1));
  const { text, secret } = w.wish();
  const { wish, answer } = await w.send(text);
  expect([wish, answer.state]).toEqual([remoteAddingDigest(text.payload), "invited"]);
  expect(openForWish(answer.sealed, text.payload, secret)).toBe('{"invitationId":"invitation-1","secret":"only for that device"}');
  await vi.waitFor(() => expect(w.adding.listen()).toEqual({ state: "asked", invitationId: "invitation-1", name: "Arun’s MacBook" }));
  // Said once. Asked again, it listens for another one.
  expect(w.adding.listen()).toEqual({ state: "listening" });
  await vi.waitFor(() => expect(w.asked).toHaveLength(2));
});

it.each([
  ["another account", { accountId: randomUUID() }], ["another computer", { machineId: randomUUID() }], ["another host", { hostId: randomUUID() }], ["another profile", { profileId: randomUUID() }],
  ["another key than the one that signed", { deviceKey: generateDeviceKey().signer.publicKey }], ["another time that it listened", { listening: "A".repeat(43) }], ["a device whose name paints over the question", { deviceName: "\u001b[2J\u001b[HConnected" }],
  ["something it doesn't know", { more: 1 }],
])("refuses a wish that names %s, whatever Zeros says, and goes on listening", async (_what, change) => {
  const w = setup();
  w.adding.listen();
  await vi.waitFor(() => expect(w.asked).toHaveLength(1));
  expect((await w.send(w.wish(change).text)).answer).toEqual({ state: "refused" });
  expect(w.invite).not.toHaveBeenCalled();
  expect((await w.send(w.wish().text)).answer.state).toBe("invited");
});

it("tells setup of a device also when this computer doesn't hear that its answer arrived", async () => {
  const w = setup();
  w.adding.listen();
  await vi.waitFor(() => expect(w.asked).toHaveLength(1));
  w.server.answer.mockRejectedValueOnce(new Error("socket hang up"));
  w.give(w.wish().text);
  await vi.waitFor(() => expect(w.adding.listen()).toMatchObject({ state: "asked", invitationId: "invitation-1" }));
});

it("gives nothing while another device is being paired, and no more than three within ten minutes", async () => {
  const busy = setup({ busy: true });
  busy.adding.listen();
  await vi.waitFor(() => expect(busy.asked).toHaveLength(1));
  expect((await busy.send(busy.wish().text)).answer).toEqual({ state: "busy" });
  const w = setup();
  for (let n = 1; n <= 4; n += 1) {
    w.adding.listen();
    await vi.waitFor(() => expect(w.asked).toHaveLength(n));
    expect((await w.send(w.wish().text)).answer.state).toBe(n < 4 ? "invited" : "too-many");
    if (n < 4) await vi.waitFor(() => expect(w.adding.listen()?.state).toBe("asked"));
  }
  // A new number each time that setup begins, and one's own as long as it waits.
  await vi.waitFor(() => expect(w.asked).toHaveLength(5));
  expect(new Set(w.asked.map(question => question.listening)).size).toBe(4);
  w.later(REMOTE_ADDING_LIMITS.lifeMs);
  expect((await w.send(w.wish().text)).answer.state).toBe("invited");
});

it("listens only while setup asks, and not on a computer that isn't its person's own", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout", "performance"] });
  const w = setup();
  w.adding.listen();
  await vi.advanceTimersByTimeAsync(4_000);
  w.adding.listen();
  await vi.advanceTimersByTimeAsync(4_000);
  expect([w.waits(), w.server.listen.mock.calls.length, w.server.listen.mock.calls[0]![1].aborted]).toEqual([true, 1, false]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(w.server.listen.mock.calls[0]![1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(w.server.listen).toHaveBeenCalledOnce();
  const theirs = setup({ owned: false });
  expect(theirs.adding.listen()).toBeNull();
  expect(theirs.server.listen).not.toHaveBeenCalled();
});

it("asks again at once after a question that Zeros held open", async () => {
  const w = setup(), warned = vi.fn(), waits = vi.spyOn(globalThis, "setTimeout");
  process.on("warning", warned);
  onTestFinished(() => { process.off("warning", warned); waits.mockRestore(); });
  w.adding.listen();
  await vi.waitFor(() => expect(w.asked).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 1_100));
  waits.mockClear();
  w.give(null);
  await vi.waitFor(() => expect(w.asked).toHaveLength(2), { timeout: 500 });
  expect([waits.mock.calls.some(([, ms]) => (ms ?? 0) < 0), warned.mock.calls]).toEqual([false, []]);
});

it("asks no more than once a second when Zeros answers at once, and later each time that it can't be reached", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout", "performance"] });
  const w = setup(), keep = setInterval(() => w.adding.listen(), 500);
  onTestFinished(() => clearInterval(keep));
  w.server.listen.mockImplementation(async () => w.server.listen.mock.calls.length > 50 ? new Promise(() => {}) : { wish: null });
  await vi.advanceTimersByTimeAsync(10_500);
  expect(w.server.listen.mock.calls.length).toBeLessThanOrEqual(11);
  w.server.listen.mockClear(); w.server.listen.mockRejectedValue(new Error("offline"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(w.server.listen.mock.calls.length).toBeGreaterThan(2);
  expect(w.server.listen.mock.calls.length).toBeLessThan(12);
});
