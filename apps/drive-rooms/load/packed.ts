import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { connect, start, ticket } from "../test/harness";

// Use the same Linux process measure as parallel.ts. This also includes
// the local front Worker and Miniflare's bucket, not only the room heap.
function rss() {
  let kb = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const status = readFileSync("/proc/" + pid + "/status", "utf8");
      if (/^Name:\s+workerd$/m.test(status) && Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]) === process.pid)
        kb += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]);
    } catch {
      /* Process exited. */
    }
  }
  assert(kb > 0);
  return kb / 1024;
}

const h = await start(),
  drive = "packed-load",
  n = 100000;
try {
  const room = h.inspect(drive),
    writer = await connect(h, drive, "writer");
  await room.seed(n, true);
  await writer.closed;
  const now = Date.now() + 2 * 86400000;
  await room.night(now);
  assert.equal(await room.packed(), n);
  await h.replace();
  const startAt = performance.now();
  const reader = await connect(h, drive, "reader"),
    url = new URL("/" + drive + "/texts", await h.url()),
    token = ticket(drive, "reader");
  let after = 0,
    files = 0,
    pages = 0,
    gets = 0;
  const pending: Promise<void>[] = [];
  async function fetchPage(ids: string[], expected: string) {
    const result = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "X-Test-Get": "delay" },
      body: JSON.stringify(ids),
    });
    assert.equal(result.status, 200);
    gets += Number(result.headers.get("X-Test-Gets"));
    assert.equal(await result.text(), expected);
  }
  for (;;) {
    reader.send("list", { after });
    const page = await reader.next("list");
    if (!page.files.length) break;
    pages++;
    const expected = page.files
      .map((file) => {
        assert(file.packed && file.change === ++files);
        return "initial " + file.change + "\n";
      })
      .join("");
    pending.push(
      fetchPage(
        page.files.map((f) => f.id),
        expected,
      ),
    );
    if (pending.length >= 6) await pending.shift();
    after = page.next!;
  }
  const listedMs = performance.now() - startAt;
  await Promise.all(pending);
  const completeMs = performance.now() - startAt;
  assert.equal(files, n);
  assert.equal(gets, Math.ceil(n / 128));
  assert.equal(await h.inspect(drive).getCount(), 0);
  console.log({ files, pages, gets, listedMs, completeMs });
  reader.close();
  await reader.closed;
  await h.replace();
  await h.inspect(drive).stats();
  const before = rss();
  let peak = before;
  const sample = setInterval(() => {
    peak = Math.max(peak, rss());
  }, 5);
  try {
    const peers = await Promise.all(Array.from({ length: 64 }, (_, i) => connect(h, drive, "m" + i)));
    await Promise.all(
      peers.map(async (peer) => {
        peer.send("list");
        assert.equal((await peer.next("changes")).files.length, 256);
        assert.equal((await peer.next("list")).files.length, 256);
      }),
    );
    peak = Math.max(peak, rss());
    console.log({ peers: peers.length, before, peak, extraMiB: peak - before });
    peers.forEach((peer) => peer.close());
    assert(peak - before < 60);
  } finally {
    clearInterval(sample);
  }
  assert(completeMs < 15000);
} finally {
  await h.close();
}
