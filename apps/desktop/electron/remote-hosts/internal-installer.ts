import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";
import { hostApprovalCode } from "../../src/engine/host/approval-args";
import { acquireHostProfileLock, HostProfileBusyError } from "../../src/engine/host/profile-lock";
import { hostProfileLayout } from "../../src/engine/host/profile";
import { assertWindowsStorage, createPrivateWindowsProfile } from "../../src/engine/host/windows-profile";
import { syncDirectory } from "./controller-identity";
import { lockHostInstallation } from "./host-install";
import { serviceAwareUpdate, UpdateRefused, type PublishedVersion } from "./internal-service-update";

declare const __ZEROS_INTERNAL_ISSUER__: string;
const issuer = createPublicKey({ type: "spki", format: "der", key: Buffer.from(__ZEROS_INTERNAL_ISSUER__, "base64") });
const windows = process.platform === "win32";
const unavailable = () => new Error("Host package unavailable");
const names = z.enum(["zeros.cjs", "host.cjs", "host-process-supervisor.mjs", "sqlite.node", "pty.node", "terminal.exe", "spawn-helper",
  "claude", "claude.cjs", "codex", "cursor.cjs", "cursor-host.cjs", "cursor-rg", "cursor-rg.exe", "cursor-sandbox", "cursor-sandbox.exe"]);
const asset = z.strictObject({ name: names, bytes: z.int().positive().max(512 * 1024 * 1024),
  digest: z.string().regex(/^[a-f0-9]{64}$/) });
const manifest = z.tuple([z.literal("zeros.internal.release.v1"), z.literal(process.platform), z.literal(process.arch),
  z.int().positive(), z.array(asset).min(4).max(names.options.length)]);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function read(file: string, max = 16384) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(max)) throw unavailable();
    const bytes = readFileSync(fd);
    const live = lstatSync(file, { bigint: true });
    if (!live.isFile() || live.dev !== stat.dev || live.ino !== stat.ino || live.ctimeNs !== stat.ctimeNs ||
        BigInt(bytes.length) !== stat.size) throw unavailable();
    return bytes;
  } finally { closeSync(fd); }
}

function inspect(dir: string, installed: boolean) {
  if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory()) throw unavailable();
  const record = read(join(dir, "release.json"));
  const { payload, signature } = z.strictObject({ payload: z.string(),
    signature: z.string().regex(/^[\w-]{86}$/) }).parse(JSON.parse(record.toString()));
  const sig = Buffer.from(signature, "base64url");
  if (sig.toString("base64url") !== signature || !verify(null, Buffer.from(payload), issuer, sig)) throw unavailable();
  const [, , , version, files] = manifest.parse(JSON.parse(payload));
  const inventory = new Set<string>(files.map(file => file.name));
  if (inventory.size !== files.length || !["zeros.cjs", "host.cjs", "sqlite.node", windows ? "terminal.exe" : "pty.node"]
    .every(name => inventory.has(name))) throw unavailable();
  if (installed) {
    inventory.add("release.json");
    if (readdirSync(dir).some(name => !inventory.has(name))) throw unavailable();
    if (windows) assertWindowsStorage(dir, [...inventory].map(name => join(dir, name)));
  }
  for (const item of files) checked(dir, item);
  return { record, version, files };
}

function checked(dir: string, item: z.infer<typeof asset>) {
  const data = read(join(dir, item.name), item.bytes);
  if (data.length !== item.bytes || digest(data) !== item.digest) throw unavailable();
  return data;
}

function save(path: string, data: Buffer, executable = false) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL, executable ? 0o700 : 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

function publish(root: string, from: string, current: number, owned: () => void, publication: { version?: number } = {}) {
  const { version, files, record } = inspect(from, false);
  if (version <= current) throw unavailable();
  const staging = join(root, ".stage-" + randomUUID());
  owned();
  if (windows) createPrivateWindowsProfile(staging);
  else mkdirSync(staging, { mode: 0o700 });
  const made = lstatSync(staging, { bigint: true });
  function requireStaging() {
    owned();
    const current = lstatSync(staging, { bigint: true });
    if (!current.isDirectory() || current.dev !== made.dev || current.ino !== made.ino) throw unavailable();
  }
  const created: string[] = [];
  try {
    for (const item of files) {
      save(join(staging, item.name), checked(from, item), ["spawn-helper", "terminal.exe", "claude", "codex", "cursor-rg", "cursor-sandbox"].includes(item.name));
      created.push(item.name);
    }
    save(join(staging, "release.json"), record);
    created.push("release.json");
    if (!windows) syncDirectory(staging);
    inspect(staging, true);
    requireStaging();
    // A failed rename can leave the new build visible. Only the original
    // staging directory proves the move did not happen.
    publication.version = version;
    renameSync(staging, join(root, "build-" + version));
  } catch (error) {
    requireStaging();
    delete publication.version;
    for (const file of created) unlinkSync(join(staging, file));
    rmdirSync(staging);
    throw error;
  }
  if (!windows) syncDirectory(root);
  return version;
}

function installedVersions(root: string) {
  const versions = readdirSync(root).filter(name => !["install.lock", "run.lock", UPDATE_LOCK, "zeros.cjs", REJECTED].includes(name)).map(name => {
    if (!/^build-[1-9][0-9]*$/.test(name)) throw unavailable();
    const n = Number(name.slice(6));
    if (!Number.isSafeInteger(n)) throw unavailable();
    return n;
  }).sort((a, b) => a - b);
  const latest = versions.at(-1);
  if (!latest) throw unavailable();
  const dir = join(root, "build-" + latest);
  const manifest = inspect(dir, true);
  if (manifest.version !== latest) throw unavailable();
  return { versions, latest, dir };
}

/** Runs `step` holding the installation lock and the run lock, which a running host holds. */
function locked<T>(root: string, step: (owned: () => void, latest: number) => T): T {
  const { lock, owned } = lockHostInstallation(root, false);
  try {
    const { latest } = installedVersions(root);
    owned();
    const run = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, "run.lock") });
    try { return step(owned, latest); } finally { run.release(); }
  } finally { lock.release(); }
}

/** Removes one version's verified files and folder. */
function removeVersion(path: string, n: number, owned: () => void) {
  const release = inspect(path, true);
  if (release.version !== n) throw unavailable();
  owned();
  for (const file of release.files) unlinkSync(join(path, file.name));
  unlinkSync(join(path, "release.json"));
  rmdirSync(path);
}

/** A version an update rolled back, so a later update does not loop on it. */
const REJECTED = "rejected-build";
const rejectedRecord = z.strictObject({ version: z.int().positive(), at: z.iso.datetime() });

function readRejected(root: string) {
  let text: Buffer;
  try { text = read(join(root, REJECTED)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return rejectedRecord.parse(JSON.parse(text.toString()));
}

function writeRejected(root: string, version: number | null) {
  try { unlinkSync(join(root, REJECTED)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (version !== null) save(join(root, REJECTED), Buffer.from(JSON.stringify({ version, at: new Date().toISOString() })));
  if (!windows) syncDirectory(root);
}

/** Held by `update` from its first service stop to its last start, and by `update --roll-back`. */
const UPDATE_LOCK = "update.lock";

function updateLock(root: string) {
  let held;
  try { held = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, UPDATE_LOCK) }); } catch (error) {
    if (error instanceof HostProfileBusyError)
      throw new UpdateRefused("Another update or roll-back of this installation is running. Wait for it to finish, then retry.");
    throw error;
  }
  return () => held.release();
}

/** Removes the newest version, which must be the rejected one, under both locks. */
function rollBack(root: string, expected?: { version: number; dev: bigint; ino: bigint }) {
  locked(root, (owned, newest) => {
    const rejected = readRejected(root);
    const path = join(root, "build-" + newest);
    const now = lstatSync(path, { bigint: true });
    if (rejected?.version !== newest || (expected && (expected.version !== newest || now.dev !== expected.dev || now.ino !== expected.ino)))
      throw unavailable();
    removeVersion(path, newest, owned);
    if (!windows) syncDirectory(root);
  });
}

/**
 * Publishes `source` as the next version. A version an update rolled back is
 * refused unless `retry`. `reject` records it, then takes back exactly that
 * version while it is still the newest.
 */
function publishNext(root: string, source: string, retry: boolean): PublishedVersion {
  // Keep the outcome through both lock releases, which can fail after publication.
  const publication: { version?: number } = {};
  try {
    return locked(root, (owned, latest) => {
      const rejected = readRejected(root);
      const { version: next } = inspect(source, false);
      if (rejected?.version === next && !retry) {
        throw new UpdateRefused(`Version ${next} was rolled back at ${rejected.at} because a service did not serve on it. ` +
          "Add --retry to try it again.");
      }
      const version = publish(root, source, latest, owned, publication);
      if (rejected && version >= rejected.version) writeRejected(root, null);
      const path = join(root, "build-" + version);
      const made = lstatSync(path, { bigint: true });
      return {
        version,
        reject: () => {
          locked(root, () => writeRejected(root, version));
          rollBack(root, { version, dev: made.dev, ino: made.ino });
        },
      };
    });
  } catch (error) {
    if (publication.version === undefined) throw error;
    throw new UpdateRefused(`Version ${publication.version} may already be installed. Check the installation and build-version before restarting services.`, 8);
  }
}

function main(args: string[]) {
  if (process.versions.node.split(".")[0] !== "24") throw unavailable();
  const [action, dest, source] = args;
  if (action === "update" && __filename === join(dirname(__filename), "zeros.cjs")) {
    const root = dirname(__filename);
    if (args.length === 2 && dest === "--roll-back") {
      const release = updateLock(root);
      try { rollBack(root); } finally { release(); }
      return console.log("Removed the rejected version. Start each stopped service again, for example zeros host service start --profile <folder>.");
    }
    const retry = args.length === 3 && source === "--retry";
    if (dest && (args.length === 2 || retry))
      return console.log("Installed internal host version", serviceAwareUpdate(root, () => publishNext(root, dest, retry), { lock: () => updateLock(root) }));
  }
  const installing = action === "install" && args.length === 3;
  const root = installing ? dest! : dirname(__filename);
  if (installing) {
    inspect(source!, false);
    if (lstatSync(root, { throwIfNoEntry: false })) throw unavailable();
  } else if (__filename !== join(root, "zeros.cjs")) throw unavailable();
  const { lock, owned } = lockHostInstallation(root, installing);
  try {
    if (installing) {
      if (readdirSync(root).some(name => name !== "install.lock")) throw unavailable();
      const version = publish(root, source!, 0, owned);
      owned();
      save(join(root, "zeros.cjs"), read(__filename, 8 * 1024 * 1024), true);
      if (!windows) syncDirectory(root);
      return console.log("Installed internal host version", version);
    }
    const { versions, latest, dir } = installedVersions(root);
    owned();
    if (action === "build-version" && args.length === 1) return console.log("Internal host version", latest);
    // Pairing approval must reach the host that already holds run.lock.
    const holding = (action === "host" && (dest === "relay" || dest === "start")) ||
      (action === "connect" && !hostApprovalCode(args));
    const run = holding || action === "uninstall"
      ? acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, "run.lock") }) : undefined;
    try {
      if (action === "uninstall" && args.length === 1) {
        // Every version is checked before any is removed.
        for (const n of versions) if (inspect(join(root, "build-" + n), true).version !== n) throw unavailable();
        for (const n of versions) removeVersion(join(root, "build-" + n), n, owned);
        writeRejected(root, null);
        unlinkSync(__filename);
        return console.log("Uninstalled internal host. Profiles retained.");
      }
      if (holding && run) process.once("exit", () => run.release());
      createRequire(__filename)(join(dir, "zeros.cjs"));
    } finally { if (!holding) run?.release(); }
  } finally { lock.release(); }
}
try { main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof UpdateRefused ? error.message : "Internal host unavailable. Check the build, folder and running processes.");
  process.exitCode = error instanceof UpdateRefused ? error.exit : 1;
  if (process.connected) process.disconnect();
}
