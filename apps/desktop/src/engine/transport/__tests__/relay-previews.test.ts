import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { randomToken, relayContext } from "@zeros/protocol/relay/credentials";
import { beginRelay } from "@zeros/protocol/relay/noise";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import type { PreviewHostFrame } from "@zeros/protocol/remote-previews";
import { generateDeviceKey } from "../../host/device-keys";
import { PreviewShare } from "../../host/preview-share";
import { HostPreviews } from "../../host/previews";
import { decodeRelayFrame, RelayPace, RelayPump, RelayWire } from "../relay-wire";
import { encodeRemoteFrame } from "../remote-frames";
import { previewRoom } from "../remote-host";

type Frame = PreviewHostFrame | { type: "chat"; text: string };
/** What is on its way arrives in the order in which it left, as over a real connection. */
interface Way { free: number; now: number; carry(bytes: number, arrive: () => void): void; answer(arrive: () => void): void }
const atOnce = (): Way => ({ free: 0, now: 0, carry: (_, arrive) => void setImmediate(arrive), answer: arrive => void setImmediate(arrive) });

/**
 * The one way out of a computer, which takes so many bytes a second. It has a clock of its own that only moves when something
 * arrives, so a busy computer doesn't count: before each step everybody has sent all that they may.
 */
class SlowWay implements Way {
  now = 0;
  free = 0;
  private readonly under: Array<{ at: number; arrive: () => void }> = [];
  constructor(private readonly bytesPerSecond: number, private readonly latencyMs: number) {}

  carry(bytes: number, arrive: () => void): void {
    this.free = Math.max(this.free, this.now) + bytes / this.bytesPerSecond * 1_000;
    this.arrives(this.free + this.latencyMs, arrive);
  }
  answer(arrive: () => void): void { this.arrives(this.now + this.latencyMs, arrive); }
  at(at: number, arrive: () => void): void { this.arrives(at, arrive); }
  private arrives(at: number, arrive: () => void): void {
    const later = this.under.findIndex(other => other.at > at);
    this.under.splice(later < 0 ? this.under.length : later, 0, { at, arrive });
  }

  /** The next thing arrives. `full`: the pages have no room for more. */
  async step(full: () => boolean): Promise<void> {
    while (!full()) await new Promise(resolve => setTimeout(resolve, 1));
    // The pump hands over one record in each round and has nothing left after one without any.
    for (let before = -1; before !== this.free;) { before = this.free; for (let round = 0; round < 3; round++) await new Promise(setImmediate); }
    expect(this.under.length, "everybody waits, and nothing is on its way").toBeGreaterThan(0);
    const next = this.under.shift()!;
    this.now = next.at;
    next.arrive();
  }
}

/** A computer and an app over a sealed line. `reads`: what comes to that app in the way's own time, where it isn't all of it. */
function line({ way = atOnce(), pump = new RelayPump(new RelayPace(0.8)), reads }: { way?: Way; pump?: RelayPump; reads?: (bytes: number, arrive: () => void) => void } = {}) {
  const keys = new RelayKeys(generateDeviceKey().signer, { environment: "dev", roomId: randomToken(16) }), cert = keys.current(Date.now());
  const a = beginRelay(relayContext(cert), Buffer.from(cert.relayKey, "base64url")), b = keys.accept(cert.generation, a.message, Date.now()), id = { streamId: randomBytes(8).readBigUInt64BE(), generation: 1 };
  const carried: number[] = [], heard: Array<{ frame: Frame; bytes: number }> = [], listeners: Array<(frame: Frame) => void> = [];
  let onTheWay = 0;
  const carry = (packet: Uint8Array) => {
    onTheWay += packet.byteLength;
    carried.push(packet.byteLength);
    way.carry(packet.byteLength, () => { onTheWay -= packet.byteLength; if (reads) reads(packet.byteLength, () => app.packet(packet)); else app.packet(packet); });
  };
  const host: RelayWire = new RelayWire(pump, id, b.session, { send: carry, close() {}, get onTheWay() { return onTheWay; } }, "host", () => {});
  const app: RelayWire = new RelayWire(new RelayPump(null), id, a.finish(b.message), { send: packet => { carried.push(packet.byteLength); way.answer(() => host.packet(packet)); }, close() {} }, "controller",
    bytes => { const frame = decodeRelayFrame(bytes) as Frame; heard.push({ frame, bytes: bytes.length }); for (const listener of listeners) listener(frame); });
  host.stream.admit(); app.stream.admit();
  onTestFinished(() => { host.destroy(); app.destroy(); });
  return { host, app, pump, carried, heard, hears: (listener: (frame: Frame) => void) => listeners.push(listener) };
}

/** Somebody whose app loads three pages at once and reads each as it comes. */
function loads(previews: HostPreviews, account: string, port: number, l: ReturnType<typeof line>) {
  const got = { bytes: 0 }, channel = previews.open({ who: () => ({ account }), right: async () => ({ refused: () => null }), relayed: true,
    room: () => previewRoom(l.host), send: parts => l.host.write(encodeRemoteFrame({ type: "preview", parts })) });
  l.hears(frame => { if (frame.type === "preview") for (const part of frame.parts) if (part.kind === "data") { const size = Buffer.from(part.bytes, "base64").length; got.bytes += size; channel.take([{ kind: "took", id: part.id, bytes: size }]); } });
  channel.take([1, 2, 3].map(id => ({ kind: "open", id, workspaceId: "00000000-0000-4000-8000-000000000001", port })));
  return got;
}

/** How long a word of a chat takes on the way's own clock, and how much of a page came to its reader before it. */
async function word(way: SlowWay, l: ReturnType<typeof line>, full: () => boolean) {
  const before = l.heard.length, began = way.now, said = () => l.heard.findIndex(({ frame }, at) => at >= before && frame.type === "chat");
  l.host.write(encodeRemoteFrame({ type: "chat", text: "a word" }));
  while (said() < 0) { expect(l.host.destroyed).toBe(false); await way.step(full); }
  return { ms: way.now - began, ahead: l.heard.slice(before, said()).reduce((sum, { bytes }) => sum + bytes, 0) };
}

/** A server of another process, that says so to everybody who comes. */
async function page(says: string) {
  const child = spawn(process.execPath, ["-e", `const s=require('net').createServer(c=>{c.on('error',()=>{});${says}}).listen(0,'127.0.0.1',()=>console.log(s.address().port))`], { stdio: ["ignore", "pipe", "inherit"] });
  onTestFinished(() => { child.kill("SIGKILL"); });
  return new Promise<number>(resolve => child.stdout.once("data", (line: Buffer) => resolve(Number(line))));
}

const ENDLESS = "const b=require('crypto').randomBytes(65536);const t=()=>{while(c.write(b));};c.on('drain',t);t()";

it.skipIf(process.platform === "win32")("keeps a chat's word behind no more of a page than fits the way, on a slow line too", async () => {
  const port = await page(ENDLESS), root = mkdtempSync(join(tmpdir(), "zrp-")), way = new SlowWay(400 * 1024, 40), l = line({ way, pump: new RelayPump(null) });
  const previews = new HostPreviews(new PreviewShare(root)), full = () => !previewRoom(l.host);
  onTestFinished(() => { previews.close(); rmSync(root, { recursive: true, force: true }); });
  const got = loads(previews, "ada", port, l);
  while (got.bytes < 400_000) await way.step(full);
  for (let at = 0; at < 8; at++) {
    const { ms, ahead } = await word(way, l, full);
    // One frame may have begun just below the limit.
    expect(ahead).toBeLessThanOrEqual(96 * 1024 + 65_481);
    expect(ms).toBeLessThan(480);
    for (let step = 0; step < at % 3; step++) await way.step(full);
  }
}, 60_000);

it.skipIf(process.platform === "win32")("keeps the chat of somebody who loads nothing as close with five people loading as with one", async () => {
  const port = await page(ENDLESS);
  for (const people of [1, 5]) {
    const root = mkdtempSync(join(tmpdir(), "zrp-")), previews = new HostPreviews(new PreviewShare(root)), way = new SlowWay(400 * 1024, 40), pump = new RelayPump(null), reader = line({ way, pump });
    onTestFinished(() => { previews.close(); rmSync(root, { recursive: true, force: true }); });
    const lines = Array.from({ length: people }, () => line({ way, pump })), got = lines.map((l, at) => loads(previews, `${at}`, port, l)), full = () => lines.every(({ host }) => !previewRoom(host));
    while (Math.min(...got.map(({ bytes }) => bytes)) < 150_000) { expect(way.now, "somebody gets nothing").toBeLessThan(10_000); await way.step(full); }
    // No more than one full record and what was already there: 400 ms on this line, and the way itself.
    for (let at = 0; at < 8; at++) { expect((await word(way, reader, full)).ms, `${people} loading`).toBeLessThan(480); await way.step(full); }
    // Everybody gets as much.
    expect(Math.max(...got.map(({ bytes }) => bytes)) / Math.min(...got.map(({ bytes }) => bytes))).toBeLessThan(2);
    previews.close();
  }
}, 60_000);

it.skipIf(process.platform === "win32").each(["reads nothing", "reads slowly"])("goes on for everybody beside people whose app %s", async how => {
  const port = await page(ENDLESS), root = mkdtempSync(join(tmpdir(), "zrp-")), way = new SlowWay(400 * 1024, 40), pump = new RelayPump(null), l = line({ way, pump });
  const previews = new HostPreviews(new PreviewShare(root)), full = () => !previewRoom(l.host);
  onTestFinished(() => { previews.close(); rmSync(root, { recursive: true, force: true }); });
  // Enough of them that what is left of each one's window comes to more than the limit.
  const others = Array.from({ length: how === "reads nothing" ? 12 : 1 }, () => {
    let free = 0;
    return line({ way, pump, reads: (bytes, arrive) => { if (how === "reads nothing") return; free = Math.max(free, way.now) + bytes / (20 * 1024) * 1_000; way.at(free, arrive); } });
  });
  const got = loads(previews, "ada", port, l), gets = async (ms: number) => { const from = { at: way.now, bytes: got.bytes }; while (way.now - from.at < ms) await way.step(full); return (got.bytes - from.bytes) / (way.now - from.at); };
  const alone = await gets(3_000);
  for (const { host } of others) for (let at = 0; at < 14; at++) host.write(encodeRemoteFrame({ type: "chat", text: randomBytes(24_000).toString("base64") }));
  // What still fits their windows goes first.
  await gets(others.length * 262_144 / 400);
  expect(await gets(3_000)).toBeGreaterThan(alone * 0.8);
  expect((await word(way, l, full)).ms).toBeLessThan(480);
  expect(others.every(({ host }) => host.writableLength > 100_000)).toBe(true);
}, 60_000);

it("counts every record as the Relay does, in both directions", async () => {
  const l = line(), counted: number[] = [];
  l.pump.carried = bytes => counted.push(bytes);
  l.host.write(encodeRemoteFrame({ type: "chat", text: randomBytes(200_000).toString("base64") }));
  l.app.writeControl(encodeRemoteFrame({ type: "chat", text: "answer" }));
  await vi.waitFor(() => expect(l.heard).toHaveLength(1), { timeout: 10_000 });
  // The app confirms what it read. Nothing else is under way after that.
  await vi.waitFor(() => expect(l.host.onTheWay).toBeLessThan(65_536), { timeout: 10_000 });
  expect([...counted].sort()).toEqual([...l.carried].sort());
  expect(counted.length).toBeGreaterThan(5);
});

it.skipIf(process.platform === "win32")("counts for pages what the Relay counts for them", async () => {
  // Little at a time, as a page of many files comes: the Relay fills each of these up to a larger size.
  const port = await page("let n=0;const t=setInterval(()=>{c.write(require('crypto').randomBytes(2500));if(++n===40){clearInterval(t);c.end()}},15)");
  const root = mkdtempSync(join(tmpdir(), "zrp-")), l = line(), share = new PreviewShare(root), previews = new HostPreviews(share);
  onTestFinished(() => { previews.close(); rmSync(root, { recursive: true, force: true }); });
  const channel = previews.open({ who: () => ({ account: "ada" }), right: async () => ({ refused: () => null }), relayed: true,
    room: () => true, send: parts => l.host.write(encodeRemoteFrame({ type: "preview", parts })) });
  let ended = false;
  l.hears(frame => { if (frame.type === "preview") ended ||= frame.parts.some(part => part.kind === "end"); });
  channel.take([{ kind: "open", id: 1, workspaceId: "00000000-0000-4000-8000-000000000001", port }]);
  await vi.waitFor(() => expect(ended).toBe(true), { timeout: 10_000 });
  share.save();
  const { pages } = JSON.parse(readFileSync(join(root, "relay-day.json"), "utf8")), carried = l.carried.reduce((sum, bytes) => sum + bytes, 0);
  expect(pages.bytes / carried).toBeGreaterThan(0.95);
  expect(pages.bytes / carried).toBeLessThan(1.05);
  // The page's own `open` came without the line here.
  expect(Math.abs(pages.messages - l.carried.length)).toBeLessThan(4);
}, 20_000);
