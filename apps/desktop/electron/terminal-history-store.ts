import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  isTerminalHistoryKey,
  isTerminalHistoryOutput,
  terminalHistoryKey,
  type TerminalHistoryKey,
  type TerminalHistoryOutput,
} from "../shared/terminal-history";

const MAX_RECORDS = 50;
const MAX_BYTES = 8 * 1024 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

interface RecordOnDisk extends TerminalHistoryOutput, TerminalHistoryKey {
  updatedAt: number;
  accessedAt: number;
}

interface HistoryCodec {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export class TerminalHistoryStore {
  private readonly records = new Map<string, RecordOnDisk>();
  private readonly temporary: string;
  private needsRewrite = false;

  constructor(
    private readonly file: string,
    private readonly codec: HistoryCodec,
    private readonly now: () => number = Date.now,
  ) {
    this.temporary = `${file}.tmp`;
    rmSync(this.temporary, { force: true });
    const values = this.readFile();
    for (const value of values) {
      if (isTerminalHistoryKey(value) && isTerminalHistoryOutput(value)) {
        const record = value as RecordOnDisk;
        if (Number.isFinite(record.updatedAt) && Number.isFinite(record.accessedAt)) {
          this.records.set(terminalHistoryKey(record), record);
          continue;
        }
      }
      this.needsRewrite = true;
    }
    this.needsRewrite ||= this.records.size > MAX_RECORDS;
    this.expire();
  }

  private readFile(): unknown[] {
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
      const encryptionAvailable = this.codec.isEncryptionAvailable();
      if (encrypted && !encryptionAvailable) {
        this.needsRewrite = true;
        return [];
      }
      if (bytes[0] !== 0 && !encrypted) {
        this.needsRewrite = true;
        return [];
      }
      const value: unknown = JSON.parse(encrypted
        ? this.codec.decryptString(bytes.subarray(1))
        : bytes.subarray(1).toString("utf8"));
      this.needsRewrite ||= !Array.isArray(value) || (!encrypted && encryptionAvailable);
      return Array.isArray(value) ? value : [];
    } catch (error) {
      this.needsRewrite ||= (error as NodeJS.ErrnoException).code !== "ENOENT";
      return [];
    }
  }

  private commit(): void {
    this.needsRewrite = true;
    if (this.records.size === 0) {
      rmSync(this.file, { force: true });
      this.needsRewrite = false;
      return;
    }
    const records = [...this.records.entries()].sort(([, a], [, b]) => a.accessedAt - b.accessedAt);
    const encrypt = this.codec.isEncryptionAvailable();
    let start = Math.max(0, records.length - MAX_RECORDS);
    let bytes: Buffer;
    do {
      const json = JSON.stringify(records.slice(start).map(([, record]) => record));
      bytes = encrypt ? this.codec.encryptString(json) : Buffer.from(json);
      if (bytes.length < MAX_BYTES) break;
      start++;
    } while (start < records.length);
    if (start === records.length) {
      rmSync(this.file, { force: true });
    } else {
      try {
        writeFileSync(this.temporary, Buffer.concat([Buffer.from([encrypt ? 1 : 0]), bytes]), {
          mode: 0o600, flag: "wx",
        });
        renameSync(this.temporary, this.file);
      } finally {
        rmSync(this.temporary, { force: true });
      }
    }
    for (const [key] of records.slice(0, start)) this.records.delete(key);
    this.needsRewrite = false;
  }

  private removeWhere(remove: (record: RecordOnDisk) => boolean): boolean {
    let changed = false;
    for (const [key, record] of this.records) {
      if (remove(record)) changed = this.records.delete(key) || changed;
    }
    return changed;
  }

  expire(): void {
    const cutoff = this.now() - RETENTION_MS;
    if (this.removeWhere(({ updatedAt }) => updatedAt <= cutoff) || this.needsRewrite) this.commit();
  }

  read(key: TerminalHistoryKey): TerminalHistoryOutput | undefined {
    this.expire();
    const record = this.records.get(terminalHistoryKey(key));
    if (!record) return;
    record.accessedAt = this.now();
    const { text, prefixLength, pid, hasInput } = record;
    return { text, prefixLength, pid, hasInput };
  }

  retain(keys: TerminalHistoryKey[]): void {
    this.expire();
    const retained = new Set(keys.map(terminalHistoryKey));
    if (this.removeWhere((record) => !retained.has(terminalHistoryKey(record)))) this.commit();
  }

  remove(keys: TerminalHistoryKey[]): void {
    const removed = new Set(keys.map(terminalHistoryKey));
    if (this.removeWhere((record) => removed.has(terminalHistoryKey(record))) || this.needsRewrite) this.commit();
  }

  save(key: TerminalHistoryKey, output: TerminalHistoryOutput): void {
    this.saveAll([{ key, output }]);
  }

  saveAll(entries: { key: TerminalHistoryKey; output: TerminalHistoryOutput }[]): void {
    const now = this.now();
    let changed = this.removeWhere(({ updatedAt }) => updatedAt <= now - RETENTION_MS);
    for (const { key, output } of entries) {
      const identity = terminalHistoryKey(key);
      const existing = this.records.get(identity);
      if (!output.text) {
        changed = this.records.delete(identity) || changed;
        continue;
      }
      if (existing?.text === output.text && existing.pid === output.pid &&
          existing.prefixLength === output.prefixLength && existing.hasInput === output.hasInput) continue;
      changed = true;
      this.records.set(identity, {
        ...key, ...output, accessedAt: now,
        updatedAt: existing?.text === output.text ? existing.updatedAt : now,
      });
    }
    if (changed || this.needsRewrite) this.commit();
  }
}
