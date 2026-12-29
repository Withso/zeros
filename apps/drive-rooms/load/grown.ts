import { strict as assert } from "node:assert";
import { connect, entry, start, type Inspector } from "../test/harness";

export async function populate(room: Inspector, files = 10000, receipts = 2000000) {
  await room.seed(files);
  const before = (await room.stats()).size;
  for (let i = 0; i < receipts; i += 90000) await room.growReceipts(i, Math.min(receipts, i + 90000), receipts);
  const bytesPerReceipt = ((await room.stats()).size - before) / receipts;
  for (let i = 1; i <= files; i += 100) await room.growHistory(i, Math.min(files - i + 1, 100));
  assert.equal((await room.stats()).counter, files * 100);
  return bytesPerReceipt;
}

export async function measureGrown(files = 10000, receipts = 2000000) {
  const h = await start();
  try {
    const drive = "grown";
    let room = h.inspect(drive);
    const bytesPerReceipt = await populate(room, files, receipts);
    const old = entry("old", "first");
    async function open() {
      return connect(h, drive, "machine");
    }
    let socket = await open();
    const send = async (op: ReturnType<typeof entry>) => {
      socket.send("save", { entries: [op] });
      const answer = (await socket.next("answers")).answers[0];
      assert.equal(answer.result, "saved");
      return answer.newest.id;
    };
    await room.setTime(Date.now() - 29 * 86400000);
    const id = await send(old);
    socket.close();
    await socket.closed;
    await h.replace();
    const started = performance.now();
    room = h.inspect(drive);
    const restarted = await room.stats();
    const startup = { ms: performance.now() - started, reads: restarted.reads, writes: restarted.writes };
    socket = await open();
    async function measure(fn: () => Promise<unknown>) {
      const before = await room.stats();
      const t = performance.now();
      await fn();
      const ms = performance.now() - t;
      const after = await room.stats();
      return { ms, reads: after.reads - before.reads, writes: after.writes - before.writes };
    }
    const item = entry("new", "second");
    const save = await measure(() => send(item));
    const repeat = await measure(() => send(item));
    const oldRepeat = await measure(async () => assert.equal(await send(old), id));
    assert.equal((await room.stats()).counter, files * 100 + 2);
    socket.close();
    const clean = await measure(() => room.maintenance(false));
    const trim = await measure(() => room.maintenance(true));
    return { bytesPerReceipt, startup, save, repeat, oldRepeat, clean, trim };
  } finally {
    await h.close();
  }
}
