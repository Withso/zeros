import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_LIMITS, PreviewHostFrameSchema, type PreviewAppPart, type PreviewHostPart, type PreviewUnreadable } from "@zeros/protocol/remote-previews";
import type { LoopbackFamily, PortLook } from "../port-listeners";
import { encodeRemoteFrame } from "../../transport/remote-frames";
import { PREVIEW_SHARE, PreviewShare } from "../preview-share";
import { HostPreviews, PREVIEW_HOST_LIMITS, type PreviewLine, type PreviewSpace, type PreviewWord } from "../previews";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.restoreAllMocks(); });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const HOME = randomUUID();

/** A page's server, and what reached it. */
async function serve(on: (socket: Socket) => void = () => {}, host = "127.0.0.1", port = 0) {
  const sockets: Socket[] = [], heard: Buffer[] = [], from: Array<string | undefined> = [];
  const server = createServer({ allowHalfOpen: true }, socket => { sockets.push(socket); from.push(socket.remoteAddress); socket.on("error", () => {}); on(socket); socket.on("data", bytes => heard.push(bytes)); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); });
  return { port: (server.address() as AddressInfo).port, sockets, from, server, text: () => Buffer.concat(heard).toString() };
}
/** Whose a port is, as the test says. The servers of this file listen in this very process, so the real answer is Zeros. */
function portsOf(look: (port: number, family: LoopbackFamily) => PortLook | null = port => ({ id: String(port), owner: "theirs", takers: [] })) {
  return { known: vi.fn(() => null as PortLook | null), look: vi.fn(async (port: number, family: LoopbackFamily) => look(port, family)) };
}
function world({ ports = portsOf(), share = null as PreviewShare | null, limits = {} as Partial<Record<keyof typeof PREVIEW_HOST_LIMITS, number>> } = {}) {
  const previews = new HostPreviews(share, ports, { ...PREVIEW_HOST_LIMITS, ...limits });
  cleanups.push(() => previews.close());
  const app = (account = "ada", line: Partial<PreviewLine> = {}) => {
    const said: PreviewHostPart[] = [], frames: PreviewHostPart[][] = [], state = { refused: null as PreviewWord | null, room: true };
    const channel = previews.open({
      who: () => ({ account }), right: async () => ({ refused: () => state.refused }), room: () => state.room,
      // Only what the protocol knows goes over the line.
      send: parts => {
        const frame = { type: "preview", parts };
        expect(PreviewHostFrameSchema.parse(frame)).toEqual(frame);
        expect(encodeRemoteFrame(frame).length).toBeLessThanOrEqual(PREVIEW_LIMITS.frame + 4);
        frames.push(parts);
        said.push(...parts);
      }, ...line,
    });
    let id = 0;
    const take = (...parts: Array<PreviewAppPart | PreviewUnreadable>) => channel.take(parts);
    const open = (port: number, more: { family?: 4 | 6 } = {}) => { take({ kind: "open", id: ++id, workspaceId: HOME, port, ...more }); return id; };
    const data = (at: number, bytes: string | Buffer, packed?: true) => take({ kind: "data", id: at, bytes: Buffer.from(bytes as string).toString("base64"), ...(packed && { packed }) });
    const of = (at: number) => said.filter(part => part.id === at);
    const kinds = (at: number) => of(at).map(part => part.kind).filter((kind, index, all) => kind !== all[index - 1]);
    const got = (at: number) => Buffer.concat(of(at).flatMap(part => part.kind === "data" ? [part.packed ? inflateRawSync(Buffer.from(part.bytes, "base64")) : Buffer.from(part.bytes, "base64")] : []));
    const over = (at: number) => vi.waitFor(() => { const last = of(at).at(-1)!; expect(["refused", "cut"], `${account} ${at}`).toContain(last?.kind); return { kind: last.kind, reason: (last as { reason?: string }).reason }; });
    const opened = (at: number) => vi.waitFor(() => expect(kinds(at)[0]).toBe("opened"));
    return { channel, state, said, frames, take, open, data, kinds, got, over, opened };
  };
  return { previews, app, ports };
}

it("hands bytes both ways, those too that came before the server was there, until both sides are done", async () => {
  const server = await serve(socket => { socket.on("data", bytes => socket.write(`<${bytes.toString()}>`)); socket.on("end", () => socket.end("bye")); }), { app, previews } = world(), a = app();
  const id = a.open(server.port);
  a.data(id, "GET /");
  await vi.waitFor(() => expect(a.got(id).toString()).toBe("<GET />"));
  a.data(id, "more");
  await vi.waitFor(() => expect(a.got(id).toString()).toBe("<GET /><more>"));
  a.take({ kind: "end", id });
  await vi.waitFor(() => expect(a.kinds(id).at(-1)).toBe("end"));
  expect([a.got(id).toString(), a.kinds(id)]).toEqual(["<GET /><more>bye", ["opened", "data", "end"]]);
  await vi.waitFor(() => expect(previews.connections.size).toBe(0));
  expect(server.from).toEqual(["127.0.0.1"]);
});

it("keeps the app's direction open after the server said everything", async () => {
  const server = await serve(socket => socket.end("hello")), { app, previews } = world(), a = app(), id = a.open(server.port);
  await vi.waitFor(() => expect(a.kinds(id)).toEqual(["opened", "data", "end"]));
  a.data(id, "still here");
  await vi.waitFor(() => expect(server.text()).toBe("still here"));
  expect(previews.connections.size).toBe(1);
  a.take({ kind: "end", id });
  await vi.waitFor(() => expect(previews.connections.size).toBe(0));
  await vi.waitFor(() => expect(server.sockets[0]!.destroyed).toBe(true));
});

it("says at once when nothing listens, and when a server breaks off", async () => {
  const gone = await serve(), { app, previews } = world({ ports: portsOf(() => null) }), a = app();
  await new Promise(resolve => gone.server.close(resolve));
  const nobody = a.open(gone.port);
  a.data(nobody, "unheard");
  expect(await a.over(nobody)).toEqual({ kind: "refused", reason: "closed" });
  const server = await serve(socket => socket.once("data", () => socket.resetAndDestroy())), b = world().app(), id = b.open(server.port);
  await b.opened(id);
  b.data(id, "x");
  expect(await b.over(id)).toEqual({ kind: "cut", reason: "server" });
  expect(previews.connections.size).toBe(0);
});

it("hands over what a server said before it broke off, though the app is still sending", async () => {
  const big = randomBytes(100_000), { app, previews } = world(), a = app();
  // It reads nothing of the upload, so its end resets the connection.
  const server = await serve(socket => { socket.pause(); socket.end(Buffer.concat([Buffer.from("no: "), big]), () => socket.destroy()); });
  const other = await serve(socket => socket.once("data", () => { socket.pause(); socket.write("no", () => socket.resetAndDestroy()); }));
  for (let round = 0; round < 20; round++) for (const { port } of [server, other]) {
    const id = a.open(port), piece = Buffer.alloc(40_000, 97);
    for (let sent = 0; sent < 3; sent++) a.data(id, piece);
    await a.opened(id);
    a.data(id, piece);
    expect(await a.over(id)).toEqual({ kind: "cut", reason: "server" });
    const got = a.got(id);
    expect(port === other.port ? got.toString() : [got.subarray(0, 4).toString(), got.length]).toEqual(port === other.port ? "no" : ["no: ", 100_004]);
    // What the app sends until it hears of it is nobody's.
    a.data(id, piece);
  }
  await vi.waitFor(() => expect(previews.connections.size).toBe(0));
}, 20_000);

it("takes ::1 before 127.0.0.1 as localhost does, or the one that was asked for", async () => {
  const six = await serve(socket => socket.end("six"), "::1"), four = await serve(socket => socket.end("four"), "127.0.0.1", six.port);
  const { app, ports } = world({ ports: portsOf((_, family) => ({ id: String(family), owner: "theirs", takers: [] })) }), a = app();
  const said = async (more: { family?: 4 | 6 }) => { const id = a.open(four.port, more); await vi.waitFor(() => expect(a.kinds(id).at(-1)).toBe("end")); return a.got(id).toString(); };
  expect([await said({}), await said({ family: 4 }), await said({ family: 6 })]).toEqual(["six", "four", "six"]);
  await new Promise(resolve => { six.sockets.forEach(socket => socket.destroy()); six.server.close(resolve); });
  expect(await said({})).toBe("four");
  const last = a.open(four.port, { family: 6 });
  expect(await a.over(last)).toEqual({ kind: "refused", reason: "closed" });
  expect(ports.look).toHaveBeenCalled();
});

it("asks for the right before it does anything, says no with its word, and ends everything once it is gone", async () => {
  const server = await serve(), { app, previews, ports } = world();
  const none = app("sam", { who: () => ({ reason: "full-terminal-required" }) }), no = none.open(server.port);
  expect(await none.over(no)).toEqual({ kind: "refused", reason: "full-terminal-required" });
  const late = app("sam", { right: async () => ({ reason: "not-a-member" }) }), id = late.open(server.port);
  expect(await late.over(id)).toEqual({ kind: "refused", reason: "not-a-member" });
  const broken = app("sam", { right: async () => { throw new Error("port 5173"); } }), failed = broken.open(server.port);
  expect(await broken.over(failed)).toEqual({ kind: "refused", reason: "failed" });
  expect([ports.look.mock.calls.length, server.sockets.length]).toEqual([0, 0]);
  const a = app(), b = app("ben"), mine = [a.open(server.port), a.open(server.port)], other = b.open(server.port);
  await Promise.all([...mine.map(id => a.opened(id)), b.opened(other)]);
  a.state.refused = "no-workspace";
  previews.recheck();
  expect(await Promise.all(mine.map(id => a.over(id)))).toEqual(Array(2).fill({ kind: "cut", reason: "no-workspace" }));
  await vi.waitFor(() => expect(server.sockets.filter(socket => socket.readableEnded)).toHaveLength(2));
  b.data(other, "still open");
  await vi.waitFor(() => expect(server.text()).toBe("still open"));
});

it("shows a server nothing of somebody whose right went while the connection was made", async () => {
  let looked!: () => void, answer!: () => void;
  const looking = new Promise<void>(resolve => { looked = resolve; }), wait = new Promise<void>(resolve => { answer = resolve; }), server = await serve();
  const ports = portsOf(), { app } = world({ ports }), a = app();
  ports.look.mockImplementation(async port => { if (ports.look.mock.calls.length === 2) { looked(); await wait; } return { id: String(port), owner: "theirs", takers: [] }; });
  const id = a.open(server.port, { family: 4 });
  a.data(id, "secret");
  await looking;
  a.state.refused = "capability-not-granted";
  answer();
  expect(await a.over(id)).toEqual({ kind: "refused", reason: "capability-not-granted" });
  await vi.waitFor(() => expect(server.sockets.every(socket => socket.readableEnded)).toBe(true));
  expect(server.text()).toBe("");
});

it("ends by itself within a second or so", async () => {
  const server = await serve(), a = world().app(), id = a.open(server.port);
  await a.opened(id);
  a.state.refused = "full-terminal-required";
  expect(await vi.waitFor(() => { expect(a.kinds(id).at(-1)).toBe("cut"); return true; }, { timeout: 3_000 })).toBe(true);
});

it("looks at the checkout once for a page's connections, and again for those that come much later", async () => {
  const server = await serve(), right = vi.fn(async () => ({ refused: () => null })), a = world({ limits: { provenMs: 50 } }).app("ada", { right });
  const first = [1, 2, 3, 4].map(() => a.open(server.port));
  await Promise.all(first.map(id => a.opened(id)));
  expect(right).toHaveBeenCalledTimes(1);
  await pause(80);
  // This one doesn't wait for it, and the next is refused by what it found.
  right.mockResolvedValue({ reason: "no-workspace" } as never);
  await a.opened(a.open(server.port));
  await vi.waitFor(() => expect(right).toHaveBeenCalledTimes(2));
  expect(await a.over(a.open(server.port))).toEqual({ kind: "refused", reason: "no-workspace" });
});

it("writes nothing to a server before the second look says whose it is, though the connection stands", async () => {
  for (const [second, ends] of [[{ id: "z", owner: "zeros", takers: [] }, "not-allowed"], [{ id: "t", owner: "theirs", takers: [] }, "opened"]] as const) {
    let answer!: () => void;
    const wait = new Promise<void>(resolve => { answer = resolve; }), ports = portsOf(), server = await serve(), a = world({ ports }).app();
    // First somebody's own server, and then another program has the port.
    ports.look.mockResolvedValueOnce({ id: "t", owner: "theirs", takers: [] }).mockImplementationOnce(async () => { await wait; return second; });
    const id = a.open(server.port, { family: 4 });
    a.data(id, "GET /?code=secret");
    await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
    a.data(id, "more");
    await pause(60);
    expect([server.text(), a.said, ports.look.mock.calls.length]).toEqual(["", [], 2]);
    answer();
    if (ends === "opened") await vi.waitFor(() => expect(server.text()).toBe("GET /?code=secretmore"));
    else {
      expect(await a.over(id)).toEqual({ kind: "refused", reason: ends });
      await vi.waitFor(() => expect(server.sockets[0]!.readableEnded).toBe(true));
      expect(server.text()).toBe("");
    }
  }
});

it("judges 127.0.0.1 and ::1 each by the program that has it", async () => {
  const six = await serve(socket => socket.end("six"), "::1"), four = await serve(socket => socket.end("four"), "127.0.0.1", six.port);
  const zeros = (own: LoopbackFamily) => world({ ports: portsOf((_, family) => ({ id: String(family), owner: family === own ? "zeros" : "theirs", takers: [] })) }).app();
  const said = async (a: ReturnType<typeof zeros>, more: { family?: 4 | 6 }) => {
    const id = a.open(four.port, more);
    await vi.waitFor(() => expect(["end", "refused"]).toContain(a.kinds(id).at(-1)));
    return a.got(id).toString() || (a.said.at(-1) as { reason?: string }).reason;
  };
  const a = zeros(4), b = zeros(6);
  expect([await said(a, {}), await said(a, { family: 6 }), await said(a, { family: 4 })]).toEqual(["six", "six", "not-allowed"]);
  // Without a word, ::1 is the one that localhost means here. The other isn't shown in its place.
  expect([await said(b, {}), await said(b, { family: 6 }), await said(b, { family: 4 })]).toEqual(["not-allowed", "not-allowed", "four"]);
});

it("never reaches Zeros itself, nor a server that nobody can name", async () => {
  const server = await serve(), says = (...looks: Array<PortLook | null>) => { let at = 0; return world({ ports: portsOf(() => looks[Math.min(at++, looks.length - 1)]!) }).app(); };
  const own = { id: "z", owner: "zeros", takers: [] } as const, theirs = { id: "t", owner: "theirs", takers: [] } as const, reached = async (a: ReturnType<typeof says>) => {
    const id = a.open(server.port, { family: 4 });
    a.data(id, "secret");
    await vi.waitFor(() => expect(a.said.length).toBeGreaterThan(0));
    return a.said[0]!.kind === "opened" ? "opened" : (a.said[0] as { reason: string }).reason;
  };
  expect([await reached(says(own)), await reached(says({ id: "u", owner: "unknown", takers: [] })), await reached(says(null))]).toEqual(Array(3).fill("not-allowed"));
  // The port changes hands between the look and the connection.
  expect(await reached(says(theirs, own))).toBe("not-allowed");
  expect(await reached(says(null, own))).toBe("not-allowed");
  expect(server.text()).toBe("");
  // A server that starts anew just then is reached with the next try, and one that does so on and on is given up.
  expect(await reached(says(theirs, { id: "t2", owner: "theirs", takers: [] }))).toBe("opened");
  let n = 0;
  expect(await reached(world({ ports: portsOf(() => ({ id: String(n++), owner: "theirs", takers: [] })) }).app())).toBe("failed");
  await vi.waitFor(() => expect(server.text()).toBe("secret"));
});

it("takes no more of one connection than its window, and tells when there is room again", async () => {
  const server = await serve(), a = world().app(), id = a.open(server.port), piece = randomBytes(32 * 1024);
  await a.opened(id);
  for (let sent = 0; sent < 40; sent++) {
    a.data(id, piece);
    // As an app does that waits for room.
    await vi.waitFor(() => expect(32 * (sent + 2) - a.said.reduce((sum, part) => sum + (part.kind === "took" ? part.bytes / 1024 : 0), 0)).toBeLessThanOrEqual(128));
  }
  await vi.waitFor(() => expect(server.text().length).toBeGreaterThan(0));
  const other = a.open(server.port), full = a.open((await serve(socket => socket.pause())).port);
  await a.opened(other);
  for (let sent = 0; sent < 5; sent++) a.data(full, piece);
  expect(await a.over(full)).toMatchObject({ reason: "failed" });
  a.data(other, "fine");
  await vi.waitFor(() => expect(server.text().endsWith("fine")).toBe(true));
});

it("sends no more than the app takes, in the order in which it came", async () => {
  const all = randomBytes(700 * 1024), server = await serve(socket => socket.end(all)), a = world().app(), id = a.open(server.port);
  await vi.waitFor(() => expect(a.got(id).length).toBe(PREVIEW_LIMITS.window));
  await pause(50);
  expect(a.got(id).length).toBe(PREVIEW_LIMITS.window);
  while (a.kinds(id).at(-1) !== "end") { const had = a.got(id).length; a.take({ kind: "took", id, bytes: 64 * 1024 }); await vi.waitFor(() => expect(a.got(id).length > had || a.kinds(id).at(-1) === "end").toBe(true)); }
  expect(a.got(id).equals(all)).toBe(true);
  const greedy = a.open(server.port);
  await a.opened(greedy);
  a.take({ kind: "took", id: greedy, bytes: PREVIEW_LIMITS.window });
  await vi.waitFor(() => expect(a.got(greedy).length).toBeGreaterThan(0));
  a.take({ kind: "took", id: greedy, bytes: PREVIEW_LIMITS.window }, { kind: "took", id: greedy, bytes: PREVIEW_LIMITS.window });
  expect(await a.over(greedy)).toEqual({ kind: "cut", reason: "failed" });
});

it("waits while the line is full, and goes on by itself", async () => {
  const server = await serve(socket => socket.end("later")), a = world().app();
  a.state.room = false;
  const id = a.open(server.port);
  await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
  await pause(80);
  expect(a.said).toEqual([]);
  a.state.room = true;
  await vi.waitFor(() => expect([a.got(id).toString(), a.kinds(id).at(-1)]).toEqual(["later", "end"]));
});

it("unpacks each piece by itself, and ends only a connection with one that is broken or too large", async () => {
  const server = await serve(), a = world().app(), good = a.open(server.port), bad = a.open(server.port), bomb = a.open(server.port), later = a.open(server.port);
  await Promise.all([good, bad, bomb, later].map(id => a.opened(id)));
  a.data(good, deflateRawSync("squeezed"), true);
  // Tiny on the line, and counted as large as the page sees it.
  const whole = a.open((await serve(socket => socket.pause())).port), large = deflateRawSync(Buffer.alloc(PREVIEW_LIMITS.piece));
  await a.opened(whole);
  a.data(whole, large, true); a.data(whole, large, true);
  expect(a.kinds(whole)).toEqual(["opened"]);
  a.data(whole, deflateRawSync("x"), true);
  expect(await a.over(whole)).toEqual({ kind: "cut", reason: "failed" });
  a.data(bad, "not deflated at all", true);
  a.data(bomb, deflateRawSync(Buffer.alloc(PREVIEW_LIMITS.piece + 1)), true);
  expect([await a.over(bad), await a.over(bomb)]).toEqual(Array(2).fill({ kind: "cut", reason: "failed" }));
  await vi.waitFor(() => expect(server.text()).toBe("squeezed"));
  a.take({ kind: "end", id: later });
  a.data(later, "after its end");
  expect(await a.over(later)).toEqual({ kind: "cut", reason: "failed" });
});

it("gives up the oldest idle one of a person who has too many, and none that is in use", async () => {
  const server = await serve(), { app, previews } = world({ limits: { person: 3, idleMs: 500 } }), a = app(), b = app("ben");
  const ids = [1, 2, 3].map(() => a.open(server.port)), other = b.open(server.port);
  await Promise.all([...ids.map(id => a.opened(id)), b.opened(other)]);
  expect(await a.over(a.open(server.port))).toEqual({ kind: "refused", reason: "too-many" });
  await pause(550);
  a.data(ids[0]!, "in use");
  const more = a.open(server.port);
  expect(await a.over(ids[1]!)).toEqual({ kind: "cut", reason: "made-room" });
  await a.opened(more);
  expect([a.kinds(ids[0]!), a.kinds(ids[2]!), b.kinds(other), previews.connections.size]).toEqual([["opened"], ["opened"], ["opened"], 4]);
});

it("keeps a place for everybody: whoever has the most makes room on a full computer", async () => {
  const server = await serve(), { app, previews } = world({ limits: { person: 4, computer: 6, idleMs: 1_000 } }), a = app(), b = app("ben"), c = app("cam");
  const many = [1, 2, 3, 4].map(() => a.open(server.port)), few = [1, 2].map(() => b.open(server.port));
  await Promise.all([...many.map(id => a.opened(id)), ...few.map(id => b.opened(id))]);
  // Not even one in use may keep somebody else out.
  const first = c.open(server.port);
  await c.opened(first);
  expect(await a.over(many[0]!)).toEqual({ kind: "cut", reason: "made-room" });
  // Three, two and one now. One more for the second would only take it from the first, so they give up their own.
  expect(await b.over(b.open(server.port))).toEqual({ kind: "refused", reason: "too-many" });
  await pause(1_050);
  await b.opened(b.open(server.port));
  expect(await b.over(few[0]!)).toEqual({ kind: "cut", reason: "made-room" });
  await c.opened(c.open(server.port));
  expect([a, b, c].map(({ said }) => said.filter(part => part.kind === "cut").length)).toEqual([2, 1, 0]);
  expect([c.kinds(first), previews.connections.size]).toEqual([["opened"], 6]);
});

it("keeps no more waiting than the computer can hold, at the cost of whoever has the most of it", async () => {
  const MB = 1024 * 1024, all = randomBytes(MB), slow = await serve(socket => socket.pause()), fast = await serve(socket => socket.end(all));
  const { app, previews } = world({ limits: { waitingBytes: MB } }), a = app(), b = app("ben"), waits = () => [...previews.connections].reduce((sum, { waits }) => sum + waits, 0);
  const mine = b.open(slow.port), piece = randomBytes(32 * 1024);
  b.data(mine, piece);
  // A line that takes nothing: what the servers say waits here, and so in the end do they.
  a.state.room = false;
  const many = Array.from({ length: 20 }, () => a.open(fast.port));
  await vi.waitFor(() => expect(previews.connections.size).toBeLessThan(21));
  for (let sent = 0; sent < 20; sent++) { await pause(10); expect(waits()).toBeLessThanOrEqual(MB); }
  expect(b.said.map(part => part.kind)).toEqual(["opened"]);
  // Whoever was left gets everything, and nothing waits any more.
  a.state.room = true;
  await vi.waitFor(() => expect(a.said.filter(part => part.kind === "cut")).toHaveLength(21 - previews.connections.size));
  expect(a.said.filter(part => part.kind === "cut").every(part => "reason" in part && part.reason === "made-room")).toBe(true);
  const left = many.filter(id => a.kinds(id).at(-1) !== "cut"), told = new Map<number, number>();
  expect(left.length).toBeGreaterThan(5);
  await Promise.all(left.map(async id => { while (a.kinds(id).at(-1) !== "end") { const had = a.got(id).length; const more = had - (told.get(id) ?? 0); if (more) a.take({ kind: "took", id, bytes: more }); told.set(id, had); await pause(5); } }));
  expect(left.every(id => a.got(id).equals(all))).toBe(true);
  a.channel.close(); b.channel.close();
  expect(waits()).toBe(0);
}, 30_000);

it("ends only the connection that a part it can't read belongs to, and answers one that it can't open", async () => {
  const server = await serve(), a = world().app(), id = a.open(server.port), stays = a.open(server.port);
  await Promise.all([a.opened(id), a.opened(stays)]);
  a.take({ kind: "unreadable", id }, { kind: "unreadable", id }, { kind: "unreadable", id: 9 }, { kind: "unreadable", id: 9 });
  await vi.waitFor(() => expect(a.said.slice(2)).toEqual([{ kind: "cut", id, reason: "failed" }, { kind: "refused", id: 9, reason: "failed" }]));
  a.data(stays, "goes on");
  await vi.waitFor(() => expect(server.text()).toBe("goes on"));
});

it("takes each number once, and drops what is said about one that is over", async () => {
  const server = await serve(), a = world().app(), id = a.open(server.port);
  await a.opened(id);
  a.take({ kind: "open", id, workspaceId: HOME, port: server.port });
  expect(await a.over(id)).toEqual({ kind: "cut", reason: "failed" });
  const said = a.said.length;
  a.data(id, "late");
  a.take({ kind: "took", id, bytes: 5 }, { kind: "end", id }, { kind: "cut", id }, { kind: "cut", id: 99 });
  expect([a.said.length, server.text()]).toEqual([said, ""]);
  a.take({ kind: "open", id, workspaceId: HOME, port: server.port });
  await vi.waitFor(() => expect(a.said.at(-1)).toEqual({ kind: "refused", id, reason: "failed" }));
});

it("joins what several connections say at one time, packs it, and keeps each one's order", async () => {
  const text = "export const answer = 42;\n".repeat(400), server = await serve(socket => socket.end(text)), a = world().app();
  const ids = Array.from({ length: 30 }, () => a.open(server.port));
  await vi.waitFor(() => expect(ids.every(id => a.kinds(id).at(-1) === "end")).toBe(true));
  expect(ids.every(id => a.got(id).toString() === text && a.kinds(id).join() === "opened,data,end")).toBe(true);
  // 90 words and pieces or more, in far fewer messages and bytes than that.
  expect(a.said.length).toBeGreaterThanOrEqual(90);
  expect(a.frames.length).toBeLessThan(30);
  expect(JSON.stringify(a.frames).length).toBeLessThan(30 * text.length / 10);
  // No piece holds anything of another connection: each unpacks by itself.
  expect(a.said.filter(part => part.kind === "data" && part.packed).length).toBeGreaterThanOrEqual(30);
});

it("sends as they are what doesn't get smaller, and pieces too small to", async () => {
  const noise = randomBytes(300 * 1024), a = world().app(), id = a.open((await serve(socket => socket.end(noise))).port);
  let told = 0;
  await vi.waitFor(() => { const had = a.got(id).length; if (had > told) { a.take({ kind: "took", id, bytes: had - told }); told = had; } expect(a.kinds(id).at(-1)).toBe("end"); }, { interval: 5 });
  const small = a.open((await serve(socket => socket.end("a".repeat(200)))).port);
  await vi.waitFor(() => expect(a.kinds(small).at(-1)).toBe("end"));
  expect([a.got(id).equals(noise), a.said.some(part => part.kind === "data" && part.packed)]).toEqual([true, false]);
});

it("gives each line its turn, so that a large page of one person holds nobody else's up", async () => {
  const large = await serve(socket => socket.end(randomBytes(4 * 1024 * 1024))), small = await serve(socket => socket.end("small"));
  const root = mkdtempSync(join(tmpdir(), "zps-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { app } = world({ share: new PreviewShare(root) }), a = app("ada", { relayed: true }), b = app("ben", { relayed: true });
  const taking = setInterval(() => { for (const id of ids) { const had = a.got(id).length - (told.get(id) ?? 0); if (had) { told.set(id, a.got(id).length); a.take({ kind: "took", id, bytes: had }); } } }, 5), told = new Map<number, number>();
  cleanups.push(() => clearInterval(taking));
  const ids = [1, 2, 3].map(() => a.open(large.port)), sent = () => ids.reduce((sum, id) => sum + a.got(id).length, 0);
  await vi.waitFor(() => expect(sent()).toBeGreaterThan(500_000), { timeout: 5_000 });
  const began = performance.now(), before = sent(), id = b.open(small.port);
  await vi.waitFor(() => expect(b.kinds(id).at(-1)).toBe("end"), { interval: 5 });
  expect(performance.now() - began).toBeLessThan(600);
  // And the large one keeps to the pace of pages.
  await pause(1_000);
  expect((sent() - before) / ((performance.now() - began) / 1_000)).toBeLessThan(PREVIEW_SHARE.bytesPerSecond * 1.1);
}, 20_000);

it("pauses only what goes over the Relay once pages had their part of the day, and says until when", async () => {
  const server = await serve(), share = { paused: vi.fn(() => null as { resetIn?: number } | null), wait: () => 0, sent: vi.fn(), heard: vi.fn(), save: vi.fn() };
  const { app, previews } = world({ share: share as unknown as PreviewShare }), far = app("ada", { relayed: true }), near = app("ada");
  const id = far.open(server.port), other = near.open(server.port);
  await Promise.all([far.opened(id), near.opened(other)]);
  expect([share.sent.mock.calls.length, share.heard.mock.calls.length]).toEqual([1, 1]);
  share.paused.mockReturnValue({ resetIn: 5_000 });
  previews.pause();
  await vi.waitFor(() => expect(far.said.at(-1)).toEqual({ kind: "cut", id, reason: "paused", resetIn: 5_000 }));
  const next = far.open(server.port);
  await vi.waitFor(() => expect(far.said.at(-1)).toEqual({ kind: "refused", id: next, reason: "paused", resetIn: 5_000 }));
  near.data(other, "goes on");
  await vi.waitFor(() => expect(server.text()).toBe("goes on"));
  previews.close();
  expect(share.save).toHaveBeenCalled();
});

it("pauses the one who had their part, and tells the day's share whether others can use the computer", async () => {
  const server = await serve(), share = { paused: vi.fn((account: string, others: boolean) => account === "ada" && others ? { resetIn: 5_000 } : null), wait: () => 0, sent: vi.fn(), heard: vi.fn(), save: vi.fn() };
  let others = false;
  const line = { relayed: true, others: () => others }, { app, previews } = world({ share: share as unknown as PreviewShare }), a = app("ada", line), again = app("ada", line), b = app("ben", line);
  const mine = [a.open(server.port), again.open(server.port)], theirs = b.open(server.port);
  await Promise.all([a.opened(mine[0]!), again.opened(mine[1]!), b.opened(theirs)]);
  previews.pause();
  expect(previews.connections.size).toBe(3);
  others = true;
  previews.pause();
  await vi.waitFor(() => expect([a, again].map(({ said }) => said.at(-1))).toEqual([mine[0], mine[1]].map(id => ({ kind: "cut", id, reason: "paused", resetIn: 5_000 }))));
  b.data(theirs, "goes on");
  await vi.waitFor(() => expect(server.text()).toBe("goes on"));
  expect(b.kinds(theirs)).toEqual(["opened"]);
  expect(share.heard.mock.calls.map(([, account]) => account)).toEqual(["ada", "ada", "ben", "ben"]);
  expect(new Set(share.sent.mock.calls.map(([, account]) => account))).toEqual(new Set(["ada", "ben"]));
});

it("shares a full line by person, not by how many lines somebody has", async () => {
  const large = await serve(socket => socket.end(randomBytes(2 * 1024 * 1024))), { app } = world();
  // Everybody's way out: one frame at a time.
  let free = true, order: string[] = [];
  const line = (name: string) => ({ room: () => free, send: (parts: PreviewHostPart[]) => { if (parts.some(part => part.kind === "data")) { free = false; order.push(name); } } });
  const lines = [app("ada", line("ada")), app("ada", line("ada")), app("ada", line("ada")), app("ben", line("ben"))];
  for (const one of lines) for (let page = 0; page < 6; page++) one.open(large.port);
  await vi.waitFor(() => expect(order).toHaveLength(1));
  await pause(100);
  order = [];
  for (let turn = 0; turn < 8; turn++) { free = true; await vi.waitFor(() => expect(order).toHaveLength(turn + 1), { interval: 1 }); }
  expect(order.filter(name => name === "ben")).toHaveLength(4);
});

it("lets other work through while it packs", async () => {
  const text = Buffer.from(Array.from({ length: 60_000 }, (_, at) => `const v${at * 7919 % 9973}=f(${at});`).join("\n")), server = await serve(socket => socket.write(text)), { app } = world(), a = app();
  a.state.room = false;
  for (let id = 0; id < 60; id++) a.open(server.port);
  await pause(400);
  // All of it waits, and is packed at one go otherwise. This thread's own work counts, not that of others or of a busy computer.
  const worked = () => { const { user, system } = (process as unknown as { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage(); return (user + system) / 1_000; };
  let longest = 0, last = worked(), looking = true;
  const look = () => { const now = worked(); longest = Math.max(longest, now - last); last = now; if (looking) setImmediate(look); };
  a.state.room = true;
  look();
  await vi.waitFor(() => expect(a.said.filter(part => part.kind === "data").length).toBeGreaterThanOrEqual(60), { timeout: 5_000 });
  looking = false;
  expect(longest).toBeLessThan(40);
});

it("forgets a line that closes while it is written to", async () => {
  const server = await serve(socket => socket.end("hello")), { app, previews } = world(), lines = previews["channels"];
  const a = app("ada", { send: () => a.channel.close() }), b = app("ben");
  a.open(server.port);
  const id = b.open(server.port);
  await vi.waitFor(() => expect(b.kinds(id).at(-1)).toBe("end"));
  await vi.waitFor(() => expect(lines.size).toBe(1));
  await pause(30);
  expect([lines.size, previews.connections.size]).toEqual([1, 1]);
});

it("lets no words pile up for an app that doesn't listen", async () => {
  const { app } = world(), a = app("ada", { who: () => ({ reason: "no-workspace" }) });
  a.state.room = false;
  for (let sent = 0; sent < 5_000; sent++) a.open(5173);
  expect(a.said.length).toBeGreaterThan(3_900);
});

it("closes every connection with its line, quietly, and lets the app give one up before it stands", async () => {
  const server = await serve(), { app, previews } = world(), a = app(), b = app("ben"), id = a.open(server.port), other = b.open(server.port);
  a.take({ kind: "cut", id });
  await b.opened(other);
  const stays = a.open(server.port);
  await a.opened(stays);
  a.channel.close();
  await vi.waitFor(() => expect([previews.connections.size, server.sockets.filter(socket => !socket.readableEnded).length]).toEqual([1, 1]));
  a.open(server.port);
  await pause(30);
  expect([a.kinds(id), a.kinds(stays), a.said.length]).toEqual([[], ["opened"], 1]);
});

it("writes nothing down", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(name => vi.spyOn(console, name)), write = vi.spyOn(process.stderr, "write");
  const server = await serve(socket => socket.once("data", () => socket.resetAndDestroy())), a = world().app(), id = a.open(server.port);
  a.data(id, "GET /?code=secret");
  await a.over(id);
  expect([...spies, write].flatMap(spy => spy.mock.calls)).toEqual([]);
});

/** This process' own sockets. Each server here is a program apart, so that only this side's count. */
const sockets = () => readdirSync("/proc/self/fd").filter(fd => { try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith("socket:"); } catch { return false; } }).length;
async function apart(on: string, listen = "{port:0,host:'127.0.0.1'}") {
  const child = spawn(process.execPath, ["-e", `const s=require('net').createServer({allowHalfOpen:true},c=>{c.on('error',()=>{});${on}}).listen(${listen},()=>console.log(s.address().port))`], { stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => { child.kill("SIGCONT"); child.kill("SIGKILL"); });
  return { child, port: await new Promise<number>(resolve => child.stdout.once("data", (line: Buffer) => resolve(Number(line)))) };
}

describe.runIf(process.platform === "linux")("every socket counts for as long as it is there", () => {
  it("closes one that is still connecting when it is given up, at once", async () => {
    // Stopped, as at a breakpoint: its queue fills, and what comes after that hangs while it connects.
    const hung = await apart("", "{port:0,host:'127.0.0.1',backlog:2}"), { app, previews } = world(), a = app(), before = sockets();
    hung.child.kill("SIGSTOP");
    for (let round = 0; round < 20; round++) {
      const ids = Array.from({ length: 40 }, () => a.open(hung.port, { family: 4 }));
      await pause(10);
      a.take(...ids.map(id => ({ kind: "cut" as const, id })));
      // Gone in the same moment, and not only out of the count.
      expect([sockets() - before, previews.connections.size]).toEqual([0, 0]);
    }
    const kept = Array.from({ length: 200 }, () => a.open(hung.port, { family: 4 }));
    await vi.waitFor(() => expect(kept.filter(id => a.kinds(id)[0] === "refused")).toHaveLength(200 - PREVIEW_HOST_LIMITS.person), 5_000);
    expect([sockets() - before <= PREVIEW_HOST_LIMITS.person, previews.connections.size]).toEqual([true, PREVIEW_HOST_LIMITS.person]);
    // Nor does one stay when the line drops, or while it is only being looked at.
    a.channel.close();
    expect([sockets() - before, previews.connections.size]).toEqual([0, 0]);
  });

  it("closes one that stands and is still being looked at when it is given up", async () => {
    const server = await apart(""), before = sockets();
    let looks = 0, seen!: () => void;
    const second = new Promise<void>(resolve => { seen = resolve; }), { app } = world({ ports: { known: vi.fn(() => null), look: vi.fn(async port => { if (++looks > 1) { seen(); await new Promise(() => {}); } return { id: String(port), owner: "theirs" as const, takers: [] }; }) } }), a = app();
    const id = a.open(server.port, { family: 4 });
    await second;
    expect(sockets() - before).toBe(1);
    a.take({ kind: "cut", id });
    expect(sockets() - before).toBe(0);
  });

  it("counts one whose server is slow with the rest until that closes, and lets it make room", async () => {
    const slow = await apart("c.pause();c.end('bye')"), { app, previews } = world({ limits: { person: 3, idleMs: 60_000, lingerMs: 60_000 } }), a = app(), before = sockets(), now = Date.now;
    const ends = async () => {
      const id = a.open(slow.port, { family: 4 });
      await vi.waitFor(() => expect(a.kinds(id).at(-1)).toBe("end"));
      // More than the system itself keeps for a server that doesn't read. It may ask that one again after 200 ms.
      for (let sent = 0, quiet = 0; quiet < 150;) {
        const took = a.said.reduce((sum, part) => sum + (part.id === id && part.kind === "took" ? part.bytes : 0), 0);
        if (sent - took + 60_000 > PREVIEW_LIMITS.window) { quiet++; await pause(2); continue; }
        a.data(id, Buffer.alloc(60_000));
        sent += 60_000; quiet = 0;
      }
      a.take({ kind: "end", id });
    };
    for (let count = 0; count < 3; count++) await ends();
    expect([sockets() - before, previews.connections.size]).toEqual([3, 3]);
    expect(await a.over(a.open(slow.port, { family: 4 }))).toEqual({ kind: "refused", reason: "too-many" });
    // Filling the three takes a slow computer longer than any short idle time, so that passes on the clock alone.
    const later = vi.spyOn(Date, "now").mockImplementation(() => now() + 60_001);
    try { await ends(); } finally { later.mockRestore(); }
    expect([sockets() - before, previews.connections.size]).toEqual([3, 3]);
    previews.close();
    expect([sockets() - before, previews.connections.size]).toEqual([0, 0]);
  });
});

it("counts what a closed space still tries for somebody until that says it is over", async () => {
  const tries: Array<{ stopped: boolean; end(): void }> = [], { app, previews } = world({ limits: { person: 3, idleMs: 0 } }), space = { native: "ws", account: "ada" } as PreviewSpace;
  previews.spaces = { openFor: () => ({ pid: 1, connect: (_port: number, _family: number, _waitMs: number, asked: (attempt: { destroy(): void }) => void) => new Promise(resolve => {
    const one = { stopped: false, end: () => resolve("failed") };
    asked({ destroy: () => { one.stopped = true; } });
    tries.push(one);
  }) }) as never };
  const a = app("ada", { right: async () => ({ refused: () => null, space }) }), open = () => a.open(5173, { family: 4 });
  const ids = [open(), open(), open()];
  await vi.waitFor(() => expect(tries).toHaveLength(3));
  a.take(...ids.map(id => ({ kind: "cut" as const, id })));
  expect([tries.map(({ stopped }) => stopped), previews.connections.size]).toEqual([[true, true, true], 3]);
  for (let more = 0; more < 5; more++) expect(await a.over(open())).toEqual({ kind: "refused", reason: "too-many" });
  tries[0]!.end();
  await vi.waitFor(() => expect(previews.connections.size).toBe(2));
  open();
  await vi.waitFor(() => expect(tries).toHaveLength(4));
  a.channel.close();
  for (const one of tries) one.end();
  await vi.waitFor(() => expect(previews.connections.size).toBe(0));
});

it("looks anew at a port that wasn't somebody's own when it was looked at last", async () => {
  const server = await serve(socket => socket.end("mine")), known = vi.fn((): PortLook | null => ({ id: "gone", owner: "zeros", takers: [] })), ports = { ...portsOf(), known };
  const { app } = world({ ports }), a = app(), id = a.open(server.port, { family: 4 });
  await vi.waitFor(() => expect(a.got(id).toString()).toBe("mine"));
  expect(ports.look).toHaveBeenCalledTimes(2);
});
