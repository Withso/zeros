
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { patch as tomlPatch } from "@decimalturn/toml-patch";
import { legacySharedStateRoot, zerosDataDir, zerosDotDirName, zerosStateRoot } from "../db/paths";
import { isLocalDevelopmentRuntime } from "../runtime";
import { readBoundedUtf8FileSync } from "../files/bounded-read-sync";
import {
  SCHEMA_URL_REPO,
  SCHEMA_URL_USER,
  type RawSettingsDoc,
} from "./schema";

export const REPO_SETTINGS_DIRNAME = ".zeros";

/** Settings follow the release channel so Alpha edits do not affect Production. */
export function userSettingsDir(): string {
  if (isLocalDevelopmentRuntime()) return zerosStateRoot();
  if (process.env.ZEROS_USER_SETTINGS_DIR)
    return process.env.ZEROS_USER_SETTINGS_DIR;
  return path.join(homedir(), zerosDotDirName());
}

export function userSettingsPath(): string {
  return path.join(userSettingsDir(), "settings.toml");
}

export function managedSettingsPath(): string {
  return path.join(userSettingsDir(), "settings.managed.toml");
}

export function repoSettingsPath(repoRoot: string): string {
  return path.join(repoRoot, REPO_SETTINGS_DIRNAME, "settings.toml");
}

export function repoLocalSettingsPath(repoRoot: string): string {
  return path.join(repoRoot, REPO_SETTINGS_DIRNAME, "settings.local.toml");
}

const SEEDABLE_SETTINGS_FILES = [
  "settings.toml",
  "settings.managed.toml",
] as const;

/** Seed the two legacy settings files without copying channel-owned workspace state or live locks. */
export function seedUserSettingsFromLegacyRoot(
  /** Inject paths in tests: the environment override opts out of seeding. */
  opts: { dest?: string; legacy?: string } = {},
): void {
  const injected = opts.dest !== undefined || opts.legacy !== undefined;
  if (!injected && isLocalDevelopmentRuntime()) return;
  const dest = opts.dest ?? userSettingsDir();
  const legacy = opts.legacy ?? legacySharedStateRoot();
  if (path.resolve(dest) === path.resolve(legacy)) return;
  // Caller-owned settings roots, such as sandbox overrides, must not inherit host settings.
  if (!injected && process.env.ZEROS_USER_SETTINGS_DIR) return;

  for (const name of SEEDABLE_SETTINGS_FILES) {
    const to = path.join(dest, name);
    const from = path.join(legacy, name);
    try {
      if (existsSync(to)) continue;
      if (!existsSync(from)) continue;
      mkdirSync(dest, { recursive: true });
      // Exclusive copy prevents a concurrent boot from overwriting the first seed.
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      console.log(
        `[Zeros] seeded ${name} from the pre-split ${legacy} into ${dest} (one-time)`,
      );
    } catch {
      // Seeding is best effort; an inaccessible or concurrently created file must not block boot.
    }
  }
}

export interface ReadSettingsResult {
  doc: RawSettingsDoc;
  exists: boolean;
  error?: string;
  /** BOM-stripped source for format-preserving patches. */
  text?: string;
}

export function readSettingsFile(filePath: string): ReadSettingsResult {
  return readSettingsFileAt(filePath);
}

/** The state of the file a read was based on (`absent`, or `sha256:<hex>` of its bytes), when it is known. */
interface ReadBase {
  base?: string;
  /** What Zeros changed in the file since `base`, when the read used a pending copy that records it. */
  change?: RawSettingsDoc;
}

function readSettingsFileAt(filePath: string, read: ReadBase = {}): ReadSettingsResult {
  let pending: string | null;
  try {
    pending = takePendingText(filePath, read);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    return { doc: {}, exists: true, error: `the saved copy waiting for ${filePath} could not be read (${code})` };
  }
  if (pending !== null) return parseSettingsText(pending);
  let text: string;
  try {
    text = readBoundedUtf8FileSync(filePath, 4 * 1024 * 1024, { noFollow: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      read.base = "absent";
      return { doc: {}, exists: false };
    }
    if (code === "EISDIR") {
      return {
        doc: {},
        exists: true,
        error: `${filePath} is a directory, not a settings file`,
      };
    }
    return {
      doc: {},
      exists: true,
      error: String((err as Error).message ?? err),
    };
  }
  read.base = textDigest(text);
  return parseSettingsText(text);
}

function parseSettingsText(source: string): ReadSettingsResult {
  // Strip a Windows editor BOM before smol-toml parses the file.
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  try {
    return { doc: parseToml(text) as RawSettingsDoc, exists: true, text };
  } catch (err) {
    return {
      doc: {},
      exists: true,
      error: String((err as Error).message ?? err),
    };
  }
}

function serializeSettings(
  ordered: RawSettingsDoc,
  existingText?: string,
): string {
  if (existingText && existingText.trim().length > 0) {
    try {
      const patched = tomlPatch(existingText, ordered);
      // toml-patch can return malformed or incomplete TOML without throwing; verify the parsed result before writing.
      const parsed = parseToml(patched);
      if (!settingsValuesEqual(parsed, ordered)) {
        throw new Error("TOML patch did not preserve the requested document");
      }
      return patched;
    } catch {
      // Fall back to serialization if a format-preserving patch cannot preserve the requested values.
    }
  }
  return stringifyToml(ordered);
}

/** Compare TOML values rather than parser representations, including table prototypes, dates and signed zero. */
function settingsValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left === "number" && typeof right === "number") {
    return left === right;
  }
  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date &&
      right instanceof Date &&
      left.toISOString() === right.toISOString()
    );
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => settingsValuesEqual(value, right[index]))
    );
  }
  if (
    typeof left !== "object" ||
    left === null ||
    typeof right !== "object" ||
    right === null
  ) {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        settingsValuesEqual(leftRecord[key], rightRecord[key]),
    )
  );
}

/** smol-toml rejects undefined values. */
function prune(value: unknown): unknown {
  if (Array.isArray(value))
    return value.filter((v) => v !== undefined).map(prune);
  if (value instanceof Date) return value;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = prune(v);
    }
    return out;
  }
  return value;
}

/** Normalize the final line break so repeated patches do not grow trailing blank lines. */
function withFinalNewline(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
  return `${text.slice(0, end)}${text.includes("\r\n") ? "\r\n" : "\n"}`;
}

export interface WriteSettingsOptions {
  /** Pass null to omit the default schema URL without removing an existing one. */
  schemaUrl?: string | null;
  existingText?: string;
}

function settingsFileText(doc: RawSettingsDoc, opts: WriteSettingsOptions): string {
  const { schemaUrl, existingText } = opts;
  const pruned = prune(doc) as RawSettingsDoc;
  const ordered: RawSettingsDoc = {};
  const schema = pruned.$schema ?? (schemaUrl === null ? undefined : schemaUrl);
  if (schema !== undefined) ordered.$schema = schema;
  for (const [k, v] of Object.entries(pruned)) {
    if (k === "$schema") continue;
    ordered[k] = v;
  }
  return withFinalNewline(serializeSettings(ordered, existingText));
}

/** A file written beside its target, put in place by `commit` (one rename) or removed by `discard`. */
export interface StagedSettingsFile {
  commit(): void;
  discard(): void;
}

/** Windows reports a file another process holds open (an editor, antivirus, the indexer) as busy, briefly. */
const TRANSIENT_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS = [50, 100, 200];

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Injected by tests to simulate a held file; production renames with fs.renameSync. */
let renameFile: (from: string, to: string) => void = renameSync;

export function setSettingsFileRenameForTesting(rename: ((from: string, to: string) => void) | null): void {
  renameFile = rename ?? renameSync;
}

function renameWithRetry(from: string, to: string, delays: readonly number[] = RENAME_RETRY_DELAYS_MS): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameFile(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const delay = delays[attempt];
      if (delay === undefined || !code || !TRANSIENT_RENAME_ERRORS.has(code)) throw err;
      sleepSync(delay);
    }
  }
}

/**
 * Text a committed save could not put in place (the file stayed held after the retries) waits in a pending copy:
 * what the file should say. It records the file it was based on; while the file is unchanged, reads prefer the copy
 * and the engine's next read or write of the file puts it in place first, also after a restart. A file changed since
 * (an editor saved it) wins: the copy is kept aside, never written over that edit. The copy may hold MCP servers and
 * env values that never go to zeros.db, so it is owner-only and kept in this app's data folder, never in a checkout
 * where `git add -A` could pick it up.
 */
export function pendingSettingsFilePath(filePath: string): string {
  const name = createHash("sha256").update(path.resolve(filePath)).digest("hex");
  return path.join(zerosDataDir(), "settings-pending", `${name}.toml`);
}

/** Only the engine puts a pending copy in place; another process (Electron) only reads it. */
let replayPending = false;

export function enablePendingSettingsReplay(): void {
  replayPending = true;
}

export function pendingSettingsFileCount(): number {
  try {
    return readdirSync(path.join(zerosDataDir(), "settings-pending")).filter((name) => name.endsWith(".toml")).length;
  } catch {
    return 0;
  }
}

export function resetPendingSettingsFilesForTesting(): void {
  replayPending = false;
  onSetAside = null;
  rmSync(path.join(zerosDataDir(), "settings-pending"), { recursive: true, force: true });
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? "error";
}

/**
 * The first line of a pending copy: the state of the file the save was based on (`absent`, or `sha256:<hex>`), then,
 * after a space, the change Zeros made to it as JSON. The change shares the base line because an older build reads
 * the whole remainder as the base: it never matches, so that build sets the copy aside instead of writing the JSON
 * into the person's file.
 */
const PENDING_BASE_PREFIX = "# zeros-pending-base: ";

function textDigest(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** The file's current text, null when it does not exist; other read errors are thrown. */
function currentFileText(filePath: string): string | null {
  try {
    return readBoundedUtf8FileSync(filePath, 4 * 1024 * 1024, { noFollow: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

function fileBase(filePath: string): string {
  const text = currentFileText(filePath);
  return text === null ? "absent" : textDigest(text);
}

interface PendingCopy {
  /** The file state the save was based on; null for a copy that does not record one. */
  base: string | null;
  /** What Zeros changed in the file since `base`; absent for a copy that does not record it. */
  change?: RawSettingsDoc;
  text: string;
}

function parsePendingCopy(raw: string): PendingCopy {
  if (!raw.startsWith(PENDING_BASE_PREFIX)) return { base: null, text: raw };
  const end = raw.indexOf("\n");
  if (end < 0) return { base: null, text: raw };
  const line = raw.slice(PENDING_BASE_PREFIX.length, end);
  const text = raw.slice(end + 1);
  const space = line.indexOf(" ");
  if (space < 0) return { base: line, text };
  let change: RawSettingsDoc | undefined;
  try {
    const parsed = JSON.parse(line.slice(space + 1)) as unknown;
    if (isPlainObject(parsed)) change = parsed as RawSettingsDoc;
  } catch {
    // An unreadable change record still leaves the copy's base and text usable.
  }
  return { base: line.slice(0, space), ...(change ? { change } : {}), text };
}

function readPendingCopyAt(file: string): PendingCopy | null {
  let raw: string;
  try {
    raw = readBoundedUtf8FileSync(file, 4 * 1024 * 1024, { noFollow: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
  return parsePendingCopy(raw);
}

function readPendingCopy(filePath: string): PendingCopy | null {
  const pending = pendingSettingsFilePath(filePath);
  if (!existsSync(pending)) return null;
  return readPendingCopyAt(pending);
}

function writePendingText(filePath: string, text: string, base: string, change?: RawSettingsDoc): void {
  const pending = pendingSettingsFilePath(filePath);
  mkdirSync(path.dirname(pending), { recursive: true, mode: 0o700 });
  const tmp = `${pending}.tmp-${process.pid}-${randomUUID()}`;
  const header = change && Object.keys(change).length > 0 ? `${base} ${JSON.stringify(change)}` : base;
  try {
    writeFileSync(tmp, `${PENDING_BASE_PREFIX}${header}\n${text}`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, pending);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
    }
    throw err;
  }
}

/**
 * The file now says `text`, which holds what its pending copy held, or more; a copy left behind would replace it on
 * the next read. When the copy cannot be removed, it is replaced by `text`; when neither works, this throws, so the
 * save is not reported as done while its older values would come back.
 */
function retirePendingText(filePath: string, text: string): void {
  try {
    rmSync(pendingSettingsFilePath(filePath), { force: true });
    return;
  } catch (err) {
    const code = errorCode(err);
    try {
      writePendingText(filePath, text, textDigest(text));
    } catch (replaceErr) {
      console.warn(`[Zeros] could not remove the older copy waiting for ${filePath} (${code}) or replace it (${errorCode(replaceErr)})`);
      throw new Error(
        `Settings were saved to ${filePath}, but an older copy of it waiting in the Zeros data folder could not be removed (${code}), so its earlier values could come back. Check that Zeros can write its data folder, then save again.`,
      );
    }
  }
}

function writeText(filePath: string, text: string, delays?: readonly number[]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    renameWithRetry(tmp, filePath, delays);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
    }
    throw err;
  }
  retirePendingText(filePath, text);
}

/** A pending copy set aside because its file was edited first, with the change Zeros had made. */
export interface SetAsideSettingsChange {
  file: string;
  /** The set-aside copy in the Zeros data folder. */
  copy: string;
  change: RawSettingsDoc;
}

let onSetAside: ((setAside: SetAsideSettingsChange) => void) | null = null;

/** The engine is told of each copy set aside that records its change, so it can offer to apply that change. */
export function setPendingSettingsSetAsideListener(listener: ((setAside: SetAsideSettingsChange) => void) | null): void {
  onSetAside = listener;
}

/** The change a set-aside copy records; null when it records none or is gone. */
export function readSetAsideSettingsChange(copy: string): RawSettingsDoc | null {
  return readPendingCopyAt(copy)?.change ?? null;
}

/** A file edited after the save its pending copy holds: the edit stays, and the copy is kept aside rather than lost. */
function setPendingCopyAside(filePath: string, copy: PendingCopy): void {
  const pending = pendingSettingsFilePath(filePath);
  const aside = `${pending}.conflict-${Date.now()}`;
  try {
    renameSync(pending, aside);
    console.warn(
      `[Zeros] ${filePath} changed after a save that was waiting to be written to it; the file was kept, and the save's copy was set aside in the Zeros data folder (settings-pending)`,
    );
  } catch (err) {
    console.warn(`[Zeros] ${filePath} changed after a save that was waiting to be written to it; its copy could not be set aside (${errorCode(err)})`);
    return;
  }
  if (!copy.change || !onSetAside) return;
  try {
    onSetAside({ file: filePath, copy: aside, change: copy.change });
  } catch (err) {
    console.warn(`[Zeros] could not record the settings change set aside for ${filePath} (${errorCode(err)})`);
  }
}

/**
 * The text reads use in place of the file: its pending copy while the file is as the save found it. In the engine,
 * one attempt (no waiting) to put that copy in place first. Null when there is none, or the file changed since.
 */
function takePendingText(filePath: string, read: ReadBase = {}): string | null {
  const pending = readPendingCopy(filePath);
  if (pending === null) return null;
  let current: string | null | undefined;
  try {
    current = currentFileText(filePath);
  } catch {
    // The file cannot be read now: the copy is what it should say, and nothing is put in place.
    if (pending.base !== null) read.base = pending.base;
    if (pending.change) read.change = pending.change;
    return pending.text;
  }
  const currentBase = current === null ? "absent" : textDigest(current);
  if (current === pending.text) {
    if (replayPending) retirePendingQuietly(filePath, pending.text);
    read.base = currentBase;
    return pending.text;
  }
  if (pending.base === null || pending.base !== currentBase) {
    if (replayPending) setPendingCopyAside(filePath, pending);
    return null;
  }
  read.base = currentBase;
  if (pending.change) read.change = pending.change;
  // Never recreate a folder that is gone (a removed checkout): the copy waits until it is back.
  if (replayPending && existsSync(path.dirname(filePath))) {
    try {
      writeText(filePath, pending.text, []);
      read.base = textDigest(pending.text);
      delete read.change;
    } catch {
      // Still held: reads keep using the pending copy.
    }
  }
  return pending.text;
}

/**
 * The file's text as reads see it, invalid TOML included: the save still waiting for a held file, else the file's
 * own bytes; null when neither exists. A waiting copy that cannot be read is an error, not the older file.
 */
export function readSettingsFileText(filePath: string): string | null {
  return takePendingText(filePath) ?? currentFileText(filePath);
}

function retirePendingQuietly(filePath: string, text: string): void {
  try {
    retirePendingText(filePath, text);
  } catch {
    // The copy says what the file says: reading it changes nothing.
  }
}

/**
 * `base`: the state of the file `text` was built from, as the save read it; `change`: what Zeros changed since then.
 * A pending copy records both.
 */
function stageText(filePath: string, text: string, base: string | undefined, change: RawSettingsDoc): StagedSettingsFile {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const discard = () => {
    try {
      rmSync(tmp, { force: true });
    } catch {
    }
  };
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    discard();
    throw err;
  }
  return {
    // Runs after zeros.db committed. A held file keeps a pending copy and the save stands; if even that copy cannot
    // be written, the error reaches the caller (zeros.db keeps its commit) rather than claiming the file's values.
    commit() {
      try {
        renameWithRetry(tmp, filePath);
      } catch (err) {
        discard();
        const code = errorCode(err);
        try {
          // The file as the save read it, not as it is now: an edit made since must not become the copy's base.
          writePendingText(filePath, text, base ?? fileBase(filePath), change);
        } catch (pendingErr) {
          console.warn(`[Zeros] could not replace ${filePath} (${code}) or keep a pending copy (${errorCode(pendingErr)})`);
          throw new Error(
            `Settings were saved, but ${filePath} could not be updated (${code}), so its MCP servers and environment values were not saved. Close any program using it and save again.`,
          );
        }
        console.warn(`[Zeros] could not replace ${filePath} (${code}); a pending copy will be written on its next read or save`);
        return;
      }
      retirePendingText(filePath, text);
    },
    discard,
  };
}

export function writeSettingsFile(
  filePath: string,
  doc: RawSettingsDoc,
  opts: WriteSettingsOptions = {},
): void {
  writeText(filePath, settingsFileText(doc, opts));
}

/** The raw write bypasses serialization; the caller must validate the TOML. */
export function writeSettingsFileRaw(filePath: string, text: string): void {
  writeText(filePath, text);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Keys that could poison Object.prototype via a parsed (null-proto) TOML doc. */
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Bridge patches merge tables, replace arrays and scalars, and use null to delete keys. */
export function applySettingsPatch(
  doc: RawSettingsDoc,
  patch: RawSettingsDoc,
): RawSettingsDoc {
  const out: RawSettingsDoc = { ...doc };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (DANGEROUS_KEYS.has(key)) continue;
    if (value === null) {
      delete out[key];
      continue;
    }
    if (isPlainObject(value)) {
      const existing = isPlainObject(out[key])
        ? (out[key] as RawSettingsDoc)
        : {};
      const merged = applySettingsPatch(existing, value);
      if (Object.keys(merged).length === 0) delete out[key];
      else out[key] = merged;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** Refuse malformed existing TOML so a patch cannot silently discard the user's document. */
export function updateSettingsFile(
  filePath: string,
  patch: RawSettingsDoc,
  opts: WriteSettingsOptions = {},
): RawSettingsDoc {
  const current = readSettingsFile(filePath);
  if (current.error) {
    throw new Error(
      `refusing to overwrite malformed settings file ${filePath}: ${current.error}`,
    );
  }
  const next = applySettingsPatch(current.doc, patch);
  writeSettingsFile(filePath, next, { ...opts, existingText: current.text });
  return next;
}

/** updateSettingsFile, staged: the file changes only when the caller commits, so it can wait for a database commit. */
export function stageSettingsFileUpdate(
  filePath: string,
  patch: RawSettingsDoc,
  opts: WriteSettingsOptions = {},
): StagedSettingsFile {
  const read: ReadBase = {};
  const current = readSettingsFileAt(filePath, read);
  if (current.error) {
    throw new Error(
      `refusing to overwrite malformed settings file ${filePath}: ${current.error}`,
    );
  }
  const next = applySettingsPatch(current.doc, patch);
  const change = composeSettingsPatches(read.change ?? {}, patch);
  return stageText(filePath, settingsFileText(next, { ...opts, existingText: current.text }), read.base, change);
}

/** One patch with the effect of `first` and then `second`: a later table merges, a later value or null replaces. */
export function composeSettingsPatches(first: RawSettingsDoc, second: RawSettingsDoc): RawSettingsDoc {
  const out: RawSettingsDoc = { ...first };
  for (const [key, value] of Object.entries(second)) {
    if (value === undefined || DANGEROUS_KEYS.has(key)) continue;
    out[key] =
      isPlainObject(value) && isPlainObject(out[key])
        ? composeSettingsPatches(out[key] as RawSettingsDoc, value)
        : value;
  }
  return out;
}

export function schemaUrlForLayer(layer: "user" | "repo"): string {
  return layer === "user" ? SCHEMA_URL_USER : SCHEMA_URL_REPO;
}
