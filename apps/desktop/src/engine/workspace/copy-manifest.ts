import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, read, realpathSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import { isSensitiveWorkspacePath } from "@zeros/protocol/workspace-paths";
import { isSyncPath, SYNC_LIMITS } from "@zeros/protocol/workspace-sync";
import { openBoundedFileSync, resolveSystemPath } from "../files/bounded-read-sync";
import { runFile } from "../git/git-exec";

export interface CopyManifestLimits {
  fileBytes: number;
  totalBytes: number;
  totalFiles: number;
}

export const COPY_MANIFEST_LIMITS: Readonly<CopyManifestLimits> = Object.freeze({
  fileBytes: SYNC_LIMITS.fileBytes,
  totalBytes: SYNC_LIMITS.totalBytes,
  totalFiles: SYNC_LIMITS.totalFiles,
});
const LIST_BYTES = 16 * 1024 * 1024;
const readChunk = promisify(read);

type Exclusion = "ignored" | "private" | "credential" | "deleted" | "symlink" | "hardlink" | "special" | "nested_checkout";
export interface CopyManifest {
  gitHead: string | null;
  staged: boolean;
  sourceRevision: string;
  totalBytes: number;
  files: { path: string; bytes: number; sha256: string; executable: boolean }[];
  excluded: { path: string; reason: Exclusion }[];
}

export class CopyManifestError extends Error {
  constructor(readonly code: "unauthorized" | "invalid_checkout" | "too_large" | "nonportable" | "collision" | "changed" | "unreadable") {
    super(`Cannot inventory checkout (${code}).`);
  }
}

// Match workspace-sync's Windows restrictions even when the source volume accepts these names.
const device = /^(?:aux|con|prn|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const privateNames = new Set([".coordinate", ".context", ".mcp.json", ".claude", ".codex", ".cursor", ".docker", ".config",
  ".azure", ".gcloud", ".envrc", ".gitconfig", ".auth", "auth.json", "tokens.json", ".yarnrc.yml", "settings.local.toml"]);
const privatePart = (part: string) => /^\.zeros(?:$|[.-])/i.test(part) || privateNames.has(part.toLowerCase());

function checkPath(relative: string, names: Map<string, string>): number {
  // .zeros-sync is reserved at the root. Validate its descendants but only ever report them as excluded.
  const syncPath = /^\.zeros-sync(?:\/|$)/i.test(relative) ? "private/" + relative : relative;
  if (!isSyncPath(syncPath) || relative.normalize("NFC") !== relative || Buffer.byteLength(relative) > SYNC_LIMITS.pathChars ||
      relative.split("/").length > 128 || sensitive(relative) ||
      /[<>:"|?*\u007f\u200c-\u200f\u202a-\u202e\u2066-\u206f\ufeff]/u.test(relative))
    throw new CopyManifestError("nonportable");
  let prefix = "", added = 0;
  for (const part of relative.split("/")) {
    if (Buffer.byteLength(part) > 255 || /[. ]$/.test(part) || device.test(part) ||
        /^[^.]{1,6}~[0-9]+(?:\.|$)/.test(part) || Array.from(part).some(c => c.charCodeAt(0) < 32))
      throw new CopyManifestError("nonportable");
    prefix = prefix ? prefix + "/" + part : part;
    const key = prefix.toUpperCase().toLowerCase().normalize("NFC");
    const prior = names.get(key);
    if (prior && prior !== prefix) throw new CopyManifestError("collision");
    if (!prior) { names.set(key, prefix); added += Buffer.byteLength(prefix); }
    if (names.size > COPY_MANIFEST_LIMITS.totalFiles) throw new CopyManifestError("too_large");
  }
  return added;
}

function sensitive(text: string): boolean {
  // Preserve ordinary mail addresses and type annotations. Check credential assignments separately.
  const sample = text.replace(/[@:]/g, "\0");
  return redactLogSecrets(sample) !== sample || /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/.test(text) ||
    /\b[a-z][\w+.-]{0,16}:\/\/[^\s/@:]*:[^\s/@]+@/i.test(text) ||
    /\b(?:\w{1,80}_)?(?:api[_-]?key|token|passwd|password|secret|private_key|authorization)["']?\s*[:=]\s*(?:["'][^"'\r\n]+["']|[a-z0-9_+./=-]{12,})/i.test(text);
}

function stamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function git(root: string, args: string[], guard: () => void): Promise<string> {
  guard();
  // Keep ls-files offline, independent of any inherited index or Git directory. Decode names without replacement.
  const { PATH, HOME, XDG_CONFIG_HOME, USERPROFILE, SystemRoot } = process.env;
  const result = await runFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
    "--git-dir=" + path.join(root, ".git"), "--work-tree=" + root, ...args], {
    cwd: root, beforeSpawn: guard, binary: true, maxBufferBytes: LIST_BYTES, timeoutMs: 30_000,
    env: { PATH, HOME, XDG_CONFIG_HOME, USERPROFILE, SystemRoot, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
  });
  guard();
  if (!result.bytes || result.stderr) throw new CopyManifestError("unreadable");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes); }
  catch { throw new CopyManifestError("nonportable"); }
}

type Candidate = { identity: string; bytes: number; executable: boolean };

function inspect(root: string, relative: string, header: string): Candidate | Exclusion {
  let file = root;
  const parts = relative.split("/");
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info) return "deleted";
    if (info.isSymbolicLink()) return "symlink";
    if (index !== parts.length - 1) {
      if (!info.isDirectory()) return "deleted";
      if (lstatSync(path.join(file, ".git"), { throwIfNoEntry: false })) return "nested_checkout";
      continue;
    }
    if (!info.isFile()) return "special";
    if (info.nlink !== 1n) return "hardlink";
    return { identity: stamp(info), bytes: Number(info.size),
      executable: process.platform === "win32" ? header.startsWith("H 100755 ") : !!(info.mode & 0o111n) };
  }
  throw new CopyManifestError("nonportable");
}

async function inventory(root: string, guard: () => void, limits: CopyManifestLimits) {
  const revision = createHash("sha256");
  const entries = new Map<string, Candidate | Exclusion>();
  const names = new Map<string, string>();
  const head = await git(root, ["rev-parse", "--revs-only", "HEAD"], guard);
  revision.update(head);
  // The working tree alone cannot prove that staged changes were preserved.
  // Use the index against HEAD (or the empty tree for an unborn branch).
  const staged = await git(root, ["diff", "--cached", "--name-only", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--ignore-submodules=none", "-z", "--"], guard);
  revision.update(staged);
  let total = 0, nameBytes = 0;
  // Finish both Git probes before checking identities so an edit during either probe is visible.
  const args = ["ls-files", "--others", "--exclude-standard", "-z"];
  const working = await git(root, [...args, "--cached", "--stage", "-t"], guard);
  const omitted = await git(root, [...args, "--ignored", "--directory"], guard);
  for (const [ignored, list] of [[false, working], [true, omitted]] as const) {
    revision.update(list);
    for (let start = 0; start < list.length;) {
      if (start && entries.size % 128 === 0) { await setImmediate(); guard(); }
      const end = list.indexOf("\0", start);
      if (end < 0) throw new CopyManifestError("unreadable");
      const row = list.slice(start, end);
      start = end + 1;
      const header = ignored ? "" : /^(?:\? |[HSM] [0-7]{6} [0-9a-f]+ [0-3]\t)/.exec(row)?.[0];
      if (header === undefined) throw new CopyManifestError("unreadable");
      const relative = row.slice(header.length).replace(/\/$/, "");
      if (entries.has(relative)) continue;
      if (entries.size >= limits.totalFiles) throw new CopyManifestError("too_large");
      nameBytes += checkPath(relative, names);
      if (nameBytes > LIST_BYTES) throw new CopyManifestError("too_large");
      if (relative.split("/").some(privatePart)) { entries.set(relative, "private"); continue; }
      if (isSensitiveWorkspacePath(relative, path.posix.normalize)) { entries.set(relative, "credential"); continue; }
      if (ignored) { entries.set(relative, "ignored"); continue; }
      if (row.endsWith("/") || header.includes(" 160000 ")) { entries.set(relative, "nested_checkout"); continue; }
      guard();
      const entry = inspect(root, relative, header);
      if (typeof entry !== "string") {
        total += entry.bytes;
        if (entry.bytes > limits.fileBytes || total > limits.totalBytes) throw new CopyManifestError("too_large");
      }
      entries.set(relative, entry);
    }
  }
  for (const entry of entries) revision.update(JSON.stringify(entry));
  return { entries, revision: revision.digest("hex"), gitHead: head.trim() || null, staged: !!staged };
}

/** A working-tree inventory for one already authorized Git checkout. Re-read and compare sourceRevision before use. */
export async function readCopyManifest(checkout: string, authorize: () => boolean, options: Partial<CopyManifestLimits> = {}): Promise<CopyManifest> {
  const guard = () => {
    try { if (authorize() === true) return; } catch { /* Lost authority. */ }
    throw new CopyManifestError("unauthorized");
  };
  guard();
  try {
    const limits = { ...COPY_MANIFEST_LIMITS, ...options };
    for (const key of Object.keys(COPY_MANIFEST_LIMITS) as (keyof CopyManifestLimits)[]) {
      if (!Number.isSafeInteger(limits[key]) || limits[key] < 0 || limits[key] > COPY_MANIFEST_LIMITS[key]) throw new CopyManifestError("too_large");
    }
    if (!path.isAbsolute(checkout) || path.resolve(checkout) !== checkout) throw new CopyManifestError("invalid_checkout");
    const root = resolveSystemPath(checkout);
    if (realpathSync.native(root) !== root) throw new CopyManifestError("invalid_checkout");
    const marker = lstatSync(path.join(root, ".git"), { throwIfNoEntry: false });
    if (!(marker?.isFile() || marker?.isDirectory()))
      throw new CopyManifestError("invalid_checkout");
    const rootStamp = stamp(lstatSync(root, { bigint: true }));
    const current = () => {
      guard();
      if (stamp(lstatSync(root, { bigint: true })) !== rootStamp) throw new CopyManifestError("changed");
    };
    const before = await inventory(root, current, limits);
    const files: CopyManifest["files"] = [], excluded: CopyManifest["excluded"] = [];
    const buffer = Buffer.alloc(64 * 1024);
    let totalBytes = 0;
    for (const relative of [...before.entries.keys()].sort()) {
      guard();
      const entry = before.entries.get(relative)!;
      if (typeof entry === "string") { excluded.push({ path: relative, reason: entry }); continue; }
      const { identity, bytes, executable } = entry;
      const hash = createHash("sha256");
      const fd = openBoundedFileSync(path.join(root, relative));
      let tail = "", credential = false;
      try {
        if (stamp(fstatSync(fd, { bigint: true })) !== identity) throw new CopyManifestError("changed");
        for (let offset = 0; offset < bytes;) {
          guard();
          const { bytesRead } = await readChunk(fd, buffer, 0, Math.min(buffer.length, bytes - offset), offset);
          guard();
          if (!bytesRead) throw new CopyManifestError("changed");
          offset += bytesRead;
          const piece = buffer.subarray(0, bytesRead);
          const sample = tail + piece.toString("latin1");
          if (sensitive(sample)) { credential = true; break; }
          tail = sample.slice(-512);
          hash.update(piece);
        }
        if (stamp(fstatSync(fd, { bigint: true })) !== identity) throw new CopyManifestError("changed");
      } finally { closeSync(fd); }
      if (credential) { excluded.push({ path: relative, reason: "credential" }); continue; }
      totalBytes += bytes;
      files.push({ path: relative, bytes, executable, sha256: hash.digest("hex") });
    }
    const after = await inventory(root, current, limits);
    if (before.revision !== after.revision) throw new CopyManifestError("changed");
    const revision = createHash("sha256").update(rootStamp).update(before.revision);
    for (const file of files) revision.update(JSON.stringify(file));
    for (const omitted of excluded) revision.update(JSON.stringify(omitted));
    const sourceRevision = revision.digest("hex");
    current();
    return { sourceRevision, files, excluded, totalBytes, gitHead: before.gitHead, staged: before.staged };
  } catch (error) {
    if (error instanceof CopyManifestError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new CopyManifestError("too_large");
    throw new CopyManifestError("unreadable");
  }
}
