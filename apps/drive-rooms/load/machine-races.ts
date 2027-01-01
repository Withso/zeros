import { DriveMachine } from "@zeros/drive-machine";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { start, ticket, entry, connect } from "../test/harness";
const h = await start(),
  directory = mkdtempSync(join(tmpdir(), "drive-races-"));
const drive = "races",
  root = join(directory, "folder"),
  room = h.inspect(drive);
const m = new DriveMachine({
  directory: join(directory, "state"),
  origin: await h.url(),
  ticket: ticket(drive),
  folders: [{ drive, root }],
});
try {
  await room.seed(1002, true);
  const c = await connect(h, drive, "peer");
  await m.start();
  const initial = m.list(drive).filter((f) => f.path.startsWith("note"));
  const until = performance.now() + 90000;
  while (!initial.every((f) => existsSync(join(root, f.path)))) {
    assert(performance.now() < until);
    await delay(20);
  }
  const marks: string[] = [];
  for (let i = 0; i < 1000; i += 50) {
    const rows = initial.slice(i, i + 50);
    c.send("save", { entries: rows.map((f) => entry(f.path, "peer-" + f.path, f.id)) });
    assert((await c.next("answers")).answers.every((a) => a.result === "saved"));
    await delay(185);
    await Promise.all(
      rows.map(async (f) => {
        marks.push("local-" + f.path, "peer-" + f.path);
        await writeFile(join(root, f.path), "local-" + f.path);
      }),
    );
    await delay(50);
  }
  c.close();
  while (m.pending || (await room.stats()).counter < 3002) {
    assert(performance.now() < until);
    await delay(150);
  }
  const audit = await room.audit(1002);
  const found = audit.map((row) => row.split(" ")[1]).sort();
  console.log({ races: 1000, marks: found.length, missing: marks.filter((x) => !found.includes(x)).slice(0, 10) });
  assert.deepEqual(found, marks.sort());
} finally {
  await m.stop();
  await h.close();
  rmSync(directory, { recursive: true, force: true });
}
