import { strict as assert } from "node:assert";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DriveMachine } from "@zeros/drive-machine";
import { type Harness, ticket } from "../test/harness";
import { faults } from "./faults";

// Isolate the restore boundary and the tiny quota in additional Drives. This
// lets the main eight programs keep writing while the old snapshot is loaded.
export async function folderProbes(h: Harness, dir: string) {
  const origin = await h.url();
  const root = (drive: string, i: string) => join(dir, drive, i, "folder");
  const check = async (fn: () => boolean) => {
    for (let i = 0; i < 500; i++) {
      if (fn()) return;
      await delay(50);
    }
    throw Error("Folder probe timed out");
  };
  const machines: DriveMachine[] = [];
  async function open(drive: string, i: string, limit: number | null = null) {
    const reasons: string[] = [];
    const m = new DriveMachine({
      directory: join(dir, drive, i, "state"),
      origin,
      ticket: ticket(drive, i, { org: drive, limit }),
      folders: [{ drive, root: root(drive, i) }],
      report: (_, why) => reasons.push(why),
    });
    machines.push(m);
    await m.start();
    return { m, reasons };
  }
  try {
    const id = "rewound",
      room = h.inspect(id),
      a = root(id, "a"),
      b = root(id, "b");
    await open(id, "a");
    await open(id, "b");
    writeFileSync(join(a, "before"), "before");
    await check(() => existsSync(join(b, "before")));
    await room.snapshot(false);
    await room.setTime(Date.now() + 3600000);
    writeFileSync(join(a, "left"), "left");
    writeFileSync(join(b, "right"), "right");
    await check(() => existsSync(join(b, "left")) && existsSync(join(a, "right")));
    await room.snapshot(true);
    for (let n = 0; n < 250 && (await room.stats()).counter < 3; n++) await delay(100);
    await delay(1800);
    assert.deepEqual((await room.audit()).map((s) => s.split(" ")[1]).sort(), ["before", "left", "right"]);
    for (const dir of [a, b])
      for (const name of ["before", "left", "right"]) assert.equal(readFileSync(join(dir, name), "utf8"), name);
    console.log("one-hour rollback: both disks recovered all three marks once");
    const quota = "small",
      { m, reasons } = await open(quota, "a", 100);
    await open(quota, "b", 100);
    const path = join(root(quota, "a"), "file");
    writeFileSync(path, "large".repeat(40));
    await check(() => reasons.includes("full"));
    assert.equal(m.pending, 1);
    writeFileSync(path, "smaller");
    await check(() => existsSync(join(root(quota, "b"), "file")));
    assert.equal(readFileSync(join(root(quota, "b"), "file"), "utf8"), "smaller");
    assert.equal(m.pending, 0);
    console.log("full organization: refused, queued, shortened and delivered");
    await faults(h);
    console.log("socket controls passed including 20 arrivals and a stalled reader");
  } finally {
    await Promise.all(machines.map((m) => m.stop()));
  }
}
