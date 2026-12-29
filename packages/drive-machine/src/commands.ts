import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { isUtf8 } from "node:buffer";
import type { Entry, Version } from "@zeros/protocol/drive/decide";
import { checkPath, DriveError, explanation, pathKey } from "@zeros/protocol/drive/names";
import { parseLocalCliArgs } from "./cli-parse";
import { lengthWarning } from "./instructions";
import { localStat } from "./folder-io";
import { readSource, digest } from "./blobs";
import type { Folder } from "./folder";
import { inline, type Journal } from "./journal";
import { body, type Connection } from "./connection";

export type DriveArgs = string[] | { command: string; args: Record<string, unknown>; requestId?: string; help?: false };
export interface Caller {
  author?: string;
  workspace: string;
  place?: string;
  chatId?: string;
  workspaceId?: string;
  signal?: AbortSignal;
  assertWrite?(): void;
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
function relative(raw: string, workspace: string) {
  const path = raw.startsWith(workspace + "/") ? raw.slice(workspace.length + 1) : raw;
  return path.replace(/^(?:\.\/)+/, "");
}
function location(raw: string, workspace: string, folder = false) {
  const path = relative(raw, workspace);
  if (folder && ["", ".", ".context/drive"].includes(path)) return "";
  return checkPath(path.replace(/^\.context\/drive\//, ""));
}
function sourceFile(workspace: string, raw: string) {
  const path = relative(raw, workspace);
  return path.startsWith(".context/")
    ? readSource(join(workspace, ".context"), path.slice(".context/".length))
    : readSource(workspace, path);
}
function refusal(reason: string, path: string) {
  if (reason === "rights")
    return pathKey(path) === "agents.md"
      ? "Only a person can change the organization's AGENTS.md."
      : "This machine cannot change that file.";
  return explanation(reason, { files: 100000, bytes: 100000000 });
}
async function deleted(socket: Connection, key: string, signal?: AbortSignal) {
  let after: number | null = 0;
  while (after !== null) {
    signal?.throwIfAborted();
    const page = await socket.request("list", { after, bin: true });
    if (page.type !== "list") throw new DriveError("Cannot read the bin.");
    const row = page.files.find((f) => pathKey(f.path) === key);
    if (row) return row;
    after = page.next;
  }
}
async function history(socket: Connection, file: Entry, number?: number) {
  const reply = await socket.request("history", { fileId: file.file_id, ...(number ? { before: number + 1 } : {}) });
  if (reply.type !== "history") throw new DriveError("Cannot read the history.");
  return reply.versions;
}
export async function command(
  db: Journal,
  folder: Folder,
  socket: Connection | undefined,
  argv: DriveArgs,
  caller: Caller,
  fetch: (path: string) => Promise<void>,
  inspect: (key: string) => Promise<void>,
) {
  const { command, args, requestId, help } = Array.isArray(argv) ? parseLocalCliArgs(argv, true) : argv;
  if ((Array.isArray(argv) && argv[0] !== "drive") || !command?.startsWith("drive.") || help)
    throw new DriveError("Choose a Drive command.");
  const { workspace, chatId, workspaceId, signal } = caller;
  signal?.throwIfAborted();
  if (command === "drive.status") {
    const rows = db.list();
    return {
      pending: db.pending,
      refused: Array.from(folder.refused, ([path, reason]) => ({ path, reason: refusal(reason, path) })),
      beside: rows.filter((r) => r.kind === "beside").map((r) => r.path),
      warning: lengthWarning(rows),
    };
  }
  if (command === "drive.list") {
    const dir = location(String(args.folder ?? "").replace(/\/$/, ""), workspace, true);
    const prefix = dir ? pathKey(dir) + "/" : "";
    const all = db.list(),
      rows = all.filter((f) => pathKey(f.path).startsWith(prefix)),
      page = Number(args.page ?? 1);
    const files = await Promise.all(
      rows.slice((page - 1) * 200, page * 200).map(async (f) => {
        const data = db.cached(pathKey(f.path), f.id);
        const text = data && isUtf8(data) ? data.toString() : undefined;
        const heading = text && (/^#{1,6}[ \t]+(.+)$/m.exec(text)?.[1] ?? text.split("\n", 1)[0]);
        return {
          path: f.path,
          ...describe(f),
          local: !!(await localStat(folder.root, f.path).catch(() => undefined)),
          firstLine: heading?.trim().slice(0, 80),
        };
      }),
    );
    return { files, page, next: page * 200 < rows.length ? page + 1 : undefined, warning: lengthWarning(all) };
  }
  if (command === "drive.search") {
    const terms = String(args.query).toLowerCase().split(/\s+/);
    const matches = (s: string) => terms.every((t) => s.toLowerCase().includes(t));
    const hits: { path: string; line?: number; text?: string }[] = [];
    for (const row of db.list()) {
      if (matches(row.path)) hits.push({ path: row.path });
      if (hits.length === 50) break;
      const text = db.cached(pathKey(row.path), row.id);
      if (text && isUtf8(text))
        for (const [i, line] of text.toString().split("\n").entries()) {
          if (matches(line)) hits.push({ path: row.path, line: i + 1, text: line.slice(0, 240) });
          if (hits.length === 50) return { hits };
        }
    }
    return { hits };
  }
  if (!socket) throw new DriveError("Drive unavailable");
  if (command !== "drive.history" && command !== "drive.get") caller.assertWrite?.();
  const path = location(
    command === "drive.save" ? String(args.as ?? basename(String(args.file))) : String(args.file),
    workspace,
  );
  const key = pathKey(path);
  let row: Entry | undefined = db.head(key);
  if (command === "drive.history" || command === "drive.restore") row ??= await deleted(socket, key, signal);
  if (command === "drive.get") {
    await fetch(path);
    return { path, local: !!(await localStat(folder.root, path)) };
  }
  if (command === "drive.history" && row) return { versions: (await history(socket, row)).map(describe) };
  const saveId = requestId ?? randomUUID();
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(saveId))
    throw new DriveError("Use a random UUID v4 for --request-id.");
  let op: object, data: Buffer | undefined;
  if (command === "drive.add" || command === "drive.save") {
    const source = command === "drive.save" ? args.file : args.source;
    data = source ? await sourceFile(workspace, String(source)) : Buffer.from(String(args.text));
    const sha256 = await digest(data, true);
    if (command === "drive.add" && data.length > inline) throw new DriveError("Add at most 64 KB at once.");
    op = {
      operation: command === "drive.add" ? "add" : "save",
      path,
      sha256,
      ...(data.length > inline ? { bytes: data.length } : body(data)),
      ...(command === "drive.save" ? { base: db.copy(folder.place, key)?.id ?? null, explicit: true } : {}),
    };
  } else if (command === "drive.delete" && row) {
    await inspect(key);
    const copy = db.copy(folder.place, key);
    if (db.latest(folder.place, key) || (copy && copy.id !== row.id) || db.head(key)?.id !== row.id)
      throw new DriveError("This file changed. Use drive get before deleting it.");
    op = { operation: "delete", fileId: row.file_id, base: row.id };
  } else if (command === "drive.restore" && row) {
    const n = Number(args.version);
    if (!Number.isSafeInteger(n) || n <= 0) throw new DriveError("Choose a version number.");
    const version = (await history(socket, row, n)).find((v) => v.number === n);
    if (!version) throw new DriveError("No such version of this file.");
    op = { operation: "restore", versionId: version.id };
  } else throw new DriveError("No such Drive file or command.");
  signal?.throwIfAborted();
  caller.assertWrite?.();
  const reply = await socket.request("save", {
    entries: [{ ...op, saveId, workspaceId, chatId, author: caller.author }],
  });
  if (reply.type !== "answers") throw new DriveError("Drive is busy. Try again.");
  let answer = reply.answers[0];
  if (answer.result === "upload" && answer.upload && data) answer = await socket.upload(answer.upload, data);
  if (answer.result === "refused") throw new DriveError(refusal(answer.code ?? "unavailable", path));
  if (!answer.newest) throw new DriveError("The Drive could not confirm this change.");
  return { path: answer.newest.path, version: answer.newest.number, result: answer.result, requestId: saveId };
}
