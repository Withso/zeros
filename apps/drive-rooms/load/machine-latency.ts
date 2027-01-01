import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { DriveMachine } from "@zeros/drive-machine";
import { start, ticket } from "../test/harness";
const h = await start(),
  root = mkdtempSync(join(tmpdir(), "machine-speed-"));
const origin = await h.url(),
  drive = "latency";
const machines = ["a", "b"].map(
  (id) =>
    new DriveMachine({
      origin,
      directory: join(root, "state-" + id),
      ticket: ticket(drive, id),
      folders: [{ drive, root: join(root, id) }],
    }),
);
try {
  await Promise.all(machines.map((m) => m.start()));
  const samples: Promise<number>[] = [];
  async function seen(name: string, at: number) {
    const file = join(root, "b", name);
    while (!existsSync(file)) {
      assert(performance.now() - at < 10000);
      await delay(10);
    }
    assert.equal(readFileSync(file, "utf8"), name);
    return performance.now() - at;
  }
  for (let i = 0; i < 100; i++) {
    const name = "message" + i;
    const at = performance.now();
    writeFileSync(join(root, "a", name), name);
    samples.push(seen(name, at));
    await delay(75);
  }
  const times = (await Promise.all(samples)).sort((a, b) => a - b);
  console.log({ samples: times.length, p95: times[94], p99: times[98] });
  assert(times[94] < 2000 && times[98] < 5000);
} finally {
  await Promise.all(machines.map((m) => m.stop()));
  await h.close();
  rmSync(root, { recursive: true, force: true });
}
