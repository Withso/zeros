import { catalog, findNames } from "./catalog";
import { foldersIn, createItem, renameItem, deleteFolder, downloadFolder, validPath, bounds, prefixFor } from "./tree";
import { chatChanges, undoChange } from "./chat";
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { FILE_DOWNLOAD_MIME_TYPE, FILE_MEDIA_CHUNK_BYTES, fileMediaType } from "@zeros/protocol/file-media";
import { readText, encodeText } from "@zeros/protocol/text-encoding";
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
import { isUtf8 } from "node:buffer";
import { ignored } from "./folder-io";
import { historyPage } from "@zeros/protocol/drive/rules";
import { maxTextBytes } from "@zeros/protocol/drive/merge";
import { searchTerms } from "./commands";
import { driveFolders } from "./folders";
import { explanation, checkPath, Refusal, maxFiles, pathKey } from "@zeros/protocol/drive/names";
import type { Entry, Version } from "@zeros/protocol/drive/decide";
import { openDriveStore, type DriveStore } from "./store";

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
        `SELECT v.save_id AS id,count(*) AS n, d.folder FROM drive_files f ${joinVersion}
    LEFT JOIN drive_deleted_folders d ON d.save_id=v.save_id
    WHERE f.drive_id=? AND f.deleted_at IS NOT NULL GROUP BY v.save_id`,
      )
      .all(drive) as { id: string; n: number; folder: string | null }[];
    const groups = new Map(counts.map((c) => [c.id, c]));
    for (const f of files) {
      const group = f.groupId && groups.get(f.groupId);
      if (!group) continue;
      f.groupCount = group.n;
      if (group.folder) f.groupFolder = group.folder;
    }
  }
  return { files, more: rows.length > limit };
}
function names(drive: string, search: string, skip: number) {
  const terms = pathKey(search).split(/\s+/);
  if (terms.length > 64) return unavailable("invalid");
  const filters = terms.map(() => "instr(f.path_key,?)>0").join(" AND ");
  const rows = openZerosDb()
    .prepare(selectHead + " AND f.deleted_at IS NULL AND " + filters + " ORDER BY f.path_key LIMIT 201 OFFSET ?")
    .all(drive, ...terms, skip) as Row[];
  return { available: true as const, ...pageOf(drive, rows) };
}

// One request owns one slice of work. No search state survives cancellation.
async function searchPage(store: DriveStore, drive: string, query: string, cursor: string) {
  const endTime = performance.now() + 240;
  const { match, terms } = searchTerms(query);
  const files: DriveFile[] = [];
  const next = openZerosDb().prepare(
    selectHead + " AND f.deleted_at IS NULL AND f.path_key>? AND v.bytes<=? ORDER BY f.path_key LIMIT 8",
  );
  const snippet = async (row: Row) => {
    const bytes = await store.search(row).catch(() => null);
    if (!bytes || bytes.includes(0) || !isUtf8(bytes)) return;
    const body = bytes.toString("utf8");
    if (!match(body)) return;
    for (let start = 0, line = 1; start < body.length; line++) {
      const end = body.indexOf("\n", start);
      const value = body.slice(start, end < 0 ? undefined : end);
      if (match(value)) {
        const at = Math.max(0, value.toLowerCase().indexOf(terms[0]) - 70);
        return { ...file(row), line, text: value.slice(at, at + 240) };
      }
      if (end < 0) break;
      start = end + 1;
    }
  };
  do {
    await setImmediate();
    if (openDriveStore() !== store) return unavailable("off");
    const rows = next.all(drive, cursor, maxTextBytes) as Row[];
    const hits = await Promise.all(rows.map(snippet));
    for (const [i, row] of rows.entries()) {
      cursor = row.path_key;
      const hit = hits[i];
      if (hit) files.push(hit);
      if (files.length === 200) return { available: true as const, files, after: cursor };
    }
    if (rows.length < 8) return { available: true as const, files, after: null };
  } while (performance.now() < endTime);
  return { available: true as const, files, after: cursor };
}

async function upload(store: DriveStore, drive: string, folder: string, sources: DriveSource[]) {
  const results: DriveUpload[] = [];
  const pending: { root: string; relative: string; path: string; source: string; options: DriveSource }[] = [];
  const db = openZerosDb();
  const room =
    maxFiles -
    (db
      .prepare("SELECT count(*) FROM drive_files WHERE drive_id=? AND deleted_at IS NULL")
      .pluck()
      .get(drive) as number);
  const exists = db.prepare("SELECT 1 FROM drive_files WHERE drive_id=? AND path_key=? AND deleted_at IS NULL");
  const fresh = new Set<string>();
  let copies = 0;
  async function visit(root: string, relative: string, options: DriveSource) {
    if (ignored(basename(relative))) return;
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
      if (options.keepBoth) copies++;
      else if (!exists.get(drive, pathKey(path))) fresh.add(pathKey(path));
      if (fresh.size + copies > room) throw new Refusal("full", "The Drive is full.");
      pending.push({ root, relative, path, source, options });
    } catch (error) {
      if (error instanceof Refusal && error.code === "full") throw error;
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
  for (const { root, relative, path, source, options } of pending) {
    try {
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
      results.push({ path, source, code: error instanceof Refusal ? error.code : "io" });
    }
  }
  return { results };
}

// Keep alternating native previews warm without retaining the entire history.
interface Stream {
  bytes: Promise<Buffer>;
  size: number;
  timer: NodeJS.Timeout;
}
const cache = new WeakMap<DriveStore, Map<string, Stream>>();
export function clearDriveStream(store: DriveStore) {
  for (const stream of cache.get(store)?.values() ?? []) clearTimeout(stream.timer);
  cache.delete(store);
}
async function range(store: DriveStore, v: Version, params: Record<string, unknown>) {
  const offset = index.parse(params.offset),
    length = z.number().int().min(1).max(FILE_MEDIA_CHUNK_BYTES).parse(params.length);
  if (offset + length > v.bytes) return unavailable("invalid");
  const streams = cache.get(store) ?? new Map<string, Stream>();
  cache.set(store, streams);
  let stream = streams.get(v.id);
  if (stream) {
    streams.delete(v.id);
    stream.timer.refresh();
  } else {
    let size = v.bytes;
    for (const item of streams.values()) size += item.size;
    for (const [id, item] of streams) {
      if (streams.size < 6 && size <= 200_000_000) break;
      clearTimeout(item.timer);
      streams.delete(id);
      size -= item.size;
    }
    const expire = () => streams.delete(v.id);
    stream = { bytes: store.read(v.id), size: v.bytes, timer: setTimeout(expire, 30000).unref() };
    void stream.bytes.catch(() => {
      if (streams.get(v.id) === stream) expire();
    });
  }
  streams.set(v.id, stream);
  const data = await stream.bytes;
  return {
    available: true as const,
    bytes: length,
    base64: data.subarray(offset, offset + length).toString("base64"),
  };
}

export async function handleDrive(op: string, p: Record<string, unknown>, local: boolean): Promise<Result> {
  const result = await runDrive(op, p, local);
  if (!result.available && ["drive.create", "drive.rename", "drive.save"].includes(op)) {
    const reason = explanation(result.reason);
    return {
      ...result,
      message: reason === result.reason ? "Could not make this change. Check the Drive and try again." : reason,
    };
  }
  return result;
}

async function runDrive(op: string, p: Record<string, unknown>, local: boolean): Promise<Result> {
  if (!local) return unavailable("remote");
  const store = openDriveStore();
  if (!store) return unavailable("off");
  const db = openZerosDb();
  try {
    if (op === "drive.drives") return { available: true, drives: catalog().map((item) => item.entry) };
    if (op === "drive.find")
      return {
        available: true,
        ...(await findNames(catalog(), z.string().trim().min(1).max(1024).parse(p.search), driveFolders()!)),
      };
    if (op === "drive.chatChanges") return await chatChanges(store, id.parse(p.chatId), id.optional().parse(p.turnId));
    let drive: string;
    let selected: Version | undefined;
    let targets: { fileId: string; versionId: string }[] = [];
    if (
      [
        "drive.folder",
        "drive.create",
        "drive.rename",
        "drive.save",
        "drive.deleteFolder",
        "drive.downloadFolder",
      ].includes(op) ||
      (p.id !== undefined && ["drive.upload", "drive.bin", "drive.changes", "drive.list"].includes(op))
    ) {
      const key = id.parse(p.id);
      if (key.startsWith("cloud://")) return unavailable("cloud");
      const localDrive = catalog().find((item) => item.projects.includes(key) || item.drive === key);
      if (!localDrive) return unavailable("gone");
      if (localDrive.drive) drive = localDrive.drive;
      else if (op === "drive.folder") return { available: true, folders: [], files: [], after: null };
      else if (op === "drive.bin" || op === "drive.list") return { available: true, files: [], more: false };
      else if (op === "drive.changes") return { available: true, files: [], more: false, next: 0, reset: false };
      else if (op === "drive.create" || op === "drive.upload") {
        if (op === "drive.create")
          validPath(z.string().parse(p.path), z.enum(["file", "folder"]).parse(p.kind) === "folder");
        else z.array(source).min(1).max(maxFiles).parse(p.sources);
        const mac = driveFolders()?.mac;
        if (mac) {
          const root = db.prepare("SELECT root_path FROM repos WHERE canonical_id=?").pluck().get(localDrive.entry.id);
          if (typeof root !== "string" || !(await mac.canBindLocal(root))) return unavailable("organization");
        }
        drive = await store.project(localDrive.entry.id);
      } else return unavailable("gone");
    } else if (["drive.search", "drive.get", "drive.list", "drive.bin", "drive.changes", "drive.upload"].includes(op)) {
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
      const mac = driveFolders()?.mac;
      if (mac && !(await mac.canBindLocal(root))) return unavailable("organization");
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
      if (op === "drive.delete") {
        drive = db
          .prepare("SELECT f.drive_id FROM json_each(?) t JOIN drive_files f ON f.id=t.value LIMIT 1")
          .pluck()
          .get(JSON.stringify(targets.map((t) => t.fileId))) as string;
        if (!drive)
          return {
            available: true,
            count: 0,
            groupId: null,
            skipped: targets.map((t) => ({ fileId: t.fileId, path: "" })),
          };
      } else if (op === "drive.undoDelete") {
        drive = db
          .prepare("SELECT drive_id FROM drive_saves WHERE save_id=?")
          .pluck()
          .get(id.parse(p.groupId)) as string;
      } else {
        const fileId = selected?.file_id ?? id.parse(p.fileId);
        if (!fileId) return unavailable("gone");
        drive = db.prepare("SELECT drive_id FROM drive_files WHERE id=?").pluck().get(fileId) as string;
      }
      if (
        !drive ||
        !db
          .prepare(
            `SELECT 1 FROM drive_projects p JOIN repos r ON r.canonical_id=p.canonical_id WHERE p.drive_id=? AND r.hidden=0 AND r.root_path GLOB '/*'
             AND NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.path=r.root_path AND (w.placement='cloud' OR w.organization_id IS NOT NULL))`,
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
      case "drive.search":
        return await searchPage(
          store,
          drive,
          z.string().trim().min(1).max(1024).parse(p.search),
          z
            .string()
            .max(4096)
            .parse(p.after ?? ""),
        );
      case "drive.list":
      case "drive.bin": {
        const skip = index.max(10000000).parse(p.page ?? 0) * 200;
        const search = z
          .string()
          .max(1024)
          .parse(p.search ?? "")
          .trim();
        if (search && op === "drive.list") return names(drive, search, skip);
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
        const page = historyPage(50);
        const fileId = id.parse(p.fileId);
        const query = db.prepare(
          "SELECT * FROM drive_versions WHERE file_id=? AND number<? ORDER BY number DESC LIMIT 128",
        );
        let cursor = index.parse(p.before ?? Number.MAX_SAFE_INTEGER);
        let before = null;
        while (true) {
          const batch = query.all(fileId, cursor) as Version[];
          for (const v of batch) {
            if (!page.accept(v)) {
              before = cursor;
              break;
            }
            cursor = v.number;
          }
          if (before !== null || batch.length < 128) break;
          await setImmediate();
        }
        const versions = page.rows.map((v) => ({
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
          before,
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
        case "drive.folder": {
          const folder = z.string().parse(p.folder);
          const prefix = prefixFor(folder);
          const after = z
            .string()
            .max(4096)
            .parse(p.after ?? "");
          const dirs = after.startsWith("f:")
            ? []
            : (await foldersIn(folders.finder(drive), folder)).filter((row) => pathKey(row.path) > after.slice(2));
          const page = dirs.slice(0, 500);
          const limit = 500 - page.length;
          const rows =
            dirs.length > 500
              ? []
              : (db
                  .prepare(
                    selectHead +
                      ` AND f.deleted_at IS NULL AND f.path_key>=? AND f.path_key<? AND f.path_key>?
            AND instr(substr(f.path_key,?),'/')=0 ORDER BY f.path_key LIMIT ?`,
                  )
                  .all(
                    drive,
                    ...bounds(prefix),
                    after.startsWith("f:") ? after.slice(2) : "",
                    Array.from(prefix).length + 1,
                    limit + 1,
                  ) as Row[]);
          const files = rows.slice(0, limit).map(file);
          const next =
            dirs.length > 500 || rows.length > limit
              ? files.length
                ? "f:" + rows[limit - 1].path_key
                : "d:" + pathKey(page.at(-1)!.path)
              : null;
          return { available: true, folders: page, files, after: next };
        }
        case "drive.create":
        case "drive.rename": {
          const folder = z.enum(["file", "folder"]).parse(p.kind) === "folder";
          const path = validPath(z.string().parse(p.path), folder);
          if (op === "drive.rename") {
            const name = validPath(z.string().parse(p.name), folder);
            if (name.includes("/")) return unavailable("name");
            return {
              available: true,
              ...(await folders.withFinder(drive, (place) =>
                renameItem(store, place, path, name, folder, id.optional().parse(p.fileId)),
              )),
            };
          }
          const created = await folders.withFinder(drive, (place) => createItem(store, place, path, folder));
          return {
            available: true,
            path,
            ...(created && { file: file(db.prepare(selectHead + " AND f.id=?").get(drive, created.file_id) as Row) }),
          };
        }
        case "drive.save": {
          const base = store.lookup(id.parse(p.base));
          if (!base && !p.path) return unavailable("gone");
          const text = z.string().max(MAX_TEXT_BYTES).parse(p.text);
          const encoding = z.string().optional().parse(p.encoding);
          if (text.includes("\0") || encoding === "unknown") return unavailable("text");
          const encoded = encoding && encoding !== "utf-8" ? encodeText(text, encoding) : { bytes: Buffer.from(text) };
          if ("missing" in encoded) return unavailable("text");
          // An edit based on a tombstoned file revives its identity. Only
          // after retention has dropped the base do we need a fresh file.
          const answer = base
            ? await store.save(
                drive,
                store.head(base.file_id, drive).path,
                encoded.bytes,
                base.id,
                person,
                randomUUID(),
                undefined,
                "explicit",
              )
            : await store.upload(drive, validPath(z.string().parse(p.path), false), encoded.bytes, undefined, true);
          if (answer.result === "refused") return unavailable(answer.code);
          if (!answer.newest) return unavailable("gone");
          return {
            available: true,
            file: file(db.prepare(selectHead + " AND f.id=?").get(drive, answer.newest.file_id) as Row),
            beside: answer.beside?.path,
          };
        }
        case "drive.deleteFolder": {
          const folder = validPath(z.string().parse(p.folder), true);
          return {
            available: true,
            ...(await folders.withFinder(drive, (place, sync) => deleteFolder(store, place, folder, sync))),
          };
        }
        case "drive.downloadFolder": {
          const folder = validPath(z.string().parse(p.folder), true);
          return { available: true, ...(await downloadFolder(store, folders.finder(drive), folder)) };
        }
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
    if (error instanceof Refusal) return unavailable(error.code);
    return unavailable(error instanceof z.ZodError ? "invalid" : "io");
  }
}
