import { InvalidHistoryCiphertext } from "./terminal-history-codec";
import { rename, rm, writeFile } from "node:fs/promises";
import { setImmediate as yieldToMain } from "node:timers/promises";
import { closeSync, constants, fstatSync, openSync, readFileSync, rmSync } from "node:fs";
import {
  isTerminalHistoryKey,
  isTerminalHistoryOutput,
  terminalHistoryKey,
  type TerminalHistoryEntry,
  type TerminalHistoryKey,
  type TerminalHistoryOutput,
} from "../shared/terminal-history";

const MAX_RECORDS = 50;
const MAX_BYTES = 8 * 1024 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RECENCY_FLUSH_MS = 1_000;
// Electron's synchronous safeStorage API reports storage unavailability
// separately from failures to decrypt with the available key.
const UNREADABLE_CIPHERTEXT = "Error while decrypting the ciphertext provided to safeStorage.decryptString.";

interface RecordOnDisk extends TerminalHistoryOutput, TerminalHistoryKey {
  updatedAt: number;
  accessedAt: number;
}

interface HistoryCodec {
  isEncryptionAvailable(): boolean;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptString(value: Buffer): string;
}

export class TerminalHistoryStore {
  private readonly records = new Map<string, RecordOnDisk>();
  private readonly temporary: string;
  private needsRewrite = false;
  private recencyTimer: ReturnType<typeof setTimeout> | undefined;
  private encryptedFile = false;
  private locked = false;
  private retainedWhileLocked: Set<string> | undefined;
  private readonly removedWhileLocked = new Set<string>();
  private readonly clearedSessions = new Map<string, number>();
  private clearGeneration = 0;
  private pending = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly codec: HistoryCodec,
    private readonly now: () => number = Date.now,
  ) {
    this.temporary = `${file}.tmp`;
    rmSync(this.temporary, { force: true });
    this.load();
  }

  // Serialize reads as well as writes so every reply observes a complete commit or clear.
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.pending.then(action);
    this.pending = next.then(() => {}, () => {});
    return next;
  }

  private load(): void {
    const values = this.readFile();
    if (this.locked) return;
    for (const value of values) {
      if (isTerminalHistoryKey(value) && isTerminalHistoryOutput(value)) {
        const record = value as RecordOnDisk;
        if (Number.isFinite(record.updatedAt) && Number.isFinite(record.accessedAt)) {
          const key = terminalHistoryKey(record);
          if (!this.removedWhileLocked.has(key) && (this.retainedWhileLocked?.has(key) ?? true)) {
            this.records.set(key, record);
            continue;
          }
        }
      }
      this.needsRewrite = true;
    }
    this.retainedWhileLocked = undefined;
    this.removedWhileLocked.clear();
    this.needsRewrite ||= this.records.size > MAX_RECORDS;
  }

  private readFile(): unknown[] {
    this.locked = false;
    try {
      const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes: Buffer;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_BYTES) {
          this.needsRewrite = true;
          return [];
        }
        this.needsRewrite = (stat.mode & 0o777) !== 0o600;
        bytes = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      const encrypted = bytes[0] === 1;
      if (bytes[0] !== 0 && !encrypted) {
        this.needsRewrite = true;
        return [];
      }
      this.encryptedFile = encrypted;
      let plaintext: string;
      if (encrypted) {
        try {
          if (!this.codec.isEncryptionAvailable()) {
            this.locked = true;
            return [];
          }
          plaintext = this.codec.decryptString(bytes.subarray(1));
        } catch (error) {
          if (error instanceof InvalidHistoryCiphertext || error instanceof Error &&
              (error.message === UNREADABLE_CIPHERTEXT ||
               error.message === `${UNREADABLE_CIPHERTEXT} Ciphertext does not appear to be encrypted.`)) {
            this.needsRewrite = true;
            return [];
          }
          this.locked = true;
          return [];
        }
      } else {
        plaintext = bytes.subarray(1).toString("utf8");
        this.needsRewrite ||= this.codec.isEncryptionAvailable();
      }
      const value: unknown = JSON.parse(plaintext);
      this.needsRewrite ||= !Array.isArray(value);
      return Array.isArray(value) ? value : [];
    } catch (error) {
      this.needsRewrite ||= (error as NodeJS.ErrnoException).code !== "ENOENT";
      return [];
    }
  }

  private async commit(): Promise<void> {
    this.needsRewrite = true;
    if (this.records.size === 0) {
      await rm(this.file, { force: true });
      this.encryptedFile = false;
      this.needsRewrite = false;
      this.cancelRecencyFlush();
      return;
    }
    const records = [...this.records.entries()].sort(([, a], [, b]) => a.accessedAt - b.accessedAt);
    const encrypt = this.codec.isEncryptionAvailable();
    if (this.encryptedFile && !encrypt) throw new Error("Terminal history encryption is unavailable.");
    let start = Math.max(0, records.length - MAX_RECORDS);
    let bytes: Buffer;
    const encoded: string[] = [];
    for (const [, record] of records.slice(start)) {
      encoded.push(JSON.stringify(record));
      await yieldToMain();
    }
    do {
      const json = `[${encoded.join(",")}]`;
      bytes = encrypt ? await this.codec.encryptStringAsync(json) : Buffer.from(json);
      if (bytes.length < MAX_BYTES) break;
      start++;
      encoded.shift();
    } while (start < records.length);
    if (start === records.length) {
      await rm(this.file, { force: true });
      this.encryptedFile = false;
    } else {
      try {
        await writeFile(this.temporary, Buffer.concat([Buffer.from([encrypt ? 1 : 0]), bytes]), {
          mode: 0o600, flag: "wx",
        });
        await rename(this.temporary, this.file);
        this.encryptedFile = encrypt;
      } finally {
        await rm(this.temporary, { force: true });
      }
    }
    for (const [key] of records.slice(0, start)) this.records.delete(key);
    this.needsRewrite = false;
    this.cancelRecencyFlush();
  }

  private cancelRecencyFlush(): void {
    clearTimeout(this.recencyTimer);
    this.recencyTimer = undefined;
  }

  flushRecency(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.recencyTimer) return;
      this.cancelRecencyFlush();
      const needsRewrite = this.needsRewrite;
      try {
        await this.commit();
      } catch {
        // A recency-only failure must not turn the next read into a write retry.
        this.needsRewrite = needsRewrite;
      }
    });
  }

  private removeWhere(remove: (record: RecordOnDisk) => boolean): boolean {
    let changed = false;
    for (const [key, record] of this.records) {
      if (remove(record)) changed = this.records.delete(key) || changed;
    }
    return changed;
  }

  private async pruneExpired(): Promise<void> {
    if (this.locked) return;
    const cutoff = this.now() - RETENTION_MS;
    if (this.removeWhere(({ updatedAt }) => updatedAt <= cutoff) || this.needsRewrite) await this.commit();
  }

  private async expireRecords(): Promise<void> {
    if (this.locked) this.load();
    await this.pruneExpired();
  }

  expire(): Promise<void> { return this.enqueue(() => this.expireRecords()); }

  read(key: TerminalHistoryKey): Promise<TerminalHistoryOutput | undefined> {
    return this.enqueue(async () => {
      await this.expireRecords();
      const record = this.records.get(terminalHistoryKey(key));
      if (!record) return;
      const newest = [...this.records.values()].reduce((latest, candidate) =>
        candidate.accessedAt >= latest.accessedAt ? candidate : latest);
      if (record !== newest) {
        record.accessedAt = Math.max(this.now(), newest.accessedAt + 1);
        if (!this.recencyTimer) {
          this.recencyTimer = setTimeout(() => this.flushRecency(), RECENCY_FLUSH_MS);
          this.recencyTimer.unref();
        }
      }
      const { text, prefixLength, pid, hasInput } = record;
      return { text, prefixLength, pid, hasInput };
    });
  }

  clearedGeneration(key: TerminalHistoryKey): number | undefined {
    return this.clearedSessions.get(terminalHistoryKey(key));
  }

  clear(keys: TerminalHistoryKey[]): Promise<number> {
    return this.enqueue(async () => {
      await rm(this.temporary, { force: true });
      await rm(this.file, { force: true });
      this.cancelRecencyFlush();
      this.records.clear();
      this.locked = false;
      this.encryptedFile = false;
      this.needsRewrite = false;
      this.retainedWhileLocked = undefined;
      this.removedWhileLocked.clear();
      const generation = ++this.clearGeneration;
      for (const key of keys) this.clearedSessions.set(terminalHistoryKey(key), generation);
      return generation;
    });
  }

  retain(keys: TerminalHistoryKey[]): Promise<void> {
    return this.enqueue(async () => {
      await this.expireRecords();
      const retained = new Set(keys.map(terminalHistoryKey));
      for (const key of this.clearedSessions.keys()) {
        if (!retained.has(key)) this.clearedSessions.delete(key);
      }
      if (this.locked) {
        for (const key of retained) {
          if (this.retainedWhileLocked && !this.retainedWhileLocked.has(key)) retained.delete(key);
        }
        this.retainedWhileLocked = retained;
        return;
      }
      if (this.removeWhere((record) => !retained.has(terminalHistoryKey(record)))) await this.commit();
    });
  }

  remove(keys: TerminalHistoryKey[]): Promise<void> {
    return this.enqueue(async () => {
      if (this.locked) this.load();
      const removed = new Set(keys.map(terminalHistoryKey));
      for (const key of removed) this.clearedSessions.delete(key);
      if (this.locked) {
        for (const key of removed) this.removedWhileLocked.add(key);
        return;
      }
      if (this.removeWhere((record) => removed.has(terminalHistoryKey(record))) || this.needsRewrite) await this.commit();
    });
  }

  save(key: TerminalHistoryKey, output: TerminalHistoryOutput): Promise<void> {
    return this.saveAll([{ key, output }]);
  }

  saveAll(entries: TerminalHistoryEntry[]): Promise<void> {
    return this.enqueue(async () => {
      if (this.locked) this.load();
      if (this.locked) throw new Error("Terminal history encryption is unavailable.");
      const now = this.now();
      const cutoff = now - RETENTION_MS;
      let changed = this.removeWhere(({ updatedAt }) => updatedAt <= cutoff);
      let accessedAt = Math.max(now, ...Array.from(this.records.values(), (record) => record.accessedAt + 1));
      for (const { key, output, observedAt, clearGeneration } of entries) {
        const updatedAt = Math.min(observedAt ?? now, now);
        if (updatedAt <= cutoff) continue;
        const identity = terminalHistoryKey(key);
        // Full-screen mirrors and saves already in flight can still contain cleared output.
        if (this.clearedSessions.get(identity) !== clearGeneration) continue;
        const existing = this.records.get(identity);
        if (!output.text) {
          changed = this.records.delete(identity) || changed;
          continue;
        }
        if (existing?.text === output.text && existing.pid === output.pid &&
            existing.prefixLength === output.prefixLength && existing.hasInput === output.hasInput) continue;
        changed = true;
        this.records.set(identity, {
          folder: key.folder, id: key.id,
          text: output.text, pid: output.pid, prefixLength: output.prefixLength, hasInput: output.hasInput,
          accessedAt: accessedAt++, updatedAt: existing?.text === output.text ? existing.updatedAt : updatedAt,
        });
      }
      if (changed || this.needsRewrite) await this.commit();
    });
  }
}
