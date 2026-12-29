import { get, type IncomingMessage } from "node:http";
import { get as getSecure } from "node:https";
import { createHash } from "node:crypto";
import { z } from "zod";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unavailable = () => new Error("Host package unavailable");
export type Fetch = (name: string, limit: number) => Promise<Buffer>;

const ask = (url: URL, signal: AbortSignal) => new Promise<IncomingMessage>((done, fail) => {
  (url.protocol === "http:" ? get : getSecure)(url, { agent: false, signal }, done).on("error", fail);
});
const FORWARDS = 5;
/**
 * Where an answer sends a download on. This program keeps the address it was built with, so what lies behind that one can move:
 * from ours to GitHub, there to a repository's new name, and to the server with the file. Whoever answers can only hand out what
 * we signed, so any address will do that is encrypted and takes no name or password.
 */
function forwarded(from: URL, response: IncomingMessage): URL | null {
  if (from.protocol !== "https:" || ![301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) return null;
  const to = URL.parse(response.headers.location ?? "", from.href);
  return to?.protocol === "https:" && to.port === "" && !to.username && !to.password ? to : null;
}
/** A release's maker is known by its signature, so its address needs none of its own. Names are fixed. */
export async function download(feed: URL | number, name: string, limit: number, signal: AbortSignal) {
  let url = typeof feed === "number" ? new URL(`http://127.0.0.1:${feed}/${name}`) : new URL(name, feed);
  let response = await ask(url, signal);
  for (let left = FORWARDS, to; left > 0 && (to = forwarded(url, response)); left--) {
    response.destroy();
    response = await ask(url = to, signal);
  }
  if (response.statusCode !== 200 || response.headers["content-encoding"]) {
    response.destroy();
    throw unavailable();
  }
  const data = Buffer.allocUnsafe(limit);
  let size = 0;
  for await (const chunk of response) {
    if (size + chunk.length > limit) throw unavailable();
    size += chunk.copy(data, size);
  }
  return data.subarray(0, size);
}

/**
 * A released build's packages: one list for each system, which names its newest version, and every file under its own
 * digest. So whoever loads during a release gets one version or the other, never a mix. The list needs no check here:
 * each record it leads to is signed by itself.
 */
export async function listing(feed: URL, signal: AbortSignal): Promise<Fetch> {
  const text = (await download(feed, `zeros-${process.platform}-${process.arch}`, 32 * 1024, signal)).toString();
  const files = new Map<string, z.infer<typeof listed>>();
  for (const line of text.split("\n").slice(1)) {
    const [digest, bytes, name, ...rest] = line.split(" ");
    const file = listed.safeParse({ digest, bytes: Number(bytes) });
    if (rest.length || !name || !file.success) break;
    files.set(name, file.data);
  }
  return async (name, limit) => {
    const file = files.get(name);
    if (!file || file.bytes > limit) throw unavailable();
    const data = await download(feed, file.digest, file.bytes, signal);
    if (data.length !== file.bytes || digest(data) !== file.digest) throw unavailable();
    return data;
  };
}
const listed = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.int().positive().max(512 * 1024 * 1024) });
