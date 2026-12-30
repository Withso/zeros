import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { PREVIEW_LIMITS, PreviewAppFrameSchema, PreviewHostFrameSchema, type PreviewAppPart, type PreviewHostPart } from "@zeros/protocol/remote-previews";
import { HostPreviews, type PreviewChannel, type PreviewWord } from "../../../src/engine/host/previews";
import { PageLine } from "../page-line";

type Clean = (clean: () => unknown) => void;

/** A server of its own, as somebody's `pnpm dev` is on the other computer. */
export async function serveThere(script: string, after: Clean) {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  after(() => child.kill("SIGKILL"));
  return new Promise<number>(resolve => child.stdout.once("data", (line: Buffer) => resolve(Number(line))));
}

/** Both real ends of a line. Every frame goes through the contract, as it does over the wire. */
export function lineThere(after: Clean, { relayed = false } = {}) {
  const previews = new HostPreviews(), sent: PreviewAppPart[][] = [], heard: PreviewHostPart[][] = [];
  let refused: PreviewWord | null = null, room = true;
  const line = new PageLine({ relayed, room: () => room, send: parts => {
    const frame = JSON.stringify({ type: "preview", parts });
    expect(frame.length).toBeLessThanOrEqual(PREVIEW_LIMITS.frame);
    sent.push(parts);
    setImmediate(() => channel.take(PreviewAppFrameSchema.parse(JSON.parse(frame)).parts));
    return true;
  } });
  const channel: PreviewChannel = previews.open({ who: () => refused ? { reason: refused } : { account: "one" }, right: async () => ({ refused: () => refused }), room: () => true, send: parts => {
    heard.push(parts);
    setImmediate(() => line.take(PreviewHostFrameSchema.parse(JSON.parse(JSON.stringify({ type: "preview", parts }))).parts));
  } });
  after(() => { line.close(); previews.close(); });
  const id = randomUUID();
  return { previews, line, sent, heard, open: (port: number, family?: 4 | 6) => line.connect(id, port, family), allowed: () => line.allowed(id), refuse: (word: PreviewWord | null) => { refused = word; previews.recheck(); }, hold: (on: boolean) => { room = !on; } };
}
