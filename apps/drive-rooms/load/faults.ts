import { strict as assert } from "node:assert";
import { setTimeout as delay } from "node:timers/promises";
import { connect, entry, start, ticket, type Harness } from "../test/harness";
import { list, uuid } from "./run";

type Socket = Awaited<ReturnType<typeof connect>>;
const minute = 60000;
export async function faults(h: Harness, seed = 318) {
  const drive = "faults";
  const room = h.inspect(drive);
  let counter = 0;
  const origin = Date.now();
  let clock = origin;
  const mark = () => {
    counter++;
    return entry("file" + counter, "m" + counter, null, uuid(seed, counter));
  };
  const disk = { pending: [mark()], clock };
  const saved: string[] = [];
  async function flush(c: Socket, d: typeof disk) {
    c.send("save", { entries: d.pending });
    const answers = await c.next("answers");
    for (const a of answers.answers) assert.equal(a.result, "saved");
    d.pending.length = 0;
    return answers.counter;
  }
  let c = await connect(h, drive, "a");
  let sign = c.welcome.sign;
  // A process dies before it can learn whether the send succeeded.
  c.send("save", { entries: disk.pending });
  c.close();
  await c.closed;
  c = await connect(h, drive, "a", {}, 0, sign);
  assert.equal(await flush(c, disk), 1);
  // Lose the process after SQL commit, before reading any acknowledgement.
  disk.pending.push(mark());
  c.send("save", { entries: disk.pending });
  await untilAsync(async () => (await room.stats()).counter === 2);
  c.close();
  await c.closed;
  const copy = structuredClone(disk);
  c = await connect(h, drive, "a", {}, 1, sign);
  const twin = await connect(h, drive, "b", {}, 1, sign);
  assert.deepEqual(await Promise.all([flush(c, disk), flush(twin, copy)]), [2, 2]);
  copy.pending.push(mark());
  disk.pending.push(mark());
  await Promise.all([flush(c, disk), flush(twin, copy)]);
  assert.equal((await room.stats()).counter, 4);
  twin.close();
  // An offline machine only has its durable queue and its last known counter.
  for (const minutes of [5, 10, 25 * 60]) {
    c.close();
    await c.closed;
    const cursor = counter;
    disk.pending.push(mark());
    clock += minutes * minute;
    disk.clock = clock - (minutes === 1500 ? 48 * 60 * minute : 0);
    await room.setTime(clock);
    await room.cleanup(clock);
    c = await connect(h, drive, "a", {}, cursor, sign);
    assert(!c.welcome.compare);
    assert.equal(await flush(c, disk), counter);
  }
  await room.snapshot(false);
  const previous = await list(c);
  const past = counter;
  clock += 60 * minute;
  await room.setTime(clock);
  disk.pending.push(mark(), mark());
  const sent = structuredClone(disk);
  assert.equal(await flush(c, disk), past + 2);
  const expected = await list(c);
  await room.snapshot(true);
  await c.closed;
  c = await connect(h, drive, "a", {}, counter, sign);
  assert(c.welcome.compare);
  sign = c.welcome.sign;
  const reverted = await list(c);
  assert.deepEqual(reverted, previous);
  const resend = sent.pending.filter((item) => !reverted.has(item.path));
  assert.equal(resend.length, counter - past);
  c.send("hello", { sign, counter: past });
  assert(!(await c.next("welcome")).compare);
  assert.equal(await flush(c, { ...disk, pending: [...resend] }), counter);
  const current = await list(c);
  for (const [path, f] of expected) assert(current.get(path)?.text === f.text);
  for (let i = 1; i <= counter; i++) saved.push(uuid(seed, i) + " m" + i);
  assert.deepEqual((await room.audit()).sort(), saved.sort());
  // One peer never acknowledges its first page. The remaining peers progress.
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => connect(h, drive, "burst" + i, {}, 0, sign)));
  const pages = await Promise.all(burst.map((x) => x.next("changes")));
  for (let i = 1; i < burst.length; i++) burst[i].send("got", { counter: pages[i].counter });
  disk.pending.push(mark());
  await flush(c, disk);
  const updates = await Promise.all(burst.slice(1).map((x) => x.next("changes")));
  assert(updates.every((u) => u.counter === counter));
  await delay(260);
  assert(!burst[0].queue.length);
  burst[0].send("got", { counter: pages[0].counter });
  updates.push(await burst[0].next("changes"));
  const latest = await list(c);
  for (const [i, peer] of burst.entries()) {
    const local = new Map([...pages[i].files, ...updates[i].files].map((f) => [f.path, f]));
    assert.deepEqual(local, latest);
    peer.close();
  }
  c.close();
  const removed = await connect(h, drive, "removed", { expires: Date.now() + 350 });
  await room.revoke("removed", 1);
  assert.equal((await h.upgrade(drive, ticket(drive, "removed"))).status, 403);
  await removed.closed;
  const expires = await connect(h, drive, "expires", { expires: Date.now() + 250 });
  await expires.closed;
  saved.push(uuid(seed, counter) + " m" + counter);
  assert.deepEqual((await room.audit()).sort(), saved.sort());
  return {
    saved: counter,
    resend: resend.length,
    burst: burst.length,
    jumpMinutes: (clock - origin) / minute,
    skewMinutes: (clock - disk.clock) / minute - 60,
  };
}
async function untilAsync(done: () => Promise<boolean>) {
  const start = performance.now();
  while (!(await done())) {
    if (performance.now() - start > 10000) throw Error("commit timeout");
    await delay(10);
  }
}
export async function scale(h: Harness) {
  for (let start = 0; start < 1000; start += 10) {
    const stats = await Promise.all(Array.from({ length: 10 }, (_, i) => h.inspect("idle" + (start + i)).stats()));
    assert(stats.every((s) => s.alarm === null && !s.timed));
  }
  const drive = "full";
  await h.inspect(drive).seed(100000);
  const t = performance.now();
  const c = await connect(h, drive, "new", {}, 0, "unknown");
  assert(c.welcome.compare);
  for (const path of ["MEMORY.md", "AGENTS.md"]) {
    c.send("read", { path });
    assert.equal((await c.next("read")).text, "initial\n");
  }
  const first = performance.now() - t;
  const files = await list(c);
  const all = performance.now() - t;
  assert.equal(files.size, 100000);
  c.close();
  return { idle: 1000, first, all };
}
export async function scenarios() {
  const h = await start();
  try {
    console.table(await faults(h));
    return await scale(h);
  } finally {
    await h.close();
  }
}
