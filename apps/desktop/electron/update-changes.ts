// Loads a new version as the parts that changed since the last download.
//
// A release carries a block map beside its zip: the size and checksum of every piece. What an
// earlier zip already holds is copied from it, the rest comes in single ranges, a few at a time.
// electron-updater's own way asks for many ranges in one request, which the release server
// refuses (HTTP 501). Any doubt ends in the whole file, and its checksum is verified either way.

import { createHash } from "node:crypto";
import { createReadStream, readFileSync, renameSync, rmSync } from "node:fs";
import { access, open, readFile, rm, stat, statfs, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync } from "node:zlib";

const AT_ONCE = 4;
/** One request per piece of at most this size, so that a lost connection costs little. */
const PIECE_BYTES = 8 * 1024 * 1024;
/** Loading a short unchanged part between two changed ones is cheaper than another request. */
const JOIN_BYTES = 256 * 1024;
/** From here on the whole file is simpler than its changes. */
const WORTHWHILE = 0.8;
const ATTEMPTS = 3;
const STALLED_MS = 30_000;
const MAP_WAIT_MS = 20_000;

/** The last download in electron-updater's folder, and the pieces it consists of. */
const EARLIER = "update.zip", EARLIER_MAP = "update.zip.blockmap";
/** The pieces of the download in `pending`, which electron-updater empties for each new one. */
const PENDING_MAP = "update.blockmap";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
interface Blocks { readonly checksums: readonly string[]; readonly sizes: readonly number[]; readonly bytes: number }
interface Copy { readonly from: number; readonly at: number; readonly size: number }
interface Load { readonly start: number; end: number }

/** The earlier file is no help, now or later. A failed request says nothing about it. */
class Unusable extends Error {}

export function readBlockMap(data: Uint8Array): Blocks {
  const files = (JSON.parse(gunzipSync(data).toString("utf8")) as { files?: unknown }).files;
  const file = Array.isArray(files) && files.length === 1 ? files[0] as Record<string, unknown> : {};
  const { checksums, sizes, offset } = file;
  if (offset !== 0 || !Array.isArray(checksums) || !Array.isArray(sizes) || !sizes.length || sizes.length !== checksums.length ||
    !checksums.every((checksum) => typeof checksum === "string") || !sizes.every((size) => Number.isSafeInteger(size) && size > 0))
    throw new Unusable("the block map can't be read");
  return { checksums, sizes, bytes: sizes.reduce((sum: number, size: number) => sum + size, 0) };
}

/** What to copy from the earlier file and what to load, in the order of the new one. */
export function planChanges(earlier: Blocks, next: Blocks): { copies: Copy[]; loads: Load[]; bytes: number } {
  const key = (blocks: Blocks, index: number) => `${blocks.checksums[index]}:${blocks.sizes[index]}`;
  const known = new Map<string, number>();
  for (let index = 0, at = 0; index < earlier.sizes.length; at += earlier.sizes[index]!, index += 1) known.set(key(earlier, index), at);
  const pieces: Array<{ from: number; at: number; size: number }> = [], loads: Load[] = [];
  for (let index = 0, at = 0; index < next.sizes.length; at += next.sizes[index]!, index += 1) {
    const size = next.sizes[index]!, from = known.get(key(next, index));
    if (from === undefined) {
      const last = loads.at(-1);
      if (last && at - last.end <= JOIN_BYTES) last.end = at + size;
      else loads.push({ start: at, end: at + size });
      continue;
    }
    const last = pieces.at(-1);
    if (last && last.at + last.size === at && last.from + last.size === from) last.size += size;
    else pieces.push({ from, at, size });
  }
  // What a joined range brings along needs no copy.
  const copies = pieces.filter((piece) => !loads.some((load) => load.start <= piece.at && piece.at < load.end));
  return { copies, loads, bytes: loads.reduce((sum, load) => sum + load.end - load.start, 0) };
}

interface Changes {
  readonly earlierFile: string;
  readonly earlier: Blocks;
  readonly next: Blocks;
  readonly file: string;
  readonly sha512: string;
  /** The address that finally answers; a release link only leads to it, for about an hour. */
  address(): Promise<string>;
  readonly fetch: Fetch;
  onProgress?(transferred: number, total: number): void;
}

/** Writes the new file and returns how much of it had to be loaded. */
export async function loadChanges(options: Changes): Promise<number> {
  const { earlier, next, file } = options;
  const { copies, loads, bytes } = planChanges(earlier, next);
  if (bytes > next.bytes * WORTHWHILE) throw new Error("nearly all of it changed");
  if ((await stat(options.earlierFile)).size !== earlier.bytes) throw new Unusable("the earlier file doesn't match its block map");
  const parts: Load[] = [];
  for (const { start, end } of loads)
    for (let at = start; at < end; at += PIECE_BYTES) parts.push({ start: at, end: Math.min(end, at + PIECE_BYTES) });

  const stop = new AbortController();
  const from = await open(options.earlierFile, "r"), to = await open(file, "w").catch(async (error) => { await from.close(); throw error; });
  let transferred = 0, address: Promise<string> | null = null;
  try {
    await to.truncate(next.bytes);
    const load = async (): Promise<void> => {
      for (let part = parts.shift(); part && !stop.signal.aborted; part = parts.shift()) {
        let at = part.start;
        for (let attempt = 1; at < part.end; attempt += 1) {
          try {
            await loadRange(await (address ??= options.address()), at, part.end, next.bytes, options.fetch, stop.signal, async (chunk) => {
              await write(to, chunk, at);
              at += chunk.byteLength;
              transferred += chunk.byteLength;
              options.onProgress?.(transferred, bytes);
            });
          } catch (error) {
            address = null;
            if (attempt >= ATTEMPTS || stop.signal.aborted) throw error;
            await sleep(attempt * 500);
          }
        }
      }
    };
    const work = [copyAll(from, to, copies, stop.signal), ...Array.from({ length: AT_ONCE }, load)];
    // One that fails stops the others, and the file is closed only once all have ended.
    await Promise.allSettled(work.map((one) => one.catch((error: unknown) => { if (!stop.signal.aborted) stop.abort(error); })));
    stop.signal.throwIfAborted();
  } finally {
    await Promise.all([from.close(), to.close()]);
  }
  if (await checksumOf(file) !== options.sha512) throw new Unusable("the checksum differs");
  return bytes;
}

async function loadRange(address: string, start: number, end: number, size: number, fetch: Fetch, stop: AbortSignal, take: (chunk: Uint8Array) => Promise<void>): Promise<void> {
  const stalled = new AbortController(), ended = AbortSignal.any([stop, stalled.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error("the connection stalled")), STALLED_MS);
  };
  alive();
  try {
    const response = await fetch(address, { headers: { Range: `bytes=${start}-${end - 1}` }, cache: "no-store", signal: ended });
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${start}-${end - 1}/${size}` || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`the server answered a range with HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    // A read that waits for a silent connection doesn't end with the request.
    const given = new Promise<never>((_, reject) => { ended.addEventListener("abort", () => reject(ended.reason), { once: true }); });
    given.catch(() => {});
    try {
      let missing = end - start;
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), given]);
        if (done) break;
        missing -= value.byteLength;
        if (missing < 0) break;
        await take(value);
        alive();
      }
      if (missing !== 0) throw new Error("the server sent another length than asked for");
    } finally {
      void reader.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(timer);
  }
}

async function copyAll(from: FileHandle, to: FileHandle, copies: readonly Copy[], stop: AbortSignal): Promise<void> {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const copy of copies) for (let done = 0; done < copy.size && !stop.aborted;) {
    const { bytesRead } = await from.read(buffer, 0, Math.min(buffer.length, copy.size - done), copy.from + done);
    if (!bytesRead) throw new Unusable("the earlier file ends too soon");
    await write(to, buffer.subarray(0, bytesRead), copy.at + done);
    done += bytesRead;
  }
}

async function write(to: FileHandle, data: Uint8Array, at: number): Promise<void> {
  for (let done = 0; done < data.byteLength;) done += (await to.write(data, done, data.byteLength - done, at + done)).bytesWritten;
}

async function checksumOf(file: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest("base64");
}

/** Keeps the last download for the next one, just before electron-updater empties its folder.
 * Returns the file's own name, or null when there is none or it is the wanted version itself. */
export function keepEarlierDownload(folder: string, wanted: readonly string[]): string | null {
  const pending = join(folder, "pending");
  try {
    const { fileName, sha512 } = JSON.parse(readFileSync(join(pending, "update-info.json"), "utf8")) as Record<string, unknown>;
    if (typeof fileName !== "string" || basename(fileName) !== fileName || typeof sha512 !== "string" || wanted.includes(sha512)) return null;
    renameSync(join(pending, fileName), join(folder, EARLIER));
    rmSync(join(folder, EARLIER_MAP), { force: true });
    try { renameSync(join(pending, PENDING_MAP), join(folder, EARLIER_MAP)); } catch { /* downloaded by a Zeros that didn't keep it */ }
    return fileName;
  } catch {
    return null;
  }
}

interface DownloadOptions {
  readonly sha512?: string;
  readonly onProgress?: (progress: { total: number; transferred: number; delta: number; percent: number; bytesPerSecond: number }) => void;
}
export interface DownloadExecutor {
  download(url: URL, destination: string, options: DownloadOptions): Promise<string>;
}

/** Makes electron-updater's download of a file use the earlier one. The destination lies in
 * `pending`, and the earlier file, when there is one, in the folder above. */
export function loadOnlyChanges(executor: DownloadExecutor, options: {
  readonly fetch: Fetch;
  address(url: string): Promise<string>;
  /** Where the release still has the block map of the earlier file, when Zeros didn't keep it. */
  earlierMapUrl(): string | null;
}): void {
  const whole = executor.download.bind(executor);
  const mapFrom = async (url: string): Promise<Uint8Array> => {
    const response = await options.fetch(url, { cache: "no-store", signal: AbortSignal.timeout(MAP_WAIT_MS) });
    if (!response.ok) throw new Error(`the block map answered with HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };
  executor.download = async (url, destination, request) => {
    const began = Date.now(), pending = dirname(destination), folder = dirname(pending);
    const earlierFile = join(folder, EARLIER), earlierMap = join(folder, EARLIER_MAP);
    const mapUrl = new URL(url);
    mapUrl.pathname += ".blockmap";
    const forget = () => Promise.all([earlierFile, earlierMap].map((file) => rm(file, { force: true })));
    const map = await mapFrom(mapUrl.href).catch((error: unknown) => { console.warn("[updater] no block map:", reason(error)); return null; });
    let loaded: number | null = null;
    if (map && request.sha512 && await access(earlierFile).then(() => true, () => false)) {
      try {
        const next = readBlockMap(map), disk = await statfs(pending);
        if (disk.bavail * disk.bsize < next.bytes * 1.1) throw new Unusable("there is too little room beside the earlier file");
        const earlierUrl = options.earlierMapUrl();
        const earlier = readBlockMap(await readFile(earlierMap).catch((error: unknown) => { if (!earlierUrl) throw error; return mapFrom(earlierUrl); }));
        let reported = 0;
        loaded = await loadChanges({
          earlierFile, earlier, next, file: destination, sha512: request.sha512, fetch: options.fetch, address: () => options.address(url.href),
          onProgress: (transferred, total) => {
            const now = Date.now();
            if (now - reported < 1000 && transferred < total) return;
            reported = now;
            request.onProgress?.({ total, transferred, delta: 0, percent: transferred / total * 100, bytesPerSecond: Math.round(transferred / Math.max(1, now - began) * 1000) });
          },
        });
      } catch (error) {
        console.warn("[updater] loading only the changes didn't work, so the whole file:", reason(error));
        await rm(destination, { force: true });
        if (error instanceof Unusable) await forget();
      }
    }
    if (loaded === null) await whole(url, destination, request);
    const { size } = await stat(destination);
    const megabytes = (bytes: number) => (bytes / 1e6).toFixed(1);
    console.log(`[updater] downloaded ${megabytes(loaded ?? size)} of ${megabytes(size)} MB in ${((Date.now() - began) / 1000).toFixed(1)} s`);
    if (map) await writeFile(join(pending, PENDING_MAP), map).catch(() => { /* the next version is then loaded whole */ });
    await forget();
    return destination;
  };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
