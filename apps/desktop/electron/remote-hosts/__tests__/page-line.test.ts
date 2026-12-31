import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_LIMITS, type PreviewAppPart } from "@zeros/protocol/remote-previews";
import { PageLine, type PageConnection } from "../page-line";
import { lineThere, serveThere } from "./page-world";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const serve = (script: string) => serveThere(`const s=require('net').createServer({allowHalfOpen:true},c=>{c.on('error',()=>{});${script}}).listen(0,'127.0.0.1',()=>console.log(s.address().port))`, clean => cleanups.push(clean));
// By its events: `for await` also destroys what it has read to the end, in some versions of Node.
const read = async (connection: PageConnection) => { const all: Buffer[] = []; connection.on("data", (piece: Buffer) => all.push(piece)); await once(connection, "end"); return Buffer.concat(all); };
const text = async (connection: PageConnection) => String(await read(connection));
const why = (connection: PageConnection) => once(connection, "error").then(([error]) => (error as { reason: string }).reason);

// A Windows computer offers no pages yet.
describe.runIf(process.platform === "linux" || process.platform === "darwin")("this Mac's end of a line, with the real other end", () => {
  const world = (options?: Parameters<typeof lineThere>[1]) => lineThere(clean => cleanups.push(clean), options);

  it("says something at once, hears the answer, and lets either side finish first", async () => {
    const w = world(), port = await serve("let t='';c.on('data',b=>t+=b).on('end',()=>c.end(`<${t}>`))");
    const asks = w.open(port);
    asks.end("a question");
    expect(await text(asks)).toBe("<a question>");
    // It opened, asked and ended in one frame.
    expect(w.sent[0]!.map(part => part.kind)).toEqual(["open", "data", "end"]);
    const last = w.open(await serve("c.end('goodbye');c.on('data',b=>console.error('heard',String(b)))"));
    expect(await text(last)).toBe("goodbye");
    last.end();
    await vi.waitFor(() => expect(w.previews.connections.size).toBe(0));
    expect(w.sent.flat().some(part => part.kind === "cut")).toBe(false);
  });

  it("carries as much as anybody sends both ways, unchanged, and holds back who isn't heard", async () => {
    const w = world(), port = await serve("c.pipe(c)"), bytes = randomBytes(24 * 2 ** 20), echo = w.open(port);
    const said = () => w.sent.flat().reduce((sum, part) => sum + (part.kind === "data" ? part.bytes.length : 0), 0);
    echo.end(bytes);
    // Nobody reads yet: once the two computers' own buffers are full, nothing more goes.
    let held = -1;
    await vi.waitFor(() => { const before = held; held = said(); expect(held).toBe(before); }, { interval: 200, timeout: 8_000 });
    expect(held * 3 / 4).toBeLessThan(bytes.length);
    expect((await read(echo)).equals(bytes)).toBe(true);
    // Nothing a page chose is packed together with what it can't see.
    expect(w.sent.flat().some(part => part.kind === "data" && part.packed)).toBe(false);
  }, 30_000);

  it("gives every connection its turn", async () => {
    const w = world(), port = await serve("c.pipe(c)"), large = w.open(port), small = w.open(port);
    large.on("error", () => {}).write(Buffer.alloc(2 ** 20));
    small.end("small");
    expect(await text(small)).toBe("small");
    expect(w.sent.findIndex(parts => parts.some(part => part.kind === "data" && part.id === small.id))).toBeLessThan(3);
  });

  it("names why there is none, and why one ended", async () => {
    const w = world(), port = await serve("c.pipe(c)");
    expect(await why(w.open(1))).toBe("closed");
    const open = w.open(port);
    await once(open, "connect");
    expect(open.opened).toBe(true);
    const over = why(open);
    w.refuse("full-terminal-required");
    expect([await over, await why(w.open(port))]).toEqual(["full-terminal-required", "full-terminal-required"]);
    w.refuse(null);
    const broken = w.open(await serve("setTimeout(()=>c.resetAndDestroy(),50)"));
    expect(await why(broken)).toBe("server");
  });

  it("asks for the right alone, with the answer that each connection gets", async () => {
    const w = world(), ask = () => w.allowed().then(() => null, error => (error as { reason: string }).reason);
    expect(await ask()).toBeNull();
    for (const word of ["full-terminal-required", "capability-not-granted", "isolation-unavailable", "not-a-member", "no-workspace"] as const) { w.refuse(word); expect(await ask()).toBe(word); }
    w.refuse(null);
    expect([await ask(), w.previews.connections.size]).toEqual([null, 0]);
    w.line.close();
    expect(await ask()).toBe("offline");
  });

  it("tells the computer when a page gives one up, and nothing of one that is over", async () => {
    const w = world(), open = w.open(await serve("c.pipe(c)"));
    await once(open, "connect");
    open.destroy();
    await vi.waitFor(() => expect(w.previews.connections.size).toBe(0));
    expect(w.sent.at(-1)).toEqual([{ kind: "cut", id: open.id }]);
    const none = w.open(1);
    await why(none);
    await sleep(30);
    expect(w.sent.flat().filter(part => part.id === none.id).map(part => part.kind)).toEqual(["open"]);
  });

  it("ends all of them with the session, and starts none after it", async () => {
    const w = world(), port = await serve("c.pipe(c)"), open = w.open(port), over = why(open);
    await once(open, "connect");
    w.line.close();
    expect([await over, await why(w.open(port))]).toEqual(["offline", "offline"]);
  });

  it("waits while a chat needs the room, and keeps to half of the Relay", async () => {
    const w = world({ relayed: true }), port = await serve("c.resume()");
    w.hold(true);
    const upload = w.open(port);
    upload.on("error", () => {}).write(Buffer.alloc(8 * 2 ** 20));
    await sleep(100);
    expect(w.sent).toEqual([]);
    w.hold(false);
    await sleep(1_000);
    const bytes = w.sent.flat().reduce((sum, part) => sum + (part.kind === "data" ? part.bytes.length : 0), 0);
    // A second's part, and what the burst allows at the start.
    expect(bytes).toBeGreaterThan(300_000);
    expect(bytes).toBeLessThan(2 * 2 ** 20);
  });
});

describe("what this Mac believes of the other end", () => {
  const world = () => {
    const sent: PreviewAppPart[] = [], line = new PageLine({ relayed: false, room: () => true, send: parts => { sent.push(...parts); return true; } });
    cleanups.push(() => line.close());
    const open = line.connect(randomUUID(), 5173);
    return { line, sent, open, data: (bytes: Buffer, packed?: true) => line.take([{ kind: "data", id: open.id, bytes: bytes.toString("base64"), ...(packed && { packed }) }]) };
  };

  it.each<[string, (w: ReturnType<typeof world>) => void]>([
    ["more than it was allowed to send", w => { for (let sent = 0; sent <= 2 * PREVIEW_LIMITS.window; sent += 32_768) w.data(Buffer.alloc(32_768)); }],
    ["bytes after its last", w => { w.line.take([{ kind: "end", id: w.open.id }]); w.data(Buffer.from("x")); }],
    ["two last words", w => w.line.take([{ kind: "end", id: w.open.id }, { kind: "end", id: w.open.id }])],
    ["what doesn't unpack", w => w.data(Buffer.from("nothing packed"), true)],
    ["having taken what nobody sent", w => w.line.take([{ kind: "took", id: w.open.id, bytes: 1 }])],
    ["a part that this Mac can't read", w => w.line.take([{ kind: "unreadable", id: w.open.id }])],
  ])("ends one that says: %s", async (_, says) => {
    const w = world(), over = why(w.open);
    says(w);
    expect(await over).toBe("failed");
    await vi.waitFor(() => expect(w.sent.at(-1)).toEqual({ kind: "cut", id: w.open.id }));
  });

  it("takes a reason it doesn't know for a failure, and hears nothing of connections it doesn't have", async () => {
    const w = world(), over = why(w.open);
    w.line.take([{ kind: "data", id: 99, bytes: "eA==" }, { kind: "cut", id: 99, reason: "server" }, { kind: "refused", id: w.open.id, reason: "full-moon" }]);
    expect(await over).toBe("failed");
    await sleep(20);
    expect(w.sent.map(part => part.kind)).toEqual(["open"]);
  });
});
