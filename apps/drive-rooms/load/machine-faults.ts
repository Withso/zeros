import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DriveMachine } from "@zeros/drive-machine";

const drive = "crashes";
if (process.send) {
  process.once("message", async (options) => {
    const machine = new DriveMachine(options as ConstructorParameters<typeof DriveMachine>[0]);
    await machine.start();
    process.send!("ready");
    await once(process, "message");
    await machine.stop();
    process.exit();
  });
} else {
  const { start, ticket } = await import("../test/harness");
  const h = await start(),
    where = mkdtempSync(join(tmpdir(), "drive-kill-")),
    root = join(where, "folder");
  mkdirSync(root);
  const room = h.inspect(drive),
    options = {
      origin: await h.url(),
      ticket: ticket(drive),
      directory: join(where, "state"),
      folders: [{ drive, root, key: "project" }],
    };
  const agents = 20,
    kills = Number(process.argv[2] ?? 500);
  let seed = 731;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const marks: string[] = [];
  try {
    for (let n = 0; n <= kills; n++) {
      const child = fork(import.meta.filename, [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const exit = once(child, "exit"),
        ready = once(child, "message");
      try {
        child.send(options);
        await Promise.race([
          ready,
          exit.then(() => {
            throw Error("Machine exited");
          }),
          delay(10000, null, { ref: false }).then(() => {
            throw Error("Machine timed out");
          }),
        ]);
        if (n < kills && n % 5 === 0) {
          await Promise.all(
            Array.from({ length: agents }, async (_, agent) => {
              const mark = "m" + n + "-" + agent;
              marks.push(mark);
              await writeFile(join(root, "note" + agent), mark);
            }),
          );
        }
        if (n % 5 === 4 || n === kills) {
          const until = performance.now() + 10000;
          // Every writer owns one path here. A conflict copy would make
          // the sequence an invalid progress signal for the next round.
          while ((await room.stats()).counter < marks.length) {
            assert(performance.now() < until, "Machine did not catch up at " + n);
            await delay(15);
          }
          assert.equal((await room.stats()).counter, marks.length);
        }
        if (n === kills) {
          child.send("stop");
          await exit;
          break;
        }
        await delay(random() * (n % 5 === 3 ? 1100 : 50));
        if (n % 50 === 49) console.log(n + 1, marks.length);
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await exit;
      }
    }
    const all = await room.audit();
    assert.deepEqual(all.map((row) => row.split(" ")[1]).sort(), marks.sort());
    console.log({ kills, agents, marks: marks.length, errors: 0 });
  } finally {
    await h.close();
    rmSync(where, { recursive: true, force: true });
  }
}
