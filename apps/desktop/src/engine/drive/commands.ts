import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { isUtf8 } from "node:buffer";
import { LocalOrchestrationError, type LocalCommand } from "@zeros/protocol/local-orchestration";
import { readSource, digest } from "./blobs";
import { absent, publish, relativeDrive, type Place } from "./folder-io";
import { lengthWarning } from "./instructions";
import { checkPath, DriveError, pathKey, Refusal } from "./names";
import type { Answer, DriveStore, Entry, Version, Writer } from "./store";

export type DriveCommand = Extract<LocalCommand, `drive.${string}`>;
interface Call {
  place: Place;
  workspace: string;
  writer: Writer;
  store: DriveStore;
  refused: { path: string; reason: string }[];
  active: () => void;
  signal?: AbortSignal;
}

function describe(v: Version) {
  return {
    version: v.number,
    bytes: v.bytes,
    who: v.author ?? v.who,
    chat: v.chat_id,
    when: v.created_at,
    kind: v.kind,
  };
}
function accepted(answer: Answer) {
  if (answer.result === "refused") throw new Refusal(answer.code, "Drive refused this file (" + answer.code + ").");
  if (!answer.newest) throw new DriveError("This version is no longer available.");
  return answer.newest;
}
function name(raw: string) {
  const path = checkPath(raw);
  if (path.split("/").length > 17) throw new DriveError("Choose a file within 16 folders.");
  return path;
}
async function localStat(root: string, path: string) {
  let parent = root;
  const parts = path.split("/");
  try {
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) throw new DriveError("Choose a folder without links.");
      if (
        await lstat(join(parent, ".git")).catch((error) => {
          if (!absent(error)) throw error;
        })
      )
        throw new DriveError("This folder belongs to another repository.");
    }
    const stat = await lstat(join(root, path));
    if (!stat.isFile() || stat.nlink !== 1) throw new DriveError("Choose a regular file without links.");
    return stat;
  } catch (error) {
    if (!absent(error)) throw error;
  }
}
async function text(store: DriveStore, row: Entry) {
  const bytes = await store.read(row.id);
  return !bytes.includes(0) && isUtf8(bytes) ? bytes.toString("utf8") : undefined;
}
async function search(store: DriveStore, rows: Entry[], query: string, signal?: AbortSignal) {
  const hits: { path: string; line?: number; text?: string }[] = [];
  const terms = query.toLowerCase().split(/\s+/);
  const match = (value: string) => {
    const lower = value.toLowerCase();
    return terms.every((term) => lower.includes(term));
  };
  for (const row of rows) {
    signal?.throwIfAborted();
    if (match(row.path)) hits.push({ path: row.path });
    if (hits.length === 50) break;
    const body = await text(store, row);
    if (!body) continue;
    let start = 0,
      line = 1;
    while (start < body.length) {
      const end = body.indexOf("\n", start);
      const value = body.slice(start, end < 0 ? undefined : end);
      if (match(value)) {
        const at = Math.max(0, value.toLowerCase().indexOf(terms[0]) - 70);
        hits.push({ path: row.path, line, text: value.slice(at, at + 240) });
        if (hits.length === 50) return { hits };
      }
      if (end < 0) break;
      start = end + 1;
      line++;
    }
  }
  return { hits };
}
async function listing(call: Call, folder: string | undefined, page: number) {
  const { store, place } = call;
  const all = store.list(place.drive);
  const prefix = folder ? pathKey(name(folder.replace(/\/$/, ""))) + "/" : "";
  const rows = prefix ? all.filter((row) => pathKey(row.path).startsWith(prefix)) : all;
  const files = [];
  for (const row of rows.slice((page - 1) * 200, page * 200)) {
    call.signal?.throwIfAborted();
    const body = await text(store, row);
    const heading = body && (/^#{1,6}[ \t]+(.+)$/m.exec(body)?.[1] ?? body.split("\n", 1)[0]);
    files.push({
      path: row.path,
      ...describe(row),
      local: !!(await localStat(place.root, row.path).catch(() => undefined)),
      firstLine: heading?.trim().slice(0, 80),
    });
  }
  return { files, page, next: page * 200 < rows.length ? page + 1 : undefined, warning: lengthWarning(all) };
}

// A get is the one explicit exception to the active-turn replacement rule.
// Pin the exact bytes we took in, then let publish reject any intervening edit.
async function fetchCopy(call: Call, entry: Entry) {
  const { place, writer, store, active } = call;
  const { drive, root, key } = place;
  const path = entry.path;
  const stat = await localStat(root, path);
  let hash: string | undefined;
  if (stat) {
    const data = await readSource(root, path);
    hash = await digest(data);
    const base = store.copy(key, entry.file_id)?.version_id;
    if (hash !== entry.sha256 && (!base || hash !== (await digest(await store.read(base))))) {
      active();
      accepted(
        await store.save(drive, path, data, base ?? null, writer, randomUUID(), {
          place: key,
          path,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
        }),
      );
    }
  }
  const latest = store.byPath(drive, path);
  if (!latest) throw new DriveError("This file was moved or deleted.");
  const replaced = !!stat && hash !== latest.sha256;
  const data = hash === latest.sha256 ? undefined : await store.read(latest.id);
  active();
  const final = data ? await publish(root, path, data, stat, () => true) : stat;
  if (!final) throw new DriveError("Could not publish the file.");
  store.recordCopy(key, latest.id, final.mtimeMs, path, final.ctimeMs);
  return { path, version: latest.number, replaced };
}

export async function runDriveCommand(call: Call, command: DriveCommand, args: Record<string, unknown>) {
  const { place, store, writer, refused, active } = call;
  const { drive } = place;
  if (command === "drive.list") return listing(call, args.folder as string | undefined, Number(args.page ?? 1));
  if (command === "drive.search") return search(store, store.list(drive), String(args.query), call.signal);
  if (command === "drive.status") {
    const rows = store.list(drive);
    return {
      refused,
      beside: rows.filter((row) => row.kind === "beside").map((row) => row.path),
      warning: lengthWarning(rows),
    };
  }
  const raw = String(args.file);
  if (command === "drive.save") {
    const inside = raw.startsWith(relativeDrive + "/");
    const context = raw.startsWith(".context/");
    const root = inside ? place.root : context ? join(call.workspace, ".context") : call.workspace;
    const source = inside ? raw.slice(relativeDrive.length + 1) : context ? raw.slice(".context/".length) : raw;
    name(source);
    const path = name(String(args.as ?? (inside ? source : basename(source))));
    const stat = await localStat(root, source);
    if (!stat) throw new DriveError("The workspace file is missing.");
    const bytes = await readSource(root, source);
    const existing = store.byPath(drive, path);
    const base = existing ? store.copy(place.key, existing.file_id)?.version_id : null;
    active();
    // Saving the existing workspace copy must pin its version in the same
    // transaction. A delete before the next poll would otherwise revive it.
    const receipt =
      inside && source === path ? { place: place.key, path, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } : undefined;
    const saved = await store.save(drive, path, bytes, base ?? null, writer, randomUUID(), receipt);
    const result = accepted(saved);
    return { path: result.path, version: result.number, result: saved.result };
  }
  const path = name(raw);
  const current = store.byPath(drive, path);
  const row =
    current ??
    (command === "drive.history" || command === "drive.restore"
      ? store
          .list(drive, true)
          .filter((file) => pathKey(file.path) === pathKey(path))
          .sort((a, b) => b.change - a.change)[0]
      : undefined);
  if (!row) throw new LocalOrchestrationError("NOT_FOUND", "No such Drive file.");
  if (command === "drive.get") return fetchCopy(call, row);
  if (command === "drive.delete") {
    active();
    const result = await store.delete(drive, row.file_id, row.id, writer, randomUUID());
    accepted(result);
    return { path: row.path, result: result.result };
  }
  const history = store.history(row.file_id);
  if (command === "drive.history") return { path: row.path, versions: history.map(describe) };
  const version = history.find((v) => String(v.number) === args.version);
  if (!version) throw new LocalOrchestrationError("NOT_FOUND", "No such version of this file.");
  active();
  const restored = accepted(await store.restore(drive, version.id, writer, randomUUID()));
  return { path: restored.path, version: restored.number };
}
