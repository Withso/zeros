import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionContexts, type ContextsDeps } from "../execution-contexts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222", U = "33333333-3333-4333-8333-333333333333";
const lease = (contextId: string, expiresAt: number) => ({ contextId, userId: U, generation: "1", expiresAt, agents: { claude: { apiKey: "k".repeat(20) } }, gitIdentity: null });
afterEach(() => vi.useRealTimers());

function fixture(handler: (path: string, body: Record<string, unknown>) => unknown) {
  let now = 1_000_000;
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const deps: ContextsDeps = {
    post: async (path, body) => { calls.push({ path, body: body as Record<string, unknown> }); const value = handler(path, body as Record<string, unknown>); if (value instanceof Error) throw value; return value; },
    now: () => now,
  };
  return { contexts: new ExecutionContexts(deps), calls, advance: (ms: number) => { now += ms; } };
}

describe("execution contexts (slice B)", () => {
  it("leases a turn, renews every live context in one ordered batch, and ends a refused one with its reason", async () => {
    const f = fixture((path, body) => path === "turn-lease" ? lease(String(body.contextId), 1_030_000)
      : { leases: [{ contextId: A, expiresAt: 1_040_000 }, { contextId: B, refused: "access_revoked" }] });
    const ended: string[] = [];
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A });
    await f.contexts.turnLease({ chatId: "c2", userMessageId: "m2", dispatchId: B, generation: "1", contextId: B });
    f.contexts.onEnd(B, reason => ended.push(`B:${reason}`));
    await f.contexts.renew();
    expect(f.calls.at(-1)).toEqual({ path: "execution-leases/renew", body: { contextIds: [A, B] } });
    expect(f.contexts.live(A)).toBe(true);
    expect(f.contexts.expiresAt(A)).toBe(1_040_000);
    expect(f.contexts.live(B)).toBe(false);
    expect(ended).toEqual(["B:access_revoked"]);
  });

  it("keeps only the original deadline when renewal fails (503), then ends it as expired", async () => {
    const f = fixture(path => path === "turn-lease" ? lease(A, 1_030_000) : Object.assign(new Error("unavailable"), { status: 503 }));
    const ended: string[] = [];
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A });
    f.contexts.onEnd(A, reason => ended.push(reason));
    await f.contexts.renew();
    expect(f.contexts.live(A)).toBe(true);
    f.advance(30_001);
    await f.contexts.renew();
    expect(f.contexts.live(A)).toBe(false);
    expect(ended).toEqual(["expired"]);
  });

  it("ends a context at once on revoke-context, and retires with a stable id and the process count", async () => {
    const f = fixture(path => path === "turn-lease" ? lease(A, 1_030_000) : { retired: true });
    const ended: string[] = [];
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A });
    f.contexts.onEnd(A, reason => ended.push(reason));
    f.contexts.revoke(A, "actor_changed");
    expect([f.contexts.live(A), ended]).toEqual([false, ["actor_changed"]]);
    await f.contexts.retire(A, "revoked", 0);
    await f.contexts.retire(A, "revoked", 0);
    const retired = f.calls.filter(call => call.path === `execution-leases/${A}/retired`);
    expect(retired).toHaveLength(2);
    expect(retired[0]!.body).toEqual({ retirementId: retired[1]!.body.retirementId, reason: "revoked", processes: 0 });
  });

  it("refuses a lease reply for another context or with more than one agent", async () => {
    const f = fixture(() => lease(B, 1_030_000));
    await expect(f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A })).rejects.toThrow(/context/i);
    const g = fixture(() => ({ ...lease(A, 1_030_000), agents: { claude: { apiKey: "k".repeat(20) }, cursor: { apiKey: "c" } } }));
    await expect(g.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A })).rejects.toThrow();
  });
});

it("holds every lease until this boot's clean attestation is accepted, and grants none when cleanup is unproven", async () => {
  const posts: Array<{ path: string; body: any }> = [];
  let failures = 1;
  const lease = { contextId: "66666666-6666-4666-8666-666666666666", userId: "44444444-4444-4444-8444-444444444444", expiresAt: Date.now() + 30_000, gitIdentity: null };
  const contexts = new ExecutionContexts({ post: async (path, body) => {
    posts.push({ path, body });
    if (path === "execution-leases/boot-clean") { if (failures-- > 0) throw Object.assign(new Error("lost"), { status: 503 }); return { retired: 2 }; }
    return lease;
  } });
  let attested!: (count: number) => void;
  contexts.clean(() => new Promise(resolve => { attested = resolve; }));
  const pending = contexts.clientLease({ clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", requestId: "r", operation: "file.write" });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(posts).toEqual([]);
  attested(0);
  await expect(pending).resolves.toMatchObject({ contextId: lease.contextId });
  const cleans = posts.filter(post => post.path === "execution-leases/boot-clean");
  expect(cleans).toHaveLength(2);
  expect(cleans[0]!.body).toEqual({ retirementId: expect.any(String), processes: 0 });
  expect(cleans[1]!.body).toEqual(cleans[0]!.body);
  expect(posts.findIndex(post => post.path === "client-lease")).toBeGreaterThan(posts.findIndex(post => post.path === "execution-leases/boot-clean"));
  contexts.dispose();

  const dirty = new ExecutionContexts({ post: async (path, body) => { posts.push({ path, body }); if (path === "execution-leases/boot-clean") throw Object.assign(new Error("no"), { status: 409 }); return lease; } });
  dirty.clean(async () => 2);
  posts.length = 0;
  await expect(dirty.clientLease({ clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", requestId: "r", operation: "file.write" })).rejects.toThrow();
  await expect(dirty.ready()).rejects.toThrow();
  expect(posts.map(post => post.path)).toEqual(["execution-leases/boot-clean"]);
  expect(posts[0]!.body).toMatchObject({ processes: 2 });
  dirty.dispose();
});

it("keeps an open connection's client context alive by renewal for as long as it is open, and stops when it is released", async () => {
  let now = 1_000_000;
  const batches: string[][] = [];
  const contexts = new ExecutionContexts({ now: () => now, post: async (path, body: any) => {
    if (path !== "execution-leases/renew") throw new Error(path);
    batches.push(body.contextIds);
    return { leases: body.contextIds.map((contextId: string) => ({ contextId, expiresAt: now + 30_000 })) };
  } });
  const client = "66666666-6666-4666-8666-666666666666", person = "44444444-4444-4444-8444-444444444444";
  contexts.adopt(client, person);
  expect(contexts.userOf(client)).toBe(person);
  for (let elapsed = 0; elapsed < 120_000; elapsed += 10_000) { now += 10_000; await contexts.renew(); }
  expect(contexts.live(client)).toBe(true);
  expect(batches.every(batch => batch.includes(client))).toBe(true);
  const before = batches.length;
  contexts.release(client);
  now += 10_000; await contexts.renew();
  expect(batches.slice(before).flat()).not.toContain(client);
  expect(contexts.live(client)).toBe(false);
  contexts.dispose();
});

it("sends the legacy material outcome with the clean-boot attestation, and grants nothing when cleanup was refused", async () => {
  const posts: Array<{ path: string; body: any }> = [];
  const lease = { contextId: "66666666-6666-4666-8666-666666666666", userId: "44444444-4444-4444-8444-444444444444", expiresAt: Date.now() + 30_000, gitIdentity: null };
  const contexts = new ExecutionContexts({ post: async (path, body) => { posts.push({ path, body }); return path === "execution-leases/boot-clean" ? { retired: 0 } : lease; } });
  await contexts.clean(async () => ({ processes: 0, legacyMaterial: "removed" }));
  expect(posts[0]).toEqual({ path: "execution-leases/boot-clean", body: { retirementId: expect.any(String), processes: 0, legacyMaterial: "removed" } });
  contexts.dispose();
  const refused = new ExecutionContexts({ post: async (path, body) => { posts.push({ path, body }); if (path === "execution-leases/boot-clean") return { retired: 0 }; return lease; } });
  posts.length = 0;
  await expect(refused.clean(async () => ({ processes: 0, legacyMaterial: "refused" }))).rejects.toThrow();
  await expect(refused.clientLease({ clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", requestId: "r", operation: "file.write" })).rejects.toThrow();
  expect(posts.map(post => post.path)).toEqual(["execution-leases/boot-clean"]);
  refused.dispose();
});

it("carries the refused classes with the clean-boot attestation, once each and sorted, and nothing when there are none", async () => {
  const posts: Array<{ path: string; body: any }> = [];
  const make = () => new ExecutionContexts({ post: async (path, body) => { posts.push({ path, body }); return { retired: 0 }; } });
  const refused = make();
  await expect(refused.clean(async () => ({ processes: 1, legacyMaterial: "refused", refusals: ["seed_target_modified", "cgroup_unreadable", "seed_target_modified"] }))).rejects.toThrow();
  expect(posts[0]!.body).toEqual({ retirementId: expect.any(String), processes: 1, legacyMaterial: "refused", refusals: ["cgroup_unreadable", "seed_target_modified"] });
  refused.dispose();
  posts.length = 0;
  const clean = make();
  await clean.clean(async () => ({ processes: 0, legacyMaterial: "none", refusals: [] }));
  expect(posts[0]!.body).toEqual({ retirementId: expect.any(String), processes: 0, legacyMaterial: "none" });
  clean.dispose();
});

it("never posts a boot-clean body the shared schema would refuse: an inconsistent proof goes as refused io_error", async () => {
  const { CloudV2BootCleanRequestSchema } = await import("@zeros/protocol/cloud-v2-relay");
  const posts: Array<{ path: string; body: any }> = [];
  const contexts = new ExecutionContexts({ post: async (path, body) => { posts.push({ path, body }); return { retired: 0 }; } });
  // A clean result that names a class is inconsistent (J-S2): it goes as unproven, refused material instead.
  await expect(contexts.clean(async () => ({ processes: 0, legacyMaterial: "none", refusals: ["survivors"] }))).rejects.toThrow();
  expect(CloudV2BootCleanRequestSchema.safeParse(posts[0]!.body).success).toBe(true);
  expect(posts[0]!.body).toMatchObject({ legacyMaterial: "refused", refusals: ["io_error"] });
  contexts.dispose();
});

it("admits a sync handle only after one successful renewal, keeps the returned deadline exactly, and refuses a refused or unreachable one", async () => {
  const now = 1_000_000;
  const replies: Array<unknown> = [];
  const posts: Array<{ path: string; body: any }> = [];
  const contexts = new ExecutionContexts({ now: () => now, post: async (path, body) => {
    posts.push({ path, body });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  } });
  const handle = "66666666-6666-4666-8666-666666666666", person = "44444444-4444-4444-8444-444444444444";
  replies.push({ leases: [{ contextId: handle, expiresAt: now + 12_345 }] });
  await expect(contexts.admitHandle(handle, person)).resolves.toBe(true);
  expect(posts).toEqual([{ path: "execution-leases/renew", body: { contextIds: [handle] } }]);
  expect(contexts.expiresAt(handle)).toBe(now + 12_345);
  expect(contexts.userOf(handle)).toBe(person);
  contexts.release(handle);
  replies.push({ leases: [{ contextId: handle, refused: "access_revoked" }] });
  await expect(contexts.admitHandle(handle, person)).resolves.toBe(false);
  expect(contexts.live(handle)).toBe(false);
  replies.push(Object.assign(new Error("lost"), { status: 503 }));
  await expect(contexts.admitHandle(handle, person)).resolves.toBe(false);
  contexts.dispose();
});

it("J-3A1: ends a context at its own deadline between renewal ticks, honours a shortened renewal, and never revives it", async () => {
  vi.useFakeTimers();
  let now = 1_000_000;
  const replies: Array<unknown> = [];
  const contexts = new ExecutionContexts({ now: () => now, post: async () => { const reply = replies.shift(); if (reply instanceof Error) throw reply; return reply; } });
  const handle = "66666666-6666-4666-8666-666666666666", other = "77777777-7777-4777-8777-777777777777", person = "44444444-4444-4444-8444-444444444444";
  const ended: string[] = [];
  // The control plane clamps the first deadline to 25 s (between the 10 s renewal ticks).
  replies.push({ leases: [{ contextId: handle, expiresAt: now + 25_000 }] });
  await contexts.admitHandle(handle, person);
  contexts.onEnd(handle, reason => ended.push(reason));
  // Offline: both renewals fail, and neither extends it.
  replies.push(Object.assign(new Error("lost"), { status: 503 }), Object.assign(new Error("lost"), { status: 503 }));
  for (let elapsed = 0; elapsed < 24_000; elapsed += 1_000) { now += 1_000; await vi.advanceTimersByTimeAsync(1_000); }
  expect([contexts.live(handle), ended]).toEqual([true, []]);
  now += 1_000; await vi.advanceTimersByTimeAsync(1_000);
  expect([contexts.live(handle), ended]).toEqual([false, ["expired"]]);
  // A delayed timer never admits a read: live() itself ends a context at its deadline.
  replies.push({ leases: [{ contextId: other, expiresAt: now + 30_000 }] });
  await contexts.admitHandle(other, person);
  const otherEnded: string[] = [];
  contexts.onEnd(other, reason => otherEnded.push(reason));
  now += 30_000;
  expect([contexts.live(other), otherEnded]).toEqual([false, ["expired"]]);
  // A successful renewal that shortens the deadline is honoured, not widened to the older one.
  const third = "88888888-8888-4888-8888-888888888888";
  replies.push({ leases: [{ contextId: third, expiresAt: now + 30_000 }] });
  await contexts.admitHandle(third, person);
  replies.push({ leases: [{ contextId: third, expiresAt: now + 15_000 }] });
  now += 10_000; await vi.advanceTimersByTimeAsync(10_000);
  expect(contexts.expiresAt(third)).toBe(now + 5_000);
  contexts.dispose();
});

describe("message-authority-v1 (R2)", () => {
  it("ignores the idle deadline while a follow-up runs and renews it when the turn ends", async () => {
    const twoHours = 2 * 60 * 60_000;
    const f = fixture((path, body) => path === "turn-lease" ? lease(String(body.contextId), 1_030_000)
      : { sequence: "0", fresh: true, ageMs: 0, untilMs: twoHours + 30_000, ended: [] });
    f.contexts.setMessageAuthority(true);
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m", dispatchId: A, generation: "1", contextId: A });
    const ended = vi.fn();
    f.contexts.onEnd(A, ended);
    const deadline = 1_000_000 + twoHours;
    f.contexts.retainBackground(A, deadline);
    await f.contexts.pull();
    f.advance(twoHours - 1);
    f.contexts.startBackgroundFollowUp(A);
    await f.contexts.pull();
    const pulls = f.calls.filter(call => call.path === "execution-leases/authority");
    expect(pulls).toHaveLength(2);
    for (const pull of pulls) expect(pull.body).toEqual({ acked: "0", contextIds: [A], check: true });
    f.advance(1);
    expect(f.contexts.live(A)).toBe(true);
    f.contexts.retainBackground(A, deadline + twoHours);
    expect(f.contexts.expiresAt(A)).toBe(deadline + twoHours);
    f.advance(twoHours - 1);
    expect(f.contexts.live(A)).toBe(true);
    f.advance(1);
    expect(f.contexts.live(A)).toBe(false);
    expect(ended).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledWith("expired");
  });

  it("never renews; one pull ends revoked contexts, moves every live deadline to the horizon and acknowledges what it saw", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    let reply: Record<string, unknown> = { sequence: "4", fresh: false, ageMs: 0, untilMs: 0, ended: [{ contextId: B, reason: "access_revoked" }] };
    const f = fixture((path, body) => path === "turn-lease" ? lease(String(body.contextId), 1_030_000) : reply);
    f.contexts.setMessageAuthority(true);
    f.contexts.setMessageAuthority(false);
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A });
    await f.contexts.turnLease({ chatId: "c2", userMessageId: "m2", dispatchId: B, generation: "1", contextId: B });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.calls.filter(call => call.path === "execution-leases/renew")).toEqual([]);
    expect(f.calls.at(-1)).toEqual({ path: "execution-leases/authority", body: { acked: "0", contextIds: [A, B], check: true } });
    expect(f.contexts.live(B)).toBe(false);
    expect(f.contexts.admits(A)).toBe(false);
    reply = { sequence: "4", fresh: true, ageMs: 2_000, untilMs: 598_000, ended: [] };
    await f.contexts.pull();
    expect(f.calls.at(-1)!.body).toEqual({ acked: "4", contextIds: [A] });
    expect(f.contexts.expiresAt(A)).toBe(1_000_000 + 598_000);
    expect(f.contexts.expiresAt(A)).toBe(1_000_000 + 598_000);
    expect(f.contexts.admits(A)).toBe(true);
    f.advance(43_001);
    expect(f.contexts.live(A)).toBe(true);
    expect(f.contexts.admits(A)).toBe(false);
  });

  it("keeps deadlines and stops new work when the control plane cannot be reached", async () => {
    let fail = false;
    const f = fixture((path, body) => path === "turn-lease" ? lease(String(body.contextId), 1_030_000)
      : fail ? Object.assign(new Error("unavailable"), { status: 503 }) : { sequence: "0", fresh: true, ageMs: 0, untilMs: 600_000, ended: [] });
    f.contexts.setMessageAuthority(true);
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A });
    await f.contexts.pull();
    expect(f.contexts.admits(A)).toBe(true);
    fail = true;
    f.advance(46_000);
    await f.contexts.pull();
    expect(f.contexts.expiresAt(A)).toBe(1_600_000);
    expect(f.contexts.live(A)).toBe(true);
    expect(f.contexts.admits(A)).toBe(false);
    f.advance(600_000);
    expect(f.contexts.live(A)).toBe(false);
  });

  it("admits a turn started after an idle spell at once: one immediate pull, not the next 5-second tick", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    let leaseUntil = 1_030_000;
    const f = fixture((path, body) => path === "turn-lease" ? lease(String(body.contextId), leaseUntil)
      : { sequence: "0", fresh: true, ageMs: 0, untilMs: 600_000, ended: [] });
    f.contexts.setMessageAuthority(true);
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A });
    await f.contexts.pull();
    expect(f.contexts.admits(A)).toBe(true);
    leaseUntil = 1_150_000;
    // The VM goes quiet: no context, no pulls, so freshness ages past the cutoff.
    await f.contexts.retire(A, "operation_done", 0).catch(() => {});
    f.advance(120_000);
    await f.contexts.turnLease({ chatId: "c2", userMessageId: "m2", dispatchId: B, generation: "1", contextId: B });
    expect(f.contexts.admits(B)).toBe(false);
    const pulls = f.calls.filter(call => call.path === "execution-leases/authority").length;
    expect(await f.contexts.admitted(B)).toBe(true);
    expect(f.calls.filter(call => call.path === "execution-leases/authority").length).toBe(pulls + 1);
    // Concurrent callers share one pull.
    f.advance(46_000);
    const [one, two] = await Promise.all([f.contexts.admitted(B), f.contexts.admitted(B)]);
    expect([one, two]).toEqual([true, true]);
    expect(f.calls.filter(call => call.path === "execution-leases/authority").length).toBe(pulls + 2);
  });

  it("asks about a context tracked after the acknowledgement, and renews again when the control plane has no authority route", async () => {
    let status = 200;
    const f = fixture((path, body) => path === "turn-lease" ? lease(String(body.contextId), 1_030_000)
      : path === "execution-leases/renew" ? { leases: [{ contextId: A, expiresAt: 1_040_000 }] }
      : status === 404 ? Object.assign(new Error("not found"), { status: 404 })
      : { sequence: "2", fresh: true, ageMs: 0, untilMs: 600_000, ended: body.check ? [{ contextId: A, reason: "access_revoked" }] : [] });
    f.contexts.setMessageAuthority(true);
    await f.contexts.pull();
    await f.contexts.turnLease({ chatId: "c", userMessageId: "m1", dispatchId: A, generation: "1", contextId: A });
    await f.contexts.pull();
    expect(f.calls.at(-1)!.body).toMatchObject({ acked: "2", contextIds: [A], check: true });
    expect(f.contexts.live(A)).toBe(false);
    await f.contexts.turnLease({ chatId: "c2", userMessageId: "m2", dispatchId: B, generation: "1", contextId: B });
    status = 404;
    await f.contexts.pull();
    await vi.waitFor(() => expect(f.calls.some(call => call.path === "execution-leases/renew")).toBe(true));
  });
});
