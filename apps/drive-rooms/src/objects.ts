import { checkContent, Refusal } from "@zeros/protocol/drive/names";
import type { Content } from "@zeros/protocol/drive/decide";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { verify, type Ticket } from "./ticket";
import type { Room } from "./index";

export const inline = 65536;
const key = (drive: string, info: Content) => drive + "/" + info.sha256;
function matches(object: R2Object | null, info: Content) {
  const checksum = object?.checksums.sha256;
  return object?.size === info.bytes && checksum && bytesToHex(new Uint8Array(checksum)) === info.sha256;
}

export async function create(bucket: R2Bucket, name: string, info: Content, data: ReadableStream | Uint8Array) {
  const result = await bucket.put(name, data, {
    sha256: info.sha256,
    onlyIf: new Headers({ "If-None-Match": "*" }),
  });
  if (!matches(result ?? (await bucket.head(name)), info)) throw Error("object");
}

export const maxPack = 2 * 1024 * 1024;
export type Packed = { key: string; size: number; offset: number; fragment: number };

function checked(data: Uint8Array, info: Content) {
  if (data.length !== info.bytes || bytesToHex(sha256(data)) !== info.sha256) throw Error("object");
  return data;
}

export async function verified(bucket: R2Bucket, name: string, info: Content, offset?: number) {
  if (!info.bytes) return checked(new Uint8Array(), info);
  const object = await bucket.get(name, offset === undefined ? {} : { range: { offset, length: info.bytes } });
  if (!object || !("body" in object) || (offset === undefined && object.size !== info.bytes)) throw Error("object");
  return checked(new Uint8Array(await object.arrayBuffer()), info);
}

// Resolve one pack at a time and retain only the requested slices.
// File order on the wire can be completely different from pack order.
type Text = Content & { text?: string };
export class PageReader {
  private packs = new Map<string, { file: Text; ref: Packed }[]>();
  private decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  add(file: Text, read: () => Uint8Array) {
    try {
      file.text = this.decoder.decode(read());
    } catch (e) {
      if (!(e instanceof NeedObject) || !e.packed) throw e;
      const ref = e.packed;
      const group = this.packs.get(ref.key) ?? [];
      group.push({ file, ref });
      this.packs.set(ref.key, group);
    }
  }
  async fill(bucket: R2Bucket | undefined, drive: string) {
    for (const [key, group] of this.packs) {
      if (!bucket) throw Error("object");
      const name = drive + "/" + key;
      const { file, ref } = group[0];
      if (group.length === 1) {
        file.text = this.decoder.decode(await verified(bucket, name, file, ref.offset));
        continue;
      }
      const data = await verified(bucket, name, { bytes: ref.size, sha256: key.slice("packs/".length) });
      for (const { file, ref } of group) {
        file.text = this.decoder.decode(checked(data.subarray(ref.offset, ref.offset + file.bytes), file));
      }
    }
  }
}

// The transaction stops before changing a head or its charge. After I/O
// prepare runs again, so concurrent edits can change the decision.
export class NeedObject {
  constructor(
    readonly info: Content,
    readonly output?: Uint8Array,
    readonly packed?: Packed,
  ) {}
}
export class Objects {
  private loaded = new Map<string, Uint8Array>();
  read(info: Content, packed?: Packed) {
    const data = this.loaded.get(info.sha256);
    if (!data) throw new NeedObject(info, undefined, packed);
    return data;
  }
  ensure(info: Content, bytes: Uint8Array) {
    if (!this.loaded.has(info.sha256)) throw new NeedObject(info, bytes);
  }
  async fetch(bucket: R2Bucket, drive: string, { info, output, packed }: NeedObject) {
    if (this.loaded.size >= 8 || info.bytes > 2_000_000) throw Error("retry");
    const name = key(drive, info);
    if (output) {
      await create(bucket, name, info, output);
      this.loaded.set(info.sha256, output);
    } else {
      const data = await verified(bucket, packed ? drive + "/" + packed.key : name, info, packed?.offset);
      this.loaded.set(info.sha256, data);
    }
  }
}

async function upload(bucket: R2Bucket, drive: string, info: Content, body: ReadableStream) {
  const name = key(drive, info);
  const prior = await bucket.head(name);
  if (prior) {
    if (!matches(prior, info)) throw Error("object");
    return;
  }
  // R2 needs a known length. Preserve backpressure and scan across
  // arbitrary network chunk boundaries without buffering the whole file.
  const stream = new FixedLengthStream(info.bytes);
  let tail = new Uint8Array();
  const scan = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const window = new Uint8Array(tail.length + chunk.length);
      window.set(tail);
      window.set(chunk, tail.length);
      checkContent(window);
      tail = window.slice(-512);
      controller.enqueue(chunk);
    },
  });
  await Promise.all([body.pipeThrough(scan).pipeTo(stream.writable), create(bucket, name, info, stream.readable)]);
}

function parseRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return;
  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (offset <= end) return { offset, length: end - offset + 1 };
}
const missing = () => new Response(null, { status: 404 });
const retry = () => new Response(null, { status: 503, headers: { "Retry-After": "1" } });
async function download(
  request: Request,
  room: DurableObjectStub<Room>,
  bucket: R2Bucket,
  drive: string,
  ticket: Ticket,
  id: string,
) {
  const info = await room.download(ticket, id);
  if (!info) return missing();
  const header = request.headers.get("Range");
  const range = header === null ? undefined : parseRange(header, info.bytes);
  if (header !== null && !range)
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": "bytes */" + info.bytes },
    });
  const object = await bucket.get(key(drive, info), { range });
  if (!object || !("body" in object) || !matches(object, info)) return retry();
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
    "Content-Length": String(range?.length ?? info.bytes),
  });
  if (range) headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${info.bytes}`);
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
export async function transfer(
  request: Request,
  env: {
    ROOMS: DurableObjectNamespace<Room>;
    FILES?: R2Bucket;
    TICKET_KEY?: string;
  },
) {
  const path = /^\/([\w-]+)\/(upload|content)\/([\w:-]{1,128})$/.exec(new URL(request.url).pathname);
  if (!path || !env.FILES) return missing();
  const [, drive, action, id] = path;
  const ticket = verify(
    env.TICKET_KEY,
    request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
    drive,
    Date.now(),
  );
  if (!ticket) return missing();
  const room = env.ROOMS.getByName(drive);
  try {
    if (action === "content" && request.method === "GET")
      return await download(request, room, env.FILES, drive, ticket, id);
    if (action !== "upload" || request.method !== "PUT" || !ticket.write || !request.body) return missing();
    const info = await room.claim(ticket, id);
    if (!info) return missing();
    try {
      if (request.headers.get("Content-Length") !== String(info.bytes)) return new Response(null, { status: 400 });
      await upload(env.FILES, drive, info, request.body);
      const answer = await room.finish(ticket, id, info.attempt);
      return answer ? Response.json(answer) : missing();
    } finally {
      await room.release(info.attempt, info.sha256);
    }
  } catch (e) {
    if (e instanceof Refusal) return Response.json({ result: "refused", code: e.code }, { status: 422 });
    return retry();
  }
}
