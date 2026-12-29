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

type Frame = PreviewHostFrame | { type: "chat"; text: string };
const ROOM = 128 * 1024;

/** A computer and an app over a sealed line that takes so many bytes a second, each with so many milliseconds on the way. */
function line({ bytesPerSecond = Infinity, latencyMs = 0 } = {}) {
  const keys = new RelayKeys(generateDeviceKey().signer, { environment: "dev", roomId: randomToken(16) }), cert = keys.current(Date.now());
  const a = beginRelay(relayContext(cert), Buffer.from(cert.relayKey, "base64url")), b = keys.accept(cert.generation, a.message, Date.now()), id = { streamId: 1n, generation: 1 };
  const carried: number[] = [], heard: Array<{ frame: Frame; bytes: number }> = [], listeners: Array<(frame: Frame) => void> = [];
  const pump = new RelayPump(new RelayPace(0.8));
  let free = performance.now();
  const carry = (packet: Uint8Array, to: () => RelayWire) => {
    free = Math.max(free, performance.now()) + packet.byteLength / bytesPerSecond * 1_000;
    carried.push(packet.byteLength);
    setTimeout(() => to().packet(packet), Math.max(0, free - performance.now()) + latencyMs);
  };
  const host: RelayWire = new RelayWire(pump, id, b.session, { send: packet => carry(packet, () => app), close() {} }, "host", () => {});
  const app: RelayWire = new RelayWire(new RelayPump(null), id, a.finish(b.message), { send: packet => { carried.push(packet.byteLength); setTimeout(() => host.packet(packet), latencyMs); }, close() {} }, "controller",
    bytes => { const frame = decodeRelayFrame(bytes) as Frame; heard.push({ frame, bytes: bytes.length }); for (const listener of listeners) listener(frame); });
  host.stream.admit(); app.stream.admit();
  onTestFinished(() => { host.destroy(); app.destroy(); });
  return { host, app, pump, carried, heard, hears: (listener: (frame: Frame) => void) => listeners.push(listener) };
}

/** A server of another process, that says so to everybody who comes. */
async function page(says: string) {
  const child = spawn(process.execPath, ["-e", `const s=require('net').createServer(c=>{c.on('error',()=>{});${says}}).listen(0,'127.0.0.1',()=>console.log(s.address().port))`], { stdio: ["ignore", "pipe", "inherit"] });
  onTestFinished(() => { child.kill("SIGKILL"); });
  return new Promise<number>(resolve => child.stdout.once("data", (line: Buffer) => resolve(Number(line))));
}

it.skipIf(process.platform === "win32")("keeps a chat's word behind no more of a page than fits the way, on a slow line too", async () => {
  const port = await page(`c.end(require('crypto').randomBytes(${3 * 1024 * 1024}))`), root = mkdtempSync(join(tmpdir(), "zrp-")), l = line({ bytesPerSecond: 400 * 1024, latencyMs: 40 });
  const previews = new HostPreviews(new PreviewShare(root));
  onTestFinished(() => { previews.close(); rmSync(root, { recursive: true, force: true }); });
  const channel = previews.open({ who: () => ({ account: "ada" }), right: async () => ({ refused: () => null }), relayed: true,
    room: () => l.host.onTheWay < ROOM, send: parts => l.host.write(encodeRemoteFrame({ type: "preview", parts })) });
  // An app that reads at once.
  let bytes = 0;
  l.hears(frame => { if (frame.type === "preview") for (const part of frame.parts) if (part.kind === "data") { const size = Buffer.from(part.bytes, "base64").length; bytes += size; channel.take([{ kind: "took", id: part.id, bytes: size }]); } });
  channel.take([1, 2, 3].map(id => ({ kind: "open", id, workspaceId: "00000000-0000-4000-8000-000000000001", port })));
  await vi.waitFor(() => expect(bytes).toBeGreaterThan(400_000), { timeout: 10_000 });
  for (let word = 0; word < 5; word++) {
    const before = l.heard.length, began = performance.now();
    l.host.write(encodeRemoteFrame({ type: "chat", text: `word ${word}` }));
    await vi.waitFor(() => expect(l.heard.slice(before).some(({ frame }) => frame.type === "chat")).toBe(true), { timeout: 5_000, interval: 5 });
    const ahead = l.heard.slice(before, l.heard.findIndex(({ frame }, index) => index >= before && frame.type === "chat")).reduce((sum, { bytes }) => sum + bytes, 0);
    // One frame may have begun just below the limit.
    expect(ahead).toBeLessThanOrEqual(ROOM + 65_481);
    expect(performance.now() - began).toBeLessThan(900);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  expect(l.host.destroyed).toBe(false);
}, 40_000);

it("counts every record as the Relay does, in both directions", async () => {
  const l = line(), counted: number[] = [];
  l.pump.carried = bytes => counted.push(bytes);
  l.host.write(encodeRemoteFrame({ type: "chat", text: randomBytes(200_000).toString("base64") }));
  l.app.writeControl(encodeRemoteFrame({ type: "chat", text: "answer" }));
  await vi.waitFor(() => expect(l.heard).toHaveLength(1));
  // The app confirms what it read. Nothing else is under way after that.
  await vi.waitFor(() => expect(l.host.onTheWay).toBeLessThan(65_536));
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
