import { chatChanges, undoChange } from "./chat";
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { FILE_DOWNLOAD_MIME_TYPE, FILE_MEDIA_CHUNK_BYTES, fileMediaType } from "@zeros/protocol/file-media";
import { readText } from "@zeros/protocol/text-encoding";
import type {
  DriveOperations,
  DriveReply,
  DriveFile,
  DriveSource,
  DriveUpload,
  DriveUnavailable,
} from "../../shared/drive";
import { openZerosDb } from "../db/database";
import { projectForRoot } from "../db/projects";
import { getWorkspaceByPath } from "../git/state";
import { MAX_TEXT_BYTES } from "../files/read-file";
import { readSource } from "./blobs";
import { searchTerms, text } from "./commands";
import { driveFolders } from "./folders";
import { checkPath, Refusal, maxFiles } from "./names";
import { openDriveStore, type DriveStore, type Entry, type Version } from "./store";

const person = { who: "person" } as const;
const id = z.string().min(1).max(128);
const index = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const source = z.object({
  source: z.string().min(1),
  replace: id.optional(),
  keepBoth: z.boolean().optional(),
});
const headColumns =
  "SELECT v.*,f.path,f.path_key,f.change AS path_change,f.deleted_at,(SELECT count(*) FROM drive_versions a WHERE a.file_id=f.id) AS versions";
const joinVersion = "JOIN drive_versions v ON v.id=f.newest_id";
const selectHead = `${headColumns} FROM drive_files f ${joinVersion} WHERE f.drive_id=?`;
type Row = Entry & { versions: number; path_key: string; path_change: number };
type Result = DriveReply<DriveOperations[keyof DriveOperations][1]>;
function unavailable(reason: DriveUnavailable["reason"]): DriveUnavailable {
  return { available: false, reason };
}
function change(v: Version) {
  return {
    versionId: v.id,
    bytes: v.bytes,
    when: v.created_at,
    who: v.author ?? v.who,
    chatId: v.chat_id,
  };
}
function file(row: Row): DriveFile {
  return {
    ...change(row),
    fileId: row.file_id,
    path: row.path,
    versions: row.versions,
    ...(row.deleted_at !== null && {
      groupId: row.save_id,
      until: row.deleted_at + 30 * 86400000,
    }),
  };
}
function pageOf(drive: string, rows: Row[], limit = 200) {
  const files = rows.slice(0, limit).map(file);
  if (files.some((f) => f.groupId)) {
    const counts = openZerosDb()
      .prepare(
        `SELECT v.save_id AS id,count(*) AS n FROM drive_files f ${joinVersion}
    WHERE f.drive_id=? AND f.deleted_at IS NOT NULL GROUP BY v.save_id`,
      )
      .all(drive) as { id: string; n: number }[];
    const groups = new Map(counts.map((c) => [c.id, c.n]));
    for (const f of files) if (f.groupId) f.groupCount = groups.get(f.groupId);
  }
  return { files, more: rows.length > limit };
}
async function searchPage(store: DriveStore, drive: string, query: string, skip: number) {
  const { match, terms } = searchTerms(query);
  const files: DriveFile[] = [];
  const next = openZerosDb().prepare(
    selectHead + " AND f.deleted_at IS NULL AND f.path_key>? ORDER BY f.path_key LIMIT 64",
  );
  let cursor = "";
  for (;;) {
    await setImmediate();
    if (openDriveStore() !== store) return unavailable("off");
    const rows = next.all(drive, cursor) as Row[];
    for (const row of rows) {
      let hit: DriveFile | undefined;
      if (match(row.path)) hit = file(row);
      else {
        const body = await text(store, row).catch(() => undefined);
        if (!body) continue;
        for (let start = 0, line = 1; start < body.length; line++) {
          const end = body.indexOf("\n", start);
          const value = body.slice(start, end < 0 ? undefined : end);
          if (match(value)) {
            const at = Math.max(0, value.toLowerCase().indexOf(terms[0]) - 70);
            hit = { ...file(row), line, text: value.slice(at, at + 240) };
            break;
          }
          if (end < 0) break;
          start = end + 1;
        }
      }
      if (!hit || skip-- > 0) continue;
      if (files.length === 200) return { available: true as const, files, more: true };
      files.push(hit);
    }
    if (rows.length < 64) return { available: true as const, files, more: false };
    cursor = rows.at(-1)!.path_key;
  }
}

async function upload(store: DriveStore, drive: string, folder: string, sources: DriveSource[]) {
  const results: DriveUpload[] = [];
  async function visit(root: string, relative: string, options: DriveSource) {
    const source = join(root, relative);
    const path = folder ? folder + "/" + relative : relative;
    try {
      if (openDriveStore() !== store) throw Error();
      checkPath(path);
      const info = await lstat(source);
      if (info.isDirectory()) {
        for (const child of await readdir(source)) await visit(root, relative + "/" + child, { source });
        return;
      }
      if (!info.isFile()) throw new Refusal("name", "Choose a regular file.");
      const bytes = await readSource(root, relative);
      if (openDriveStore() !== store) throw Error();
      const answer = await store.upload(drive, path, bytes, options.replace, options.keepBoth);
      const head = answer.newest;
      results.push({
        path: head?.path ?? path,
        source,
        ...(answer.result === "refused" && { code: answer.code }),
        ...(head && { versionId: head.id }),
      });
    } catch (error) {
      results.push({
        path,
        source,
        code: error instanceof Refusal ? error.code : "io",
      });
    }
  }
  for (const item of sources) {
    if (!isAbsolute(item.source) || !basename(item.source) || (item.keepBoth && item.replace)) {
      results.push({
        source: item.source,
        path: basename(item.source),
        code: "invalid",
      });
      continue;
    }
    await visit(dirname(item.source), basename(item.source), item);
  }
  return { results };
}

// A native download makes many bounded reads. Verify the immutable blob once,
// keeping at most one stream per database while the native reader is active.
const cache = new WeakMap<DriveStore, { id: string; bytes: Promise<Buffer>; timer: NodeJS.Timeout }>();
export function clearDriveStream(store: DriveStore) {
  clearTimeout(cache.get(store)?.timer);
  cache.delete(store);
}
async function range(store: DriveStore, v: Version, params: Record<string, unknown>) {
  const offset = index.parse(params.offset),
    length = z.number().int().min(1).max(FILE_MEDIA_CHUNK_BYTES).parse(params.length);
  if (offset + length > v.bytes) return unavailable("invalid");
  let stream = cache.get(store);
  if (stream?.id !== v.id) {
    clearDriveStream(store);
    stream = {
      id: v.id,
      bytes: store.read(v.id),
      timer: setTimeout(() => clearDriveStream(store), 30000).unref(),
    };
    cache.set(store, stream);
  } else stream.timer.refresh();
  const data = await stream.bytes;
  return {
    available: true as const,
    bytes: length,
    base64: data.subarray(offset, offset + length).toString("base64"),
  };
}

export async function handleDrive(op: string, p: Record<string, unknown>, local: boolean): Promise<Result> {
  if (!local) return unavailable("remote");
  const store = openDriveStore();
  if (!store) return unavailable("off");
  const db = openZerosDb();
  try {
    if (op === "drive.chatChanges") {
      const from = index.parse(p.from),
        to = index.parse(p.to);
      if (from > to) return unavailable("invalid");
      return await chatChanges(store, id.parse(p.chatId), from, to);
    }
    let drive: string;
    let selected: Version | undefined;
    let targets: { fileId: string; versionId: string }[] = [];
    if (["drive.get", "drive.list", "drive.bin", "drive.changes", "drive.upload"].includes(op)) {
      const root = z.string().parse(p.repoRoot);
      if (root.startsWith("cloud://")) return unavailable("cloud");
      if (!isAbsolute(root)) return unavailable("remote");
      const ws = getWorkspaceByPath(root);
      if (ws?.placement === "cloud") return unavailable("cloud");
      if (ws?.organizationId) return unavailable("organization");
      const project = projectForRoot(root);
      if (!project) return unavailable("gone");
      if (
        db
          .prepare(
            "SELECT 1 FROM drives d JOIN drive_projects p ON p.drive_id=d.id WHERE p.canonical_id=? AND d.organization_id IS NOT NULL",
          )
          .get(project.canonicalId)
      )
        return unavailable("organization");
      drive = await store.project(project.canonicalId);
    } else {
      if (op === "drive.delete")
        targets = z
          .array(z.object({ fileId: id, versionId: id }))
          .min(1)
          .max(maxFiles)
          .parse(p.files);
      if (
        ["drive.read", "drive.readRange", "drive.restore"].includes(op) ||
        (op === "drive.export" && p.versionId !== undefined)
      ) {
        selected = store.lookup(id.parse(p.versionId));
        if (!selected) return unavailable("gone");
      }
      if (op === "drive.undoDelete") {
        drive = db
          .prepare("SELECT drive_id FROM drive_saves WHERE save_id=?")
          .pluck()
          .get(id.parse(p.groupId)) as string;
      } else {
        const fileId = targets[0]?.fileId ?? selected?.file_id ?? id.parse(p.fileId);
        if (!fileId) return unavailable("gone");
        drive = db.prepare("SELECT drive_id FROM drive_files WHERE id=?").pluck().get(fileId) as string;
      }
      if (
        !drive ||
        !db
          .prepare(
            "SELECT 1 FROM drive_projects p JOIN repos r ON r.canonical_id=p.canonical_id WHERE p.drive_id=? AND r.hidden=0",
          )
          .get(drive)
      )
        return unavailable("gone");
    }
    const info = store.details(drive);
    if (!info) return unavailable("gone");
    if (info.organization_id !== null) return unavailable("organization");
    const folders = driveFolders();
    if (!folders) return unavailable("off");
    switch (op) {
      case "drive.get": {
        const files = db
          .prepare("SELECT count(*) FROM drive_files WHERE drive_id=? AND deleted_at IS NULL")
          .pluck()
          .get(drive) as number;
        return {
          available: true,
          id: drive,
          name: info.name,
          finder: folders.windowFolder(drive),
          files,
          counter: info.counter,
          ...store.sizes({ drive }),
        };
      }
      case "drive.list":
      case "drive.bin": {
        const skip = index.max(10000000).parse(p.page ?? 0) * 200;
        const search = z
          .string()
          .max(1024)
          .parse(p.search ?? "")
          .trim();
        if (search && op === "drive.list") return await searchPage(store, drive, search, skip);
        const live = op === "drive.list";
        const pins = "('memory.md','agents.md')";
        const filter = live ? `f.deleted_at IS NULL AND f.path_key NOT IN ${pins}` : "f.deleted_at IS NOT NULL";
        // Skip along the change index before joining any versions.
        const rows = db
          .prepare(
            `WITH page AS MATERIALIZED (
          SELECT f.* FROM drive_files f INDEXED BY drive_changes WHERE f.drive_id=? AND ${filter}
          ORDER BY f.change DESC LIMIT 201 OFFSET ?
        ) ${headColumns} FROM page f ${joinVersion} ORDER BY f.change DESC`,
          )
          .all(drive, skip) as Row[];
        const pinned =
          live && skip === 0
            ? (
                db
                  .prepare(selectHead + ` AND f.deleted_at IS NULL AND f.path_key IN ${pins} ORDER BY f.path_key DESC`)
                  .all(drive) as Row[]
              ).map(file)
            : undefined;
        return { available: true, ...pageOf(drive, rows), ...(pinned && { pinned }) };
      }
      case "drive.changes": {
        const since = index.parse(p.since);
        const reset = since < info.forgotten || since > info.counter;
        const rows = reset
          ? []
          : (db.prepare(selectHead + " AND f.change>? ORDER BY f.change LIMIT 201").all(drive, since) as Row[]);
        return {
          available: true,
          ...pageOf(drive, rows),
          reset,
          next: rows.length > 200 ? rows[199].path_change : info.counter,
        };
      }
      case "drive.history": {
        const rows = db
          .prepare("SELECT * FROM drive_versions WHERE file_id=? AND number<? ORDER BY number DESC LIMIT 51")
          .all(id.parse(p.fileId), index.parse(p.before ?? Number.MAX_SAFE_INTEGER)) as Version[];
        const versions = rows.slice(0, 50).map((v) => ({
          ...change(v),
          kind: v.kind,
          number: v.number,
          ...(v.kind === "added" && {
            contributors: store.contributors(v).map((c) => ({
              who: c.who,
              chatId: c.chat,
              bytes: c.additions.reduce((n, a) => n + a.bytes, 0),
            })),
          }),
        }));
        return {
          available: true,
          versions,
          before: rows.length > 50 ? rows[49].number : null,
        };
      }
      case "drive.readRange":
      case "drive.read":
      case "drive.export": {
        const head = store.head(selected?.file_id ?? id.parse(p.fileId), drive);
        const v = selected ?? head;
        if (op === "drive.readRange") return await range(store, v, p);
        const type = fileMediaType(head.path);
        const stream = {
          available: true as const,
          path: head.path,
          bytes: v.bytes,
          versionId: v.id,
          media: {
            mimeType: type?.mimeType ?? FILE_DOWNLOAD_MIME_TYPE,
            version: String(v.change),
          },
        };
        if (op === "drive.export") return stream;
        if (type)
          return {
            ...stream,
            kind: type.kind === "document" ? "binary" : type.kind,
          };
        if (v.bytes > MAX_TEXT_BYTES) return { ...stream, kind: "too-large" };
        const decoded = readText(await store.read(v.id));
        return decoded ? { ...stream, kind: "text", ...decoded } : { ...stream, kind: "binary" };
      }
    }
    try {
      switch (op) {
        case "drive.upload":
          return {
            available: true,
            ...(await upload(
              store,
              drive,
              z.string().parse(p.folder ?? ""),
              z.array(source).max(maxFiles).parse(p.sources),
            )),
          };
        case "drive.delete":
          return {
            available: true,
            ...(await store.deleteSelection(
              drive,
              targets.map((t) => ({ file: t.fileId, base: t.versionId })),
              person,
            )),
          };
        case "drive.undoDelete":
          return {
            available: true,
            ...(await store.undoDetails(drive, 1, Number.MAX_SAFE_INTEGER, person, id.parse(p.groupId))),
          };
        case "drive.undoChange":
          return await undoChange(
            store,
            drive,
            store.head(id.parse(p.fileId), drive),
            id.nullable().parse(p.before),
            id.parse(p.after),
          );
        case "drive.restore": {
          if (!selected) return unavailable("gone");
          const answer = await store.restore(drive, selected.id, person, randomUUID());
          if (answer.result === "refused") return unavailable(answer.code);
          const row = db.prepare(selectHead + " AND f.id=?").get(drive, selected.file_id) as Row;
          return { available: true, file: file(row) };
        }
        default:
          return unavailable("invalid");
      }
    } finally {
      if (store.details(drive)?.counter !== info.counter) folders.publishWindowChanges(drive);
    }
  } catch (error) {
    return unavailable(error instanceof Refusal ? error.code : error instanceof z.ZodError ? "invalid" : "io");
  }
}
