import { DriveMachine } from "@zeros/drive-machine";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { start, ticket } from "../test/harness";
const h = await start(),
  directory = mkdtempSync(join(tmpdir(), "machine-load-"));
const origin = await h.url();
const drive = "cold",
  root = join(directory, "folder");
const m = new DriveMachine({
  directory: join(directory, "state"),
  origin,
  ticket: ticket(drive),
  folders: [{ drive, root }],
});
try {
  await h.inspect(drive).seed(100000, true);
  const t = performance.now();
  const cold = m.start();
  while (!existsSync(join(root, "AGENTS.md")) && performance.now() - t < 3000) await delay(5);
  const first = performance.now() - t;
  assert.equal(readFileSync(join(root, "MEMORY.md"), "utf8"), "initial 1\n");
  assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), "initial 2\n");
  await cold;
  const count = m.list(drive).length;
  const listed = performance.now() - t;
  console.log({ first, listed, count });
  assert.equal(count, 100000);
  assert(first < 3000 && listed < 15000);
} finally {
  await m.stop();
  await h.close();
  rmSync(directory, { recursive: true, force: true });
}
