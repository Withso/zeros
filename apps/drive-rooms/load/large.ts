import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { connect, entry, start, ticket } from "../test/harness";

const h = await start();
try {
  const drive = "burst",
    count = 50;
  const url = await h.url();
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const machines = await Promise.all(Array.from({ length: count }, (_, i) => connect(h, drive, "m" + i)));
  const writer = await connect(h, drive, "small");
  async function run(n: number, size: number) {
    const body = Buffer.alloc(size, 42);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const requests = await Promise.all(
      machines.slice(0, n).map(async (c, i) => {
        c.send("save", {
          entries: [{ operation: "save", saveId: randomUUID(), path: size + "-" + i, bytes: size, sha256, base: null }],
        });
        const grant = (await c.next("answers")).answers[0];
        assert.equal(grant.result, "upload");
        return {
          url: new URL("/" + drive + "/upload/" + grant.upload, url),
          headers: { Authorization: "Bearer " + ticket(drive, "m" + i), "Content-Length": String(size) },
        };
      }),
    );
    const start = performance.now();
    let complete = false;
    const results = Promise.all(
      requests.map(async ({ url, headers }) => {
        const payload = new ReadableStream({
          start(controller) {
            for (let at = 0; at < size; at += 65536) controller.enqueue(body.subarray(at, at + 65536));
            controller.close();
          },
        });
        const r = await fetch(url, { method: "PUT", body: payload, headers, duplex: "half" } as RequestInit);
        assert.equal(r.status, 200);
        const answer = await r.json();
        assert.equal(answer.result, "saved");
        return answer.saved;
      }),
    ).finally(() => {
      complete = true;
    });
    const times: number[] = [];
    const writes = (async () => {
      do {
        const t = performance.now();
        writer.send("save", { entries: [entry("small-" + size + "-" + times.length, "ok")] });
        assert.equal((await writer.next("answers")).answers[0].result, "saved");
        times.push(performance.now() - t);
        await delay(20);
      } while (!complete);
    })();
    const [ids] = await Promise.all([results, writes]);
    assert.equal(new Set(ids).size, n);
    const stored = await (await h.bucket()).list({ prefix: drive + "/" + sha256 });
    assert.equal(stored.objects.length, 1);
    assert.equal(stored.objects[0].size, size);
    const elapsed = performance.now() - start;
    const r = await fetch(new URL("/" + drive + "/content/" + ids[0], url), {
      headers: { Authorization: "Bearer " + ticket(drive) },
    });
    assert.equal(r.status, 200);
    const hash = createHash("sha256");
    const reader = r.body!.getReader();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      hash.update(part.value);
    }
    assert.equal(hash.digest("hex"), sha256);
    console.log({ machines: n, size, elapsed, probes: times.length, slowest: Math.max(...times) });
    assert(Math.max(...times) < 2000);
  }
  await run(1, 100_000_000);
  await run(count, 20_000_000);
  for (const m of [...machines, writer]) m.close();
} finally {
  await h.close();
}
