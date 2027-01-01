import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { connect, entry, start, ticket, type Harness } from "./harness";
let watches = 0;
vi.mock("node:fs", async (real) => {
  const fs = await real<typeof import("node:fs")>();
  return {
    ...fs,
    watch: (...x: Parameters<typeof fs.watch>) => {
      if (++watches > 5)
        throw Object.assign(Error("ENOSPC: System limit for number of file watchers reached"), { code: "ENOSPC" });
      return fs.watch(...x);
    },
  };
});
const { DriveMachine } = await import("@zeros/drive-machine");
const reports: string[] = [];
let h: Harness;
const dir = mkdtempSync(join(tmpdir(), "mine-watch-"));
beforeAll(async () => {
  h = await start();
});
afterAll(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});
it("goes on when the computer has no watcher left", async () => {
  const d = "watch",
    root = join(dir, "folder");
  for (let i = 0; i < 12; i++) {
    mkdirSync(join(root, "d" + i), { recursive: true });
    writeFileSync(join(root, "d" + i, "x"), "text " + i);
  }
  const m = new DriveMachine({
    directory: join(dir, "state"),
    origin: await h.url(),
    ticket: ticket(d),
    folders: [{ drive: d, root }],
    report: (_, e) => reports.push(e),
  });
  const c = await connect(h, d, "peer");
  c.send("save", { entries: [entry("remote", "hello")] });
  await c.next("answers");
  try {
    await m.start();
    await expect.poll(async () => (await h.inspect(d).stats()).counter).toBe(13);
    expect(existsSync(join(root, "remote"))).toBe(true);
    expect(reports).toEqual(["watch"]);
    writeFileSync(join(root, "d11", "later"), "later");
    await expect.poll(() => m.list(d).length, { timeout: 35000, interval: 250 }).toBe(14);
    expect(reports).toEqual(["watch"]);
  } finally {
    await m.stop();
    c.close();
  }
}, 50000);
