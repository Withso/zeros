import { strict as assert } from "node:assert";
import { start, connect, entry } from "../test/harness";
import { measureGrown } from "./grown";
import { uuid } from "./run";

// The synthetic database seed bypasses ordinary writes. Count an initial
// upload separately through the room to budget a start from an empty room.
async function initialUpload() {
  const h = await start();
  try {
    const drive = "first",
      room = h.inspect(drive);
    const before = await room.stats();
    for (let i = 0; i < 64; i++) {
      const socket = await connect(h, drive, "m" + i);
      const entries = [];
      for (let j = i; j < 10000; j += 64) entries.push(entry("note" + j, "initial\n", null, uuid(431, j)));
      socket.send("save", { entries });
      const result = await socket.next("answers");
      assert.equal(result.answers.length, entries.length);
      for (const answer of result.answers) assert.equal(answer.result, "saved");
      socket.close();
      await socket.closed;
    }
    const after = await room.stats();
    assert.equal(after.counter, 10000);
    return { files: after.counter, reads: after.reads - before.reads, writes: after.writes - before.writes };
  } finally {
    await h.close();
  }
}
console.log({ initialUpload: await initialUpload() });
const { bytesPerReceipt, ...measures } = await measureGrown();
console.log({ bytesPerReceipt });
console.table(measures);
