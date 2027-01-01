import assert from "node:assert/strict";
import { DriveMachine } from "@zeros/drive-machine";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { start, ticket } from "../test/harness";
const h = await start(),
  directory = mkdtempSync(join(tmpdir(), "machine-idle-"));
const drives = Array.from({ length: 10 }, (_, i) => "idle" + i);
const m = new DriveMachine({
  directory: join(directory, "state"),
  origin: await h.url(),
  ticket: ticket(drives),
  folders: drives.map((drive) => ({ drive, root: join(directory, drive) })),
});
try {
  await m.start();
  const cpu = process.cpuUsage(),
    rss = process.memoryUsage().rss,
    t = performance.now();
  const send = WebSocket.prototype.send;
  let messages = 0;
  let pings = 0;
  WebSocket.prototype.ping = new Proxy(WebSocket.prototype.ping, {
    apply(target, self, args) {
      pings++;
      return Reflect.apply(target, self, args);
    },
  });
  WebSocket.prototype.send = new Proxy(send, {
    apply(target, self, args) {
      messages++;
      return Reflect.apply(target, self, args);
    },
  });
  await delay(601000);
  const spent = process.cpuUsage(cpu);
  console.log({
    drives: drives.length,
    elapsed: performance.now() - t,
    cpuMs: (spent.user + spent.system) / 1000,
    rss,
    after: process.memoryUsage().rss,
    messages,
    pings,
  });
  assert.equal(messages, 0);
} finally {
  await m.stop();
  await h.close();
  rmSync(directory, { recursive: true, force: true });
}
