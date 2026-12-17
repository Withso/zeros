import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { mcpSecretForms } from "./mcp-secret-forms";

/** What Customize shows for one server: its latest start failure, with the
 * output lines before it, and the tail of its output. The Mac engine keeps
 * This computer's servers; a cloud worker keeps its own, per person (U11). */
export interface McpServerLogEntry {
  name: string;
  failure?: { at: string; detail: string; lines: string[] };
  /** Output of a server this engine runs itself (one with an "Also listens
   * on" address); `path` is its file, null when kept in memory only. */
  log?: { path: string | null; lines: string[]; updatedAt: string };
}

export interface McpServerLogLimits {
  /** Lines kept in memory per server. */
  lines?: number;
  /** Bytes per file before it starts again; one older file is kept. */
  fileBytes?: number;
  /** Servers remembered; the least recently changed is forgotten first. */
  servers?: number;
}

const LINE_CHARACTERS = 500;
const PARTIAL_CHARACTERS = 4096;
const MASK = "••••";
/** The most of a file `read` looks at for its last lines. */
const READ_BYTES = 64 * 1024;

/** The server name as a file name: readable, and unique by a short digest. */
function fileName(name: string): string {
  const slug = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(0, 64) || "server";
  return `${slug}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}.log`;
}

/** The output of MCP servers this process starts, kept on its own machine
 * only: a bounded tail in memory and a small private file per server, never
 * application logs or another device. A server may print credentials, so its
 * saved values and bearer tokens are masked before a line is kept. */
export class McpServerLogs {
  private readonly entries = new Map<string, { failure?: McpServerLogEntry["failure"]; lines: string[]; updatedAt?: string; path: string | null }>();
  private readonly writes = new Map<string, Promise<void>>();
  /** Output waiting for a file's write in flight: one bounded buffer per file,
   * so a server that prints faster than the disk writes holds no growing queue. */
  private readonly pending = new Map<string, string>();
  /** Files a write has landed in: only these are offered as Open logs. */
  private readonly written = new Set<string>();
  private readonly limits: Required<McpServerLogLimits>;

  constructor(private readonly dir: string | null, limits: McpServerLogLimits = {}) {
    this.limits = { lines: limits.lines ?? 40, fileBytes: limits.fileBytes ?? 256 * 1024, servers: limits.servers ?? 128 };
  }

  /** Reads a started server's output streams until they end. */
  capture(name: string, streams: readonly (Readable | null | undefined)[], secrets: readonly string[]): void {
    // Short values as they are; longer ones in their encoded forms too (base64, Basic).
    const masked = [...new Set([...secrets.filter((secret) => secret.length >= 4), ...mcpSecretForms(secrets)])].sort((a, b) => b.length - a.length);
    const redact = (line: string) => masked.reduce((text, secret) => text.split(secret).join(MASK), line)
      .replace(/(\b(?:bearer|basic)\s+)[^\s"',;]+/gi, `$1${MASK}`);
    for (const stream of streams) {
      if (!stream) continue;
      const decoder = new StringDecoder("utf8");
      let partial = "";
      const emit = (lines: string[]) => { if (lines.length) this.append(name, lines.map((line) => clip(redact(line)))); };
      stream.on("data", (chunk: Buffer | string) => {
        partial += typeof chunk === "string" ? chunk : decoder.write(chunk);
        const lines = partial.split(/\r?\n/);
        partial = lines.pop() ?? "";
        // A line that never ends is kept in pieces, so memory stays bounded.
        if (partial.length > PARTIAL_CHARACTERS) { lines.push(partial); partial = ""; }
        emit(lines);
      });
      stream.once("end", () => { partial += decoder.end(); if (partial) emit([partial]); partial = ""; });
      stream.once("error", () => {});
    }
  }

  /** A server that could not start for a chat: why, and its last output. */
  recordFailure(name: string, detail: string): void {
    const entry = this.entry(name);
    entry.failure = { at: new Date().toISOString(), detail, lines: entry.lines.slice() };
  }

  /** Servers a chat started with: their earlier failure no longer holds. */
  started(names: Iterable<string>): void {
    for (const name of names) {
      const entry = this.entries.get(name);
      if (!entry?.failure) continue;
      delete entry.failure;
      if (!entry.updatedAt) this.entries.delete(name);
    }
  }

  list(): McpServerLogEntry[] {
    return [...this.entries].map(([name, entry]) => ({
      name,
      ...(entry.failure ? { failure: { ...entry.failure, lines: entry.failure.lines.slice() } } : {}),
      ...(entry.updatedAt ? { log: { path: entry.path && this.written.has(entry.path) ? entry.path : null, lines: entry.lines.slice(), updatedAt: entry.updatedAt } } : {}),
    }));
  }

  /** One server's kept output: the tail in memory, or, after a restart, the
   * last lines of its file (already masked when written). Null when none. */
  async read(name: string, maxLines = this.limits.lines): Promise<{ lines: string[]; updatedAt: string } | null> {
    const entry = this.entries.get(name);
    if (entry?.updatedAt) return { lines: entry.lines.slice(-maxLines), updatedAt: entry.updatedAt };
    if (!this.dir) return null;
    const file = path.join(this.dir, fileName(name));
    // A pending write lands first, so a read right after output sees it.
    await this.writes.get(file);
    let handle;
    try {
      // O_NONBLOCK: a pipe put in place of a log can't hold the read open;
      // whether it is a file is checked on what was opened, not on the path.
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    } catch { return null; }
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return null;
      const { size, mtime } = stats;
      const length = Math.min(size, READ_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      const lines = buffer.toString("utf8").split("\n").filter(Boolean);
      // A cut first line may start inside a character or a line: drop it.
      if (size > length) lines.shift();
      return lines.length ? { lines: lines.slice(-maxLines), updatedAt: mtime.toISOString() } : null;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /** Resolves once every write in flight, and any output that joined it, has landed or failed. */
  async settled(): Promise<void> {
    while (this.writes.size) await Promise.all(this.writes.values());
  }

  private entry(name: string) {
    let entry = this.entries.get(name);
    this.entries.delete(name);
    entry ??= { lines: [], path: this.dir ? path.join(this.dir, fileName(name)) : null };
    this.entries.set(name, entry);
    while (this.entries.size > this.limits.servers) {
      const [oldest, forgotten] = this.entries.entries().next().value!;
      this.entries.delete(oldest);
      // Only listed servers offer a file, so what was written is forgotten with them.
      if (forgotten.path) this.written.delete(forgotten.path);
    }
    return entry;
  }

  private append(name: string, lines: string[]): void {
    const entry = this.entry(name);
    entry.lines.push(...lines);
    entry.lines.splice(0, Math.max(0, entry.lines.length - this.limits.lines));
    entry.updatedAt = new Date().toISOString();
    const file = entry.path;
    if (!file) return;
    const text = `${lines.join("\n")}\n`;
    if (this.writes.has(file)) {
      // A write is in flight: join the one waiting buffer, newest bytes kept.
      const waiting = (this.pending.get(file) ?? "") + text;
      this.pending.set(file, waiting.length > this.limits.fileBytes ? waiting.slice(waiting.length - this.limits.fileBytes) : waiting);
      return;
    }
    const drain = async () => {
      let next = text;
      for (;;) {
        try {
          await this.write(file, next);
          this.written.add(file);
        } catch {
          // The tail stays in memory; the file is offered only once a write lands.
        }
        const waiting = this.pending.get(file);
        // Retire the writer in the same step that finds nothing waiting, so
        // output arriving after it starts a new drain instead of being stranded.
        if (waiting === undefined) { this.writes.delete(file); return; }
        this.pending.delete(file);
        next = waiting;
      }
    };
    // drain() reaches its first await before it can retire, so this set comes first.
    this.writes.set(file, drain());
  }

  private async write(file: string, text: string): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(file), 0o700);
    let bytes = Buffer.from(text);
    if (bytes.length > this.limits.fileBytes) bytes = bytes.subarray(bytes.length - this.limits.fileBytes);
    // O_NOFOLLOW: a link put in place of a log is never written through.
    const handle = await open(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const { size } = await handle.stat();
      if (size + bytes.length > this.limits.fileBytes) {
        // Rotate through the open file, never by its path again: its bytes
        // become `.1` and it starts over.
        const kept = Buffer.alloc(size);
        await handle.read(kept, 0, size, 0);
        const older = await open(`${file}.1`, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
        try { await older.write(kept); } finally { await older.close().catch(() => {}); }
        await handle.truncate(0);
      }
      await handle.chmod(0o600);
      await handle.write(bytes);
    } finally {
      await handle.close().catch(() => {});
    }
  }
}

function clip(line: string): string {
  return line.length > LINE_CHARACTERS ? `${line.slice(0, LINE_CHARACTERS)}…` : line;
}
