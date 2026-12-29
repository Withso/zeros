import { candidate, exchangeInstallation, interruptedExchange, removeWindowsWorker, stageInstallationFile, tryInstallation, windowsNodeInUse } from "../../src/engine/host/installation-exchange";
import { transitionFile } from "../../../../scripts/internal-release/standalone.mjs";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { listing, download, type Fetch } from "../../src/engine/host/release-feed";
import { setTimeout as pause } from "node:timers/promises";
import { homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { exchangeList, waitingFile, type ExchangeFile } from "../../../../scripts/internal-release/exchange-files.mjs";
import { diskRefused, ownerAlive } from "../../../../scripts/exclusive-file-lock.mjs";
import { commandHere, nameCommands, removeStartFile } from "../../src/cli-name";
import { hostApprovalCode } from "../../src/engine/host/approval-args";
import { lingering, withoutSystemd } from "../../src/engine/host/service-install";
import { SERVICE_EXIT } from "../../src/engine/host/service-exit";
import { SERVICE_CONFIG_FILE, SERVICE_MARKER_FILE } from "../../src/engine/host/service-marker";
import { acquireHostProfileLock, HostProfileBusyError, HostProfileHeldError } from "../../src/engine/host/profile-lock";
import { readPrivateFile } from "../../src/engine/host/private-file";
import { renamePatiently } from "../../src/engine/host/move-folder";
import { hostProfileLayout } from "../../src/engine/host/profile";
import { WINDOWS_START } from "../../src/engine/host/service-definition";
import { assertWindowsStorage, createPrivateWindowsProfile } from "../../src/engine/host/windows-profile";
import { syncDirectory } from "./controller-identity";
import { checkHostInstallation, lockHostInstallation } from "./host-install";
import { automaticUpdatesOff, READY, readUpdateFile, removeUpdateFile, UPDATE_ENDED, UPDATE_EVERY_MS, UPDATE_FEED, UPDATE_FILES, UPDATE_REQUEST, UPDATE_RESULT, writeUpdateFile } from "../../src/engine/host/update-files";
import { HostVersionSchema, type HostUpdateOutcome } from "@zeros/protocol/remote-host-update";
import { builtPlace, INSTALL_FOLDER } from "../../src/cli-place";
import { PENDING_UPDATE, UPDATE_ID, type UpdateBuild } from "../../src/engine/host/update-record";
import {
  checkPendingUninstall, clearPending, recordServiceStop, serviceAwareUpdate,
  UpdateRefused, type PublishedVersion,
} from "./internal-service-update";

declare const __ZEROS_INTERNAL_ISSUER__: string;
declare const __ZEROS_INTERNAL_STANDALONE__: boolean;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
/** Our public keys that this program knows, with a space between: what one of them signed is ours. Each by the start of its fingerprint, as a record names it. */
const issuers = new Map(__ZEROS_INTERNAL_ISSUER__.split(" ").map(text => Buffer.from(text, "base64"))
  .map(key => [digest(key).slice(0, 16), createPublicKey({ type: "spki", format: "der", key })]));
const windows = process.platform === "win32";
const standalone = typeof __ZEROS_INTERNAL_STANDALONE__ !== "undefined" && __ZEROS_INTERNAL_STANDALONE__;
const runtime = windows ? "node.exe" : "node";
const launcher = windows ? "zeros.cmd" : "zeros";
const bootstrapNames = standalone ? ["bootstrap.json", runtime, "NODE-LICENSE", launcher] : [];
const unavailable = () => new Error("Host package unavailable");
const names = z.enum(["zeros.cjs", "host.cjs", "host-process-supervisor.mjs", "sqlite.node", "pty.node", "terminal.exe", "spawn-helper",
  "claude", "claude.cjs", "codex", "cursor.cjs", "cursor-host.cjs", "LICENSES.txt", "cursor-rg", "cursor-rg.exe", "cursor-sandbox", "cursor-sandbox.exe"]);
const asset = z.strictObject({ name: names, bytes: z.int().positive().max(512 * 1024 * 1024),
  digest: z.string().regex(/^[a-f0-9]{64}$/) });
const manifest = z.tuple([z.literal("zeros.internal.release.v1"), z.literal(process.platform), z.literal(process.arch),
  z.int().positive(), z.array(asset).min(4).max(names.options.length)]);
const bootstrapManifest = z.tuple([z.literal("zeros.internal.bootstrap.v1"), z.literal(process.platform), z.literal(process.arch),
  asset.shape.digest, asset.shape.digest, z.tuple([
    asset.extend({ name: z.literal(runtime) }), asset.extend({ name: z.literal("NODE-LICENSE") }), asset.extend({ name: z.literal(launcher) }),
    // Installations from before it was there have none.
  ]).rest(asset.extend({ name: z.literal(WINDOWS_START) })).refine(files => files.length <= (windows ? 4 : 3))]);

/**
 * The newer form, which Production has from its first package on. This program stays until it's exchanged for the first time,
 * so a later version can bring files, fields and signatures that it doesn't know: it takes any plain file name, reads in
 * the record which file can be started, and passes over the rest.
 */
const plainName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .refine(name => !name.endsWith(".") && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name));
const inventoryOf = (own: string[]) => z.array(asset.extend({ name: plainName, start: z.boolean().optional() }).strip()).min(1).max(256)
  .refine(files => new Set([...own, ...files.map(file => file.name.toLowerCase())]).size === own.length + files.length);
const here = { platform: z.literal(process.platform), arch: z.literal(process.arch) };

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

const envelope = z.union([z.strictObject({ payload: z.string(), signature: z.string() }),
  z.object({ payload: z.string(), signatures: z.array(z.object({ key: z.string(), signature: z.string() })).min(1).max(16) })]);

/** What a record says, once one of our keys has signed it. `newer`: its form. */
function signed(record: Buffer) {
  const said = envelope.parse(JSON.parse(record.toString())), newer = "signatures" in said;
  const by = newer ? said.signatures.map(({ key, signature }) => ({ issuer: issuers.get(key), signature })) : [...issuers.values()].map(issuer => ({ issuer, signature: said.signature }));
  if (!by.some(({ issuer, signature }) => issuer && /^[\w-]{86}$/.test(signature) && Buffer.from(signature, "base64url").toString("base64url") === signature &&
      verify(null, Buffer.from(said.payload), issuer, Buffer.from(signature, "base64url")))) throw unavailable();
  return { record, newer, contents: JSON.parse(said.payload) as unknown };
}

const newerBootstrap = z.tuple([z.literal("zeros.host.bootstrap.v2"), z.object({ ...here, files: inventoryOf(["bootstrap.json"]) })]);
/** The files that `bootstrap.json` names, and the record of the first version, which the older form names too. */
function parseBootstrap(contents: unknown, newer: boolean) {
  if (!newer) {
    const [, , , first, program, files] = bootstrapManifest.parse(contents);
    return { first, program, files };
  }
  const { files } = newerBootstrap.parse(contents)[1], program = files.find(file => file.name === "zeros.cjs");
  const beside = files.filter(file => file !== program), known = [...bootstrapNames.slice(1), ...(windows ? [WINDOWS_START] : [])];
  // It comes with the program that reads it, so it has no name that this one doesn't know.
  if (!program || !bootstrapNames.slice(1).every(name => beside.some(file => file.name === name)) || !beside.every(file => known.includes(file.name))) throw unavailable();
  return { program: program.digest, files: beside };
}

// Services retain this executable path across host updates and rollback.
// A new installation must match the signed release. After replacement the
// bootstrap belongs to a later build, which can itself age out or roll back.
function bootstrap(dir: string, release: (() => Buffer) | null, manager: Buffer) {
  const { record, newer, contents } = signed(read(join(dir, "bootstrap.json")));
  const { first, program, files } = parseBootstrap(contents, newer);
  if ((first && release && first !== digest(release())) || program !== digest(manager)) throw unavailable();
  return [{ name: "bootstrap.json", data: record }, ...files.map(file => ({ name: file.name, data: checked(dir, file) }))];
}

const compatibility = z.strictObject({
  node: z.int().positive(), protocol: z.int().positive(), remote: z.array(z.int().positive()).min(1).max(16),
  schema: z.int().positive(), hostSchema: z.int().positive(),
});
/** Without the app's own protocol: no computer speaks it, and a first program that asks for its number would take no update after its next change. */
const works = compatibility.omit({ protocol: true }).strip();
type Compatibility = z.infer<typeof works>;

function parseUpdate(record: Buffer, release: Buffer) {
  const [, hash, info] = z.tuple([z.literal("zeros.internal.update.v1"), asset.shape.digest, compatibility])
    .parse(signed(record).contents);
  if (hash !== digest(release)) throw unavailable();
  return info;
}

/**
 * What people call that release, in a signed file of its own: every installed updater reads a release's own record strictly
 * and would refuse one that says more.
 */
function titled(title: Buffer, release: string): string | undefined {
  try {
    const [, hash, name] = z.tuple([z.literal("zeros.internal.version.v1"), asset.shape.digest, HostVersionSchema]).parse(signed(title).contents);
    return hash === release ? name : undefined;
  } catch { return undefined; }
}

const newerManifest = z.tuple([z.literal("zeros.host.release.v2"), z.object({ ...here, version: z.int().positive(),
  files: inventoryOf(["release.json", "update.json", "version.json"]), compatibility: works, title: HostVersionSchema.optional().catch(undefined) })]);
/** `newer`: this record says everything. With the older form, what a version works with and its name lie beside it. */
function parseRelease(record: Buffer) {
  const { newer, contents } = signed(record);
  const { version, files, compatibility, title } = newer ? newerManifest.parse(contents)[1] : { ...older(contents), compatibility: undefined, title: undefined };
  const inventory = new Set<string>(files.map(file => file.name));
  // What this program starts. Which other files a version needs is its own matter.
  const needs = newer ? ["zeros.cjs"] : ["zeros.cjs", "host.cjs", "sqlite.node", windows ? "terminal.exe" : "pty.node"];
  if (inventory.size !== files.length || !needs.every(name => inventory.has(name))) throw unavailable();
  return { newer, version, files, inventory, compatibility, title };
}
function older(contents: unknown) {
  const [, , , version, files] = manifest.parse(contents);
  return { version, files: files.map(file => ({ ...file, start: executableAsset(file.name) })) };
}

/** A plain file, or one that another command removed since the folder was listed. */
const passing = (file: string) => lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? true;

/** macOS adds this to a folder someone opens in Finder. */
const finderFile = (dir: string, name: string) => name === ".DS_Store" && passing(join(dir, name));

function inspect(dir: string, installed: boolean) {
  if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory()) throw unavailable();
  if (installed && basename(dir) === READY && !privateStage(dirname(dir), READY)) throw unavailable();
  const record = read(join(dir, "release.json"), RECORD_LIMIT);
  const { newer, version, files, inventory, ...said } = parseRelease(record);
  const beside = (name: string, max: number) => !newer && lstatSync(join(dir, name), { throwIfNoEntry: false }) ? read(join(dir, name), max) : null;
  const update = beside("update.json", 16384), title = beside("version.json", 4096);
  const compatibility = update ? parseUpdate(update, record) : said.compatibility;
  if (installed) {
    if (update) inventory.add("update.json");
    if (title) inventory.add("version.json");
    inventory.add("release.json");
    if (readdirSync(dir).some(name => !inventory.has(name) && !finderFile(dir, name))) throw unavailable();
    if (windows) assertWindowsStorage(dir, [...inventory].map(name => join(dir, name)));
  }
  for (const item of files) checked(dir, item);
  return { record, version, files, update, title, compatibility, name: title ? titled(title, digest(record)) : said.title };
}
const RECORD_LIMIT = 64 * 1024;

function checked(dir: string, item: { name: string; bytes: number; digest: string }) {
  const data = read(join(dir, item.name), item.bytes);
  if (data.length !== item.bytes || digest(data) !== item.digest) throw unavailable();
  return data;
}

function save(path: string, data: Buffer, executable?: boolean, created?: string[]) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL, executable ? 0o700 : 0o600);
  try {
    created?.push(path);
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

const executableAsset = (name: string) =>
  ["spawn-helper", "terminal.exe", "claude", "codex", "cursor-rg", "cursor-sandbox"].includes(name);

function publish(root: string, from: string, release: ReturnType<typeof inspect>, current: number, owned: () => void,
  publication: { version?: number } = {}) {
  const { version, files, record } = release;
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
      save(join(staging, item.name), checked(from, item), item.start, created);
    }
    if (release.update) save(join(staging, "update.json"), release.update, false, created);
    if (release.title && release.name) save(join(staging, "version.json"), release.title, false, created);
    save(join(staging, "release.json"), record, false, created);
    if (!windows) syncDirectory(staging);
    inspect(staging, true);
    requireStaging();
    // A failed rename can leave the new build visible. Only the original
    // staging directory proves the move did not happen.
    publication.version = version;
    renamePatiently(staging, join(root, "build-" + version));
  } catch (error) {
    requireStaging();
    delete publication.version;
    for (const file of created) unlinkSync(file);
    rmdirSync(staging);
    throw error;
  }
  if (!windows) syncDirectory(root);
  return version;
}

// An interrupted publish can leave a private staging directory. Never load or delete its contents.
function privateStage(root: string, name: string) {
  if (name !== READY && (!name.startsWith(".stage-") || !z.uuidv4().safeParse(name.slice(7)).success)) return false;
  const dir = join(root, name);
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || realpathSync.native(dir) !== dir) throw unavailable();
  if (windows) assertWindowsStorage(dir, []);
  else if (stat.uid !== lstatSync(root).uid || (stat.mode & 0o077)) throw unavailable();
  return readdirSync(dir, { withFileTypes: true }).every(entry =>
    entry.isFile() && plainName.safeParse(entry.name).success);
}

/** A lock's unfinished file or recovery fence that an ended run left, or what Finder adds to a folder someone opens. None matters here. */
const incidental = (root: string, name: string) =>
  finderFile(root, name) || ((/^(?:install|run|update)-[0-9a-f-]{36}\.tmp$/.test(name) || /^recovery-[0-9a-f]{64}\.lock$/.test(name)) && passing(join(root, name)));

/** What a command left that was killed while it wrote one of the installation's small files. */
function unfinished(root: string, name: string) {
  const [start, file, id, end, ...more] = name.split(".");
  return start === "" && end === "tmp" && !more.length && z.uuidv4().safeParse(id).success &&
    [PENDING_UPDATE, UPDATE_ID, REJECTED, ...UPDATE_FILES].includes(file!) && passing(join(root, name));
}

/** What a later version puts here: this program doesn't know it and lets it be. It goes with an uninstall. */
const laterOnes = (name: string) => name.startsWith(".zeros-");
/** What may still lie here once the program is gone. */
const leftover = (root: string, name: string) => incidental(root, name) || laterOnes(name);

function installedVersions(root: string, removing = false) {
  const entries = readdirSync(root).filter(name => !laterOnes(name));
  if (!bootstrapNames.every(name => entries.includes(name))) throw unavailable();
  const fixed = ["install.lock", "run.lock", UPDATE_LOCK, "zeros.cjs", ...(windows && standalone ? [WINDOWS_START] : []), REJECTED, POLICY, READY, ...UPDATE_FILES, ...bootstrapNames];
  if (removing && (entries.includes(PENDING_UPDATE) || entries.includes(UPDATE_ID))) checkPendingUninstall(root);
  const versions = entries.filter(name => !fixed.includes(name) && !incidental(root, name) && name !== PENDING_UPDATE && name !== UPDATE_ID &&
    !unfinished(root, name) && (removing || !privateStage(root, name))).map(name => {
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
  return { versions, latest, dir, digest: digest(manifest.record), compatibility: manifest.compatibility };
}

/** A version as people know it: the app's own number for a released one. */
const called = (root: string, version: number) =>
  builtPlace ? `${builtPlace.title} ${inspect(join(root, "build-" + version), true).name ?? version}` : `internal host version ${version}`;

/** The run lock, which a running host holds. */
function nothingRuns(root: string) {
  try { return acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, "run.lock") }); } catch (error) {
    if (!(error instanceof HostProfileHeldError)) throw error;
    throw new UpdateRefused("A host or a connection is running from this installation. Stop it first: with Ctrl-C in its terminal, or a service with zeros host service stop. Then run this again.");
  }
}

/** Runs `step` holding the installation lock and the run lock. */
function locked<T>(root: string, step: (owned: () => void, latest: number) => T): T {
  const { lock, owned } = lockHostInstallation(root, false);
  try {
    const { latest } = installedVersions(root);
    owned();
    const run = nothingRuns(root);
    try { return step(owned, latest); } finally { run.release(); }
  } finally { lock.release(); }
}

/** Removes one version's verified files and folder. */
function removeVersion(path: string, n: number, owned: () => void) {
  const release = inspect(path, true);
  if (release.version !== n) throw unavailable();
  owned();
  for (const file of release.files) unlinkSync(join(path, file.name));
  if (release.update) unlinkSync(join(path, "update.json"));
  if (release.title) unlinkSync(join(path, "version.json"));
  unlinkSync(join(path, "release.json"));
  if (readdirSync(path).some(name => finderFile(path, name))) unlinkSync(join(path, ".DS_Store"));
  rmdirSync(path);
}

/** A version an update rolled back, so a later update does not loop on it. */
const REJECTED = "rejected-build";
const rejectedRecord = z.object({ version: z.int().positive(), at: z.iso.datetime() });

function readRejected(root: string) {
  let text: Buffer;
  try { text = read(join(root, REJECTED)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return rejectedRecord.parse(JSON.parse(text.toString()));
}

function writeRejected(root: string, version: number | null) {
  if (version === null) {
    try { unlinkSync(join(root, REJECTED)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  } else {
    const temp = join(root, "." + REJECTED + "." + randomUUID() + ".tmp");
    save(temp, Buffer.from(JSON.stringify({ version, at: new Date().toISOString() })));
    renameSync(temp, join(root, REJECTED));
  }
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
    // A crash during cleanup must not leave a partially deleted build selected by the launcher.
    const retired = join(root, ".stage-" + randomUUID());
    owned();
    renamePatiently(path, retired);
    if (!windows) syncDirectory(root);
    removeVersion(retired, newest, owned);
    if (!windows) syncDirectory(root);
  });
}

/**
 * Publishes `source` as the next version. A version an update rolled back is
 * refused unless `retry`. `reject` records it, then takes back exactly that
 * version while it is still the newest.
 */
function publishNext(root: string, source: string, retry: boolean, expected?: UpdateBuild, activate?: () => void): PublishedVersion {
  // Keep the outcome through both lock releases, which can fail after publication.
  const publication: { version?: number } = {};
  try {
    return locked(root, (owned, latest) => {
      const rejected = readRejected(root);
      const next = inspect(source, !!activate);
      if (expected && (next.version !== expected.version || digest(next.record) !== expected.digest)) throw unavailable();
      if (rejected?.version === next.version && !retry) {
        throw new UpdateRefused(`Version ${next.version} was rolled back at ${rejected.at} because a service did not serve on it. ` +
          "Add --retry to try it again.");
      }
      const { version } = next;
      if (activate) {
        const current = inspect(join(root, "build-" + latest), true);
        if (version <= latest || !next.compatibility || !current.compatibility ||
            !compatible(current.compatibility, next.compatibility)) throw unavailable();
        owned();
        activate();
        publication.version = version;
        renamePatiently(source, join(root, "build-" + version));
        if (!windows) syncDirectory(root);
      } else publish(root, source, next, latest, owned, publication);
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

function releases(root: string, source: string) {
  return {
    current(previous?: UpdateBuild) {
      const { lock, owned } = lockHostInstallation(root, false);
      try {
        const installed = installedVersions(root);
        if (previous && previous.version !== installed.latest &&
            (installed.versions.at(-2) !== previous.version ||
             digest(inspect(join(root, "build-" + previous.version), true).record) !== previous.digest)) throw unavailable();
        owned();
        return { version: installed.latest, digest: installed.digest };
      } finally { lock.release(); }
    },
    candidate() {
      const next = inspect(source, false);
      return { version: next.version, digest: digest(next.record) };
    },
    accept(version: number) {
      const rejected = readRejected(root);
      if (rejected && version >= rejected.version) writeRejected(root, null);
    },
    reject(expected: UpdateBuild) {
      const made = locked(root, (owned, latest) => {
        const path = join(root, "build-" + latest);
        if (latest !== expected.version || digest(inspect(path, true).record) !== expected.digest) throw unavailable();
        const stat = lstatSync(path, { bigint: true });
        owned();
        writeRejected(root, latest);
        return { version: latest, dev: stat.dev, ino: stat.ino };
      });
      rollBack(root, made);
    },
  };
}

const POLICY = "update-policy.json";
const policy = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(false), port: z.int().optional(), feed: z.string().optional() }),
  z.strictObject({
    enabled: z.literal(true), port: z.int().min(1).max(65535).optional(), feed: z.url({ protocol: /^https$/ }).max(2048).optional(), hourUTC: z.int().min(0).max(23).optional(),
    deferUntil: z.iso.datetime().optional(),
  }).refine(({ port, feed }) => (port === undefined) !== (feed === undefined)),
]);
/** Where releases come from: an HTTPS folder, or a loopback port for tests. `listed`: the packages of a released build, see `listing`. */
type Feed = URL | number | { listed: URL };

/** For a released build only when to look: where is built in. A later version may say more here. */
const schedule = z.object({ enabled: z.boolean(), hourUTC: z.int().min(0).max(23).optional(), deferUntil: z.iso.datetime().optional() });

/** `pressed`: somebody asked for it, so no time or date holds it back. */
function readPolicy(root: string, pressed = false) {
  const text = readPrivateFile(root, POLICY, 4096);
  const built = builtPlace && { listed: new URL(builtPlace.packages) };
  if (text === null) return built && { text, feed: built };
  const { feed, port, ...configured } = { feed: undefined, port: undefined, ...(built ? schedule : policy).parse(JSON.parse(text)) };
  if (!configured.enabled) return null;
  if (!pressed && ((configured.deferUntil && Date.parse(configured.deferUntil) > Date.now()) ||
      (configured.hourUTC !== undefined && configured.hourUTC !== new Date().getUTCHours()))) return "deferred";
  return { text, feed: built ?? (feed ? new URL(feed.replace(/\/?$/, "/")) : port!) };
}

const fetching = async (feed: Feed, signal: AbortSignal): Promise<Fetch> => typeof feed === "object" && "listed" in feed ? listing(feed.listed, signal)
  : (name, limit) => download(feed, name, limit, signal);

function compatible(active: Compatibility, next: Compatibility) {
  return active.node === 24 && active.node === next.node &&
    // A version that migrates a database and fails is undone, so a newer schema needs nobody there.
    active.schema <= next.schema && active.hostSchema <= next.hostSchema &&
    active.remote.every(version => next.remote.includes(version));
}

/** The feed's release when it is newer and this installation can take it. */
async function newest(root: string, fetch: Fetch) {
  const current = installedVersions(root);
  const active = current.compatibility;
  if (!active) throw new UpdateRefused("This build lacks signed compatibility information. Use a manual update.");
  const release = await fetch("release.json", RECORD_LIMIT);
  const { newer, version, files, ...said } = parseRelease(release);
  if (version < current.latest || (version === current.latest && digest(release) !== current.digest)) throw unavailable();
  if (version === current.latest) return null;
  const metadata = newer ? null : await fetch("update.json", 16384);
  if (!compatible(active, metadata ? parseUpdate(metadata, release) : said.compatibility!)) throw new UpdateRefused("The update is incompatible with installed clients or storage.");
  // Without it the release has only its number.
  const title = newer ? null : await fetch("version.json", 4096).catch(() => null), name = title ? titled(title, digest(release)) : said.title;
  return { version, files, release, metadata, name, title: name ? title : null };
}

async function stageUpdate(root: string, feed: Feed, owned: () => void, retry: boolean) {
  const signal = AbortSignal.timeout(30 * 60_000);
  const fetch = await fetching(feed, signal), next = await newest(root, fetch);
  writeUpdateFile(root, UPDATE_FEED, { version: next?.version ?? null, at: Date.now(), ...(next?.name && { name: next.name }) });
  if (!next) return null;
  const { version, files, release, metadata, name, title } = next;
  if (!retry && readRejected(root)?.version === version) throw new UpdateRefused(`Version ${version} was rejected. Use a manual update to retry.`);
  const ready = join(root, READY);
  owned();
  if (lstatSync(ready, { throwIfNoEntry: false })) {
    const cached = inspect(ready, true);
    if (cached.record.equals(release) && (cached.update && metadata ? cached.update.equals(metadata) : cached.update === metadata)) return { source: ready, version, name };
    const retired = join(root, ".stage-" + randomUUID());
    owned();
    renamePatiently(ready, retired);
    removeVersion(retired, cached.version, owned);
  }
  const staging = join(root, ".stage-" + randomUUID());
  if (windows) createPrivateWindowsProfile(staging);
  else mkdirSync(staging, { mode: 0o700 });
  const made = lstatSync(staging, { bigint: true });
  const check = () => {
    owned();
    const now = lstatSync(staging, { bigint: true });
    if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino) throw unavailable();
  };
  const created: string[] = [];
  try {
    for (const item of files) {
      const data = await fetch(item.name, item.bytes);
      if (data.length !== item.bytes || digest(data) !== item.digest) throw unavailable();
      check();
      save(join(staging, item.name), data, item.start, created);
    }
    save(join(staging, "release.json"), release, false, created);
    if (metadata) save(join(staging, "update.json"), metadata, false, created);
    if (title) save(join(staging, "version.json"), title, false, created);
    inspect(staging, true);
    if (!windows) syncDirectory(staging);
    check();
    renamePatiently(staging, ready);
  } catch (error) {
    check();
    for (const file of created) unlinkSync(file);
    rmdirSync(staging);
    throw error;
  }
  if (!windows) syncDirectory(root);
  return { source: ready, version, name };
}

/** One run, as the system starts it at sign-in and at night: ends an interrupted update, then installs a newer release if somebody pressed Update or it is time to look. */
async function automaticUpdate(root: string) {
  const unlock = updateLock(root);
  try {
    if (lstatSync(join(root, PENDING_UPDATE), { throwIfNoEntry: false })) {
      const version = serviceAwareUpdate(root, () => { throw unavailable(); },
        { releases: releases(root, join(root, READY)), recoverOnly: true });
      return console.log(`Recovered ${called(root, version)}`);
    }
    // After a reboot the exit hook itself may never have run.
    if (lstatSync(join(root, waitingFile("restart")), { throwIfNoEntry: false })) {
      resumeServices(root);
      return;
    }
    const pressed = !!readUpdateFile(root, UPDATE_REQUEST);
    try { await installNewest(root, pressed); } catch (error) {
      // A press waits for work that still runs. Anything else would keep it waiting for good, so whoever pressed hears of it.
      const waits = error instanceof UpdateRefused && (error.busy || !error.exit);
      if (pressed && !waits && readUpdateFile(root, UPDATE_REQUEST)) ended(root, pressed, diskRefused(error) ? "no-space" : "failed");
      throw error;
    }
  } finally { unlock(); }
}

/** Says how a run ended, and takes the press away. `release`: what it was about, once that is known. */
function ended(root: string, pressed: boolean, outcome: HostUpdateOutcome, release?: { version: number; name?: string }) {
  try {
    writeUpdateFile(root, UPDATE_ENDED, { at: Date.now() });
    if (!pressed) return;
    const feed = readUpdateFile(root, UPDATE_FEED);
    const { version, name } = release ?? { version: feed?.version ?? installedVersions(root).latest, name: feed?.name };
    writeUpdateFile(root, UPDATE_RESULT, { outcome, at: Date.now(), version, ...(name && { name }) });
  } finally { if (pressed) removeUpdateFile(root, UPDATE_REQUEST); }
}

async function installNewest(root: string, pressed: boolean) {
  const configured = readPolicy(root);
  if (!configured) {
    if (pressed) ended(root, pressed, "failed");
    return console.log("Automatic updates disabled.");
  }
  if (!pressed) {
    if (automaticUpdatesOff(root)) return console.log("Automatic updates are off for this computer.");
    if (configured === "deferred") return console.log("Automatic update deferred.");
    const last = readUpdateFile(root, UPDATE_ENDED), age = last && Date.now() - last.at;
    if (age !== null && age >= 0 && age < UPDATE_EVERY_MS) return console.log("No update is due.");
  }
  const policyNow = () => readPolicy(root, pressed);
  const chosen = policyNow();
  if (!chosen || chosen === "deferred") return;
  const { lock, owned } = lockHostInstallation(root, false);
  lock.release();
  let staged: Awaited<ReturnType<typeof stageUpdate>>;
  try { staged = await stageUpdate(root, chosen.feed, owned, pressed); } catch (error) {
    if (pressed && !(error instanceof UpdateRefused) && !diskRefused(error)) ended(root, pressed, "download-failed");
    throw error;
  }
  if (!staged) {
    writeUpdateFile(root, UPDATE_ENDED, { at: Date.now() });
    if (pressed) removeUpdateFile(root, UPDATE_REQUEST);
    return console.log("No newer compatible version.");
  }
  const { source, version } = staged;
  const confirm = () => {
    const now = policyNow();
    if (!now || now === "deferred" || now.text !== chosen.text || (pressed && !readUpdateFile(root, UPDATE_REQUEST))) throw new UpdateRefused("Automatic update deferred.", 0);
    owned();
  };
  confirm();
  const before = readRejected(root);
  try {
    serviceAwareUpdate(root, expected => publishNext(root, source, pressed, expected, confirm),
      { releases: releases(root, source), beforeStop: confirm, byItself: !pressed });
  } catch (error) {
    // Rejected in this run, not in an earlier one.
    const rejected = readRejected(root);
    if (rejected?.version === version && rejected.at !== before?.at) ended(root, pressed, "not-started", staged);
    throw error;
  }
  ended(root, pressed, "updated", staged);
  console.log(`Installed ${called(root, version)}`);
  removeOlder(root);
}

/** A standalone installation needs only the current build and the one before it. */
function removeOlder(root: string) {
  try {
    const { lock, owned } = lockHostInstallation(root, false);
    try {
      for (const n of installedVersions(root).versions.slice(standalone ? 0 : 1, -2)) {
        const retired = join(root, ".stage-" + randomUUID());
        owned();
        renameSync(join(root, "build-" + n), retired);
        removeVersion(retired, n, owned);
      }
      if (!windows) syncDirectory(root);
    } finally { lock.release(); }
  } catch { console.error("An older version could not be removed. The next update tries again."); }
}

/** Asks the feed what is new, for a host that shows it. Installs nothing. */
async function checkFeed(root: string) {
  const configured = readPolicy(root, true);
  if (!configured || configured === "deferred") return;
  const next = await newest(root, await fetching(configured.feed, AbortSignal.timeout(30_000)));
  writeUpdateFile(root, UPDATE_FEED, { version: next?.version ?? null, at: Date.now(), ...(next?.name && { name: next.name }) });
}

function installFiles(root: string, source: string) {
  const install = inspect(source, false);
  if (lstatSync(root, { throwIfNoEntry: false })) throw unavailable();
  const manager = read(__filename, 8 * 1024 * 1024);
  const support = standalone ? bootstrap(source, () => install.record, manager) : [];
  const { lock, owned } = lockHostInstallation(root, true);
  try {
    if (readdirSync(root).some(name => name !== "install.lock")) throw unavailable();
    const version = publish(root, source, install, 0, owned);
    owned();
    save(join(root, "zeros.cjs"), manager, true);
    for (const file of support) {
      owned();
      save(join(root, file.name), file.data, file.name === runtime || file.name === launcher || file.name === WINDOWS_START);
    }
    if (windows && standalone) assertWindowsStorage(root, ["zeros.cjs", ...support.map(file => file.name)].map(name => join(root, name)));
    if (!windows) syncDirectory(root);
    return version;
  } finally { lock.release(); }
}

/** Windows removes no program that runs, and reads a command file line by line. So the start file removes its Node and itself, last. */
const stillRuns = (name: string) => windows && (name === runtime || name === launcher);

/** Whether `root` is missing, or an uninstall left nothing in it. Its own private folder is checked before anything in it is trusted. */
function emptiedByUninstall(base: string, root: string, check: (dir: string, privateMode: boolean) => void) {
  try {
    check(base, true);
    // Without a profile, another installer may have made this folder a moment ago.
    if (!lstatSync(root, { throwIfNoEntry: false })) return readdirSync(base).some(name => PROFILE.test(name));
    check(root, true);
    const names = readdirSync(root);
    if (!names.every(name => leftover(root, name) || stillRuns(name))) return false;
    for (const name of names) rmSync(join(root, name), { recursive: true, force: true });
    return true;
  } catch { return false; }
}

/** Its folder in the account's home. A released build never touches one made for Dev, nor the folder `.zeros-<channel>`, which is the app's. */
const HOME = INSTALL_FOLDER;

/** The folders that `installUser` made, once nothing is left in them. A folder that somebody else chose stays. */
function removeEmptied(root: string) {
  const base = dirname(root);
  if (basename(root) !== "install" || basename(base) !== HOME) return;
  try {
    // Beside files that nobody here made, a missing folder would keep the next installation out.
    const beside = readdirSync(base).filter(name => name !== basename(root) && !finderFile(base, name));
    if (beside.length && !beside.some(name => PROFILE.test(name))) return;
    for (const dir of [root, base]) {
      const names = readdirSync(dir);
      if (!names.every(name => dir === root ? leftover(root, name) || stillRuns(name) : finderFile(base, name))) return;
      for (const name of names) if (!stillRuns(name)) rmSync(join(dir, name), { recursive: true, force: true });
      rmdirSync(dir);
    }
  } catch { /* It is gone already, or somebody installs again. */ }
}

function installUser() {
  const home = realpathSync.native(homedir());
  const base = join(home, HOME), root = join(base, "install"), profile = join(base, "profile");
  const check = (dir: string, privateMode: boolean) => {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || realpathSync.native(dir) !== dir) throw unavailable();
    if (windows) {
      if (privateMode) assertWindowsStorage(dir, []);
    } else if (stat.uid !== process.getuid?.() || (stat.mode & (privateMode ? 0o077 : 0o022))) throw unavailable();
  };
  check(home, false);
  const kept = !!lstatSync(base, { throwIfNoEntry: false });
  // Uninstall keeps the profile, and leaves an empty folder or only its own finished locks where the program was.
  const removed = kept && emptiedByUninstall(base, root, check);
  const reuse = kept && !removed, source = dirname(__filename);
  let updated = false;
  if (reuse) {
    let current: number;
    try {
      check(base, true);
      check(root, true);
      if (interruptedExchange(read(join(root, launcher), 64 * 1024).toString())) finishInstallation(root, { source });
      const { latest } = installedVersions(root);
      bootstrap(root, null, read(join(root, "zeros.cjs"), 8 * 1024 * 1024));
      current = latest;
    } catch (error) {
      if (windows && error instanceof UpdateRefused) throw error;
      throw new UpdateRefused(`Installation in progress or existing folder unverified. Check ${HOME} before retrying.`);
    }
    // The same command again brings the newer version it has loaded, as `update` does: with the services here, and with its own words.
    if (inspect(source, false).version > current) {
      const { status } = spawnSync(join(root, runtime), ["--no-global-search-paths", join(root, "zeros.cjs"), "update", source], { stdio: "inherit", windowsHide: true });
      if (status !== 0) { process.exitCode = status ?? 1; return; }
      updated = true;
    }
  } else {
    const staged = join(source, "verified");
    installFiles(staged, source);
    // Reserve a new parent only after the whole installation, including its runtime, is durable.
    try {
      if (removed) { if (lstatSync(root, { throwIfNoEntry: false })) rmdirSync(root); }
      else if (windows) createPrivateWindowsProfile(base);
      else mkdirSync(base, { mode: 0o700 });
    } catch (error) {
      if (lstatSync(base, { throwIfNoEntry: false })) throw new UpdateRefused("Installation in progress. Retry after it finishes.");
      throw error;
    }
    try {
      renamePatiently(staged, root);
    } catch (error) {
      if (!removed) rmdirSync(base);
      throw error;
    }
    if (!windows) syncDirectory(base);
  }
  const quote = (path: string) => "'" + path.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const did = updated ? "Updated" : reuse ? "Reused" : "Installed", { latest } = installedVersions(root);
  if (builtPlace) return console.log(`${did} ${called(root, latest)}. Next run: ${commandHere(join(root, launcher))} setup`);
  const verb = lstatSync(profile, { throwIfNoEntry: false }) ? "status" : "init";
  console.log(`${did} Zeros. Next run ${windows ? "& " : ""}${quote(join(root, launcher))} host ${verb} --profile ${quote(profile)}`);
}

const PROGRAM_LIMIT = 8 * 1024 * 1024;

/** The files that belong to the signed list which will count once an exchange has ended. */
function nextFiles(root: string) {
  const next = (name: string, max?: number, installed = name) => {
    const staged = join(root, waitingFile(name));
    return read(lstatSync(staged, { throwIfNoEntry: false }) ? staged : join(root, installed), max);
  };
  const { newer, contents } = signed(next("bootstrap.json"));
  const { first, program, files } = parseBootstrap(contents, newer), manager = next("manager.cjs", PROGRAM_LIMIT, "zeros.cjs");
  if (digest(manager) !== program) throw unavailable();
  return { first, files: [...files, { name: "manager.cjs", bytes: manager.length, digest: program }] };
}

/** A staged manager uses its own issuers to read the proposed installation. The
 * caller owns the installation lock and kills this process after one minute.
 * `target`: the version whose files these are. An install line can bring them before the version itself. */
function tryInstallationHere(root: string, target: number) {
  const { versions, latest } = installedVersions(root);
  const { first, files } = nextFiles(root), program = digest(read(__filename, PROGRAM_LIMIT));
  let pins: ExchangeFile[] | null = files;
  if (versions.includes(target)) {
    const dir = join(root, "build-" + target);
    if (first && first !== digest(inspect(dir, true).record)) throw unavailable();
    pins = exchangeList(read(join(dir, "zeros.cjs"), PROGRAM_LIMIT), process.platform);
  }
  if (files.length !== pins?.length) throw unavailable();
  for (const pin of pins) {
    const file = files.find(item => item.name === pin.name);
    if (pin.name === "manager.cjs") {
      if (pin.digest !== program) throw unavailable();
    } else if (!file || file.digest !== pin.digest || file.bytes !== pin.bytes) throw unavailable();
    const waiting = waitingFile(pin.name);
    checked(root, { ...pin, name: lstatSync(join(root, waiting), { throwIfNoEntry: false }) ? waiting :
      pin.name === "manager.cjs" ? "zeros.cjs" : pin.name });
  }

  for (const version of versions) {
    const folder = join(root, "build-" + version);
    const build = inspect(folder, true);
    if (build.version !== version) throw unavailable();
    if (version !== latest && version !== versions.at(-2)) continue;
    if (build.compatibility?.node !== Number(process.versions.node.split(".")[0])) throw unavailable();
    for (const name of ["sqlite.node", windows ? "terminal.exe" : "pty.node"]) {
      if (!build.files.some(item => item.name === name)) throw unavailable();
      const file = join(folder, name);
      if (name === "terminal.exe") {
        // With no arguments the terminal helper reports usage and starts nothing.
        if (spawnSync(file, [], { timeout: 5000, windowsHide: true }).status !== 2) throw unavailable();
      } else if (!Object.keys(createRequire(__filename)(file)).length) throw unavailable();
    }
    // Run the version's own entry point, including its launcher and host bundle.
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-trial-")));
    try {
      const result = spawnSync(process.execPath, ["--no-global-search-paths", join(folder, "zeros.cjs"), "agents", "--help"], {
        cwd: home, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true,
        env: {
          HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
          XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
          ...(windows ? { SystemRoot: process.env.SystemRoot } : { PATH: "/usr/bin:/bin" }),
        },
      });
      if (result.error || result.status !== 0 || !result.stdout.includes("agents list")) throw unavailable();
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  console.log(JSON.stringify({ versions }));
}

/** The released version stages files, then hands off to a worker that can
 * outlive the serving host. Recheck everything after taking the update lock. */
function replaceInstallation(root: string) {
  const unlock = updateLock(root);
  try {
    const available = () => {
      const policy = readPolicy(root);
      if (!policy || policy === "deferred" || automaticUpdatesOff(root) ||
          [PENDING_UPDATE, UPDATE_REQUEST, READY].some(name => lstatSync(join(root, name), { throwIfNoEntry: false })))
        throw new UpdateRefused("Installation file update deferred.");
    };
    available();
    const { latest, dir, versions } = installedVersions(root);
    const files = exchangeList(read(join(dir, "zeros.cjs"), 8 * 1024 * 1024), process.platform);
    if (!files || digest(read(__filename, 8 * 1024 * 1024)) !== files.find(file => file.name === "manager.cjs")!.digest)
      throw unavailable();
    const manager = read(join(root, "zeros.cjs"), 8 * 1024 * 1024);
    const previous = bootstrap(root, null, manager);
    const before = { node: digest(previous.find(file => file.name === runtime)!.data), program: digest(manager) };
    tryInstallation(root, files, versions);
    serviceAwareUpdate(root, () => locked(root, (owned, current) => {
      if (current !== latest) throw unavailable();
      exchangeInstallation({ root, files, versions, before, owned });
      return { version: latest, reject() { throw unavailable(); } };
    }), { byItself: true, beforeStop: available, installationFiles: true });
  } finally { unlock(); }
}

/**
 * What an interrupted exchange still has to do. `source`: a package that can help where files are lost or damaged. The version whose
 * exchange it is supplies those. A newer one puts all of its own files in place, since those of two versions never go together.
 */
function remaining(root: string, source?: string) {
  const current = read(join(root, launcher), 64 * 1024).toString(), pending = interruptedExchange(current);
  if (!pending) return;
  const { target, before, after } = pending, { versions, latest, digest: newest } = installedVersions(root);
  if (current !== transitionFile(process.platform, before, after, target) || lstatSync(join(root, PENDING_UPDATE), { throwIfNoEntry: false })) throw unavailable();
  const loaded = source ? { dir: source, ...inspect(source, false) } : undefined;
  const there = (file: ExchangeFile) => { try { return !!candidate(root, file); } catch { return false; } };
  const supplies = new Map<string, Buffer>();
  const supply = (from: NonNullable<typeof loaded>, files: ExchangeFile[]) => {
    const [record] = bootstrap(from.dir, () => from.record, read(join(from.dir, "manager.cjs"), PROGRAM_LIMIT));
    for (const file of files) {
      const data = checked(from.dir, file);
      if (!there(file)) supplies.set(file.name, data);
    }
    supplies.set("bootstrap.json", record!.data);
  };
  const same = (files: ExchangeFile[]) => files.find(file => file.name === runtime)?.digest === after.node && files.find(file => file.name === "manager.cjs")?.digest === after.program;

  let files: ExchangeFile[] | null = null;
  if (versions.includes(target)) {
    const dir = join(root, "build-" + target), build = inspect(dir, true);
    files = exchangeList(read(join(dir, "zeros.cjs"), PROGRAM_LIMIT), process.platform);
    if (build.version !== target || !files || !same(files)) throw unavailable();
    if (loaded?.record.equals(build.record)) supply(loaded, files);
  }
  try {
    const next = nextFiles(root).files;
    // A newer package began this one, or that version is no longer kept. Its list is signed as well.
    if (!files && same(next)) files = next;
    if (files?.every(file => there(file) && next.some(({ name, digest }) => name === file.name && digest === file.digest))) return { files, versions, target, before, supplies };
  } catch { /* The list itself is lost or damaged. */ }
  if (supplies.size) return { files: files!, versions, target, before, supplies };

  const own = loaded && exchangeList(read(join(loaded.dir, "zeros.cjs"), PROGRAM_LIMIT), process.platform);
  if (!own || (loaded.version <= latest && digest(loaded.record) !== newest)) throw unavailable();
  const pair = { node: digest(read(join(root, runtime), 512 * 1024 * 1024)), program: digest(read(join(root, "zeros.cjs"), PROGRAM_LIMIT)) };
  if (![before.node, after.node].includes(pair.node) || ![before.program, after.program].includes(pair.program)) throw unavailable();
  supply(loaded, own);
  return { files: own, versions, target: loaded.version, before: pair, supplies };
}

/**
 * `source`: as above. `services`: the worker of a host, which may stop the services on Windows, where they hold Node. Whoever types a
 * command never stops them: then it is finished only if nothing runs, or once Node is exchanged.
 */
function finishInstallation(root: string, { source, services }: { source?: string; services?: boolean } = {}) {
  const unlock = updateLock(root), patience = services ? undefined : 1_000;
  try {
    const rest = remaining(root, source);
    if (!rest) return;
    const { supplies, ...exchange } = rest;
    const finish = (owned: () => void) => {
      for (const [name, data] of supplies) {
        owned();
        stageInstallationFile(root, name, data);
      }
      exchangeInstallation({ root, ...exchange, owned, patience });
    };
    // Once Node is exchanged, nothing has to stop for the rest.
    const waiting = windows && (supplies.has(runtime) || lstatSync(join(root, waitingFile(runtime)), { throwIfNoEntry: false }));
    if (waiting && services) {
      // A service may already have come back on the mixed pair after a reboot.
      resumeServices(root);
      serviceAwareUpdate(root, () => locked(root, (owned, latest) => {
        finish(owned);
        return { version: latest, reject() { throw unavailable(); } };
      }), { byItself: true, installationFiles: true });
      return;
    }
    if (waiting) return locked(root, owned => {
      // Before the trial, which takes seconds: the typed command waits for this.
      try { windowsNodeInUse(root, patience); } catch { throw halfUpdated(); }
      finish(owned);
    });
    const held = lockHostInstallation(root, false);
    try { finish(held.owned); } finally { held.lock.release(); }
  } finally { unlock(); }
}

const halfUpdated = () => new UpdateRefused("An update of Zeros isn't finished. Close every other Zeros command, then run this again. If that doesn't help, run the install command once more.");

function resumeServices(root: string) {
  if (lstatSync(join(root, PENDING_UPDATE), { throwIfNoEntry: false })) throw unavailable();
  serviceAwareUpdate(root, () => { throw unavailable(); }, { installationFiles: true, recoverOnly: true });
}

/** systemd's exit hook and the detached Mac or Windows parent outlive the worker.
 * An explicit stop may get the update lock first. Let it finish recording
 * that choice before reading the list of services to bring back. */
function restoreInstallation(root: string) {
  const until = performance.now() + 60_000;
  let unlock;
  for (;;) {
    try { unlock = updateLock(root); break; } catch (error) {
      if (!(error instanceof UpdateRefused) || performance.now() >= until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  try {
    resumeServices(root);
    if (basename(__filename) === waitingFile("restart-program")) unlinkSync(__filename);
  } finally { unlock(); }
}

function main(args: string[]) {
  if (process.versions.node.split(".")[0] !== "24") throw unavailable();
  const [action, dest, source] = args;
  if (standalone && action === "--restore-installation" && args.length === 1 && basename(__filename) === waitingFile("restart-program"))
    return restoreInstallation(dirname(__filename));
  const program = basename(__filename);
  const staged = program === waitingFile("manager.cjs") || program === "zeros.cjs";
  if (standalone && (windows ? program === waitingFile("worker-program") : staged)) {
    const root = dirname(__filename);
    if (windows && action === "--finish" && args.length === 1) return finishInstallation(root);
    if (action === "--exchange-installation" || action === "--finish-installation") {
      if (args.length === 2 && dest === "--supervise") {
        const child = spawnSync(process.execPath, ["--no-global-search-paths", __filename, action], { stdio: "inherit", windowsHide: true });
        if (child.status !== 0) {
          restoreInstallation(root);
          process.exitCode = child.status ?? 1;
        }
        return;
      }
      if (args.length === 1) return action === "--exchange-installation" ? replaceInstallation(root) : finishInstallation(root, { services: true });
    }
  }
  if (standalone && staged && action === "--try-installation" && args.length === 2 && /^[1-9][0-9]*$/.test(dest!))
    return tryInstallationHere(dirname(__filename), Number(dest));
  if (standalone && windows && program === "zeros.cjs" && lstatSync(join(dirname(__filename), waitingFile("worker-node")), { throwIfNoEntry: false })) {
    const root = dirname(__filename);
    try {
      const unlock = updateLock(root);
      try { removeWindowsWorker(root); } finally { unlock(); }
    } catch { /* The worker may still be running. Retry on the next command. */ }
  }
  if (action === "update" && __filename === join(dirname(__filename), "zeros.cjs")) {
    const root = dirname(__filename);
    if (dest === "--automatic") {
      const detached = args.length === 3 && source === "--detached";
      if (args.length !== 2 && !detached) throw unavailable();
      if (!windows || detached) return automaticUpdate(root);
      // A task on Windows has a console window, and closing it would end an update half way.
      spawn(process.execPath, [...process.execArgv, __filename, ...args, "--detached"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      return;
    }
    if (args.length === 2 && dest === "--check") return checkFeed(root);
    if (args.length === 2 && dest === "--roll-back") {
      const release = updateLock(root);
      try {
        if (lstatSync(join(root, PENDING_UPDATE), { throwIfNoEntry: false }))
          throw new UpdateRefused("Retry the interrupted update with its release directory to recover the services first.", 8);
        rollBack(root);
      } finally { release(); }
      return console.log("Removed the rejected version. Start each stopped service again, for example zeros host service start --profile <folder>.");
    }
    const retry = args.length === 3 && source === "--retry";
    if (dest && (args.length === 2 || retry))
      return console.log(`Installed ${called(root, serviceAwareUpdate(root, expected => publishNext(root, dest, retry, expected),
        { lock: () => updateLock(root), releases: releases(root, dest) }))}`);
  }
  if (action === "install-user" && args.length === 1 && standalone && basename(__filename) === "manager.cjs")
    return installUser();
  if (action === "install" && args.length === 3)
    return console.log(`Installed ${called(dest!, installFiles(dest!, source!))}`);
  const root = dirname(__filename);
  if (__filename !== join(root, "zeros.cjs")) throw unavailable();
  const stopping = (action === "host" || action === "mirror") && dest === "service" && (source === "stop" || source === "disable");
  if (stopping || (action === "host" && dest === "stop")) return stopAfterUpdate(root, args);
  const leaving = action === "uninstall" && args.length === 1, added = leaving && stillAdded(root);
  // The start file couldn't finish an exchange first. The services stay until it can: the files don't belong together yet.
  if (leaving && standalone && windows && interruptedExchange(read(join(root, launcher), 64 * 1024).toString())) {
    nothingRuns(root).release();
    throw halfUpdated();
  }
  if (leaving && builtPlace) endServices(root);
  runInstalled(root, args);
  if (leaving) removeEmptied(root);
  if (leaving && builtPlace && process.platform === "linux" && !withoutSystemd() && lingering())
    console.log("This account's programs still keep running after you sign out. If nothing else here needs that: loginctl disable-linger");
  if (added) console.log("This computer may still be in your Zeros account. Remove it there, under Settings › Machines.");
}

const PROFILE = /^profile(?:-\d+)?$/;
const program = (root: string, args: string[], timeout: number) => {
  const run = spawnSync(process.execPath, ["--no-global-search-paths", join(root, "zeros.cjs"), ...args], { encoding: "utf8", timeout, windowsHide: true });
  return { status: run.status, output: (run.stdout ?? "") + (run.stderr ?? "") };
};

/** What setup lets the system start would fail at each start without the program. The computer's key stays. */
function endServices(root: string) {
  const base = dirname(root);
  for (const name of readdirSync(base).filter(name => PROFILE.test(name) && lstatSync(join(base, name, SERVICE_CONFIG_FILE), { throwIfNoEntry: false }))) {
    const { status, output } = program(root, ["host", "service", "disable", "--keep-key", "--profile", join(base, name)], 180_000);
    if (status !== 0) throw new UpdateRefused(`${output.trim() || "Its service could not be ended."}\nNothing was removed.`);
  }
}

/** Whether a computer set up beside this program was added to an account, and nobody has told it that it was removed there. */
function stillAdded(root: string) {
  const base = dirname(root), stopped = z.object({ code: z.literal(SERVICE_EXIT.ended) });
  try {
    return readdirSync(base).filter(name => PROFILE.test(name)).some(name => {
      const profile = join(base, name), marker = join(profile, SERVICE_MARKER_FILE);
      if (lstatSync(marker, { throwIfNoEntry: false }) && stopped.safeParse(JSON.parse(read(marker, 1024).toString("utf8"))).success) return false;
      return /"machineId"/.test(program(root, ["host", "enrollment", "--profile", profile, "--json"], 20_000).output);
    });
  } catch { return false; }
}

// Publication needs install.lock. Wait outside it, then exclude another update through the asynchronous CLI's exit.
async function stopAfterUpdate(root: string, args: string[]) {
  const deadline = performance.now() + 10 * 60_000;
  let waiting = false;
  while (performance.now() < deadline) {
    let owner;
    try { owner = JSON.parse(read(join(root, UPDATE_LOCK)).toString()); } catch { /* Lock acquisition decides. */ }
    if (owner && ownerAlive(owner)) {
      // The updater itself runs service stop as a direct child while holding update.lock.
      if (owner.pid === process.ppid && args[1] === "service" && args[2] === "stop") return runInstalled(root, args);
    } else {
      let release;
      try { release = updateLock(root); } catch (error) {
        // No update runs, and with no room for a lock none can start either.
        if (diskRefused(error)) return runInstalled(root, args, true, checkHostInstallation(root));
        if (!(error instanceof UpdateRefused)) throw error;
      }
      if (release) {
        process.once("exit", release);
        return runInstalled(root, args, true);
      }
    }
    if (!waiting) console.error("Waiting for the host update or rollback to finish before stopping. Press Ctrl-C to cancel.");
    waiting = true;
    await pause(250);
  }
  throw new UpdateRefused("Timed out waiting for the host update. Check service status and retry the command.");
}

function runInstalled(root: string, args: string[], manualStop = false, held = lockHostInstallation(root, false)) {
  const [action, dest] = args;
  const { lock, owned } = held;
  let unlock: (() => void) | undefined;
  try {
    if (action === "uninstall") unlock = updateLock(root);
    const { versions, latest, dir } = installedVersions(root, action === "uninstall");
    owned();
    if ((action === "build-version" || action === "--version") && args.length === 1) return console.log(called(root, latest).replace(/^i/, "I"));
    if (manualStop) {
      try { recordServiceStop(root, args); } catch {
        console.error("Could not record the manual stop. Continuing with the owner command. Check the interrupted update before restarting.");
      }
    }
    // Pairing approval must reach the host that already holds run.lock.
    const holding = (action === "host" && (dest === "relay" || dest === "start")) ||
      (action === "connect" && !hostApprovalCode(args));
    const run = holding || action === "uninstall"
      ? nothingRuns(root) : undefined;
    try {
      if (action === "uninstall" && args.length === 1) {
        const support = standalone ? bootstrap(root, null, read(__filename, 8 * 1024 * 1024)) : [];
        // Every version is checked before any is removed.
        for (const n of versions) if (inspect(join(root, "build-" + n), true).version !== n) throw unavailable();
        const ready = join(root, READY);
        if (lstatSync(ready, { throwIfNoEntry: false })) removeVersion(ready, inspect(ready, true).version, owned);
        clearPending(root);
        for (const n of versions) removeVersion(join(root, "build-" + n), n, owned);
        writeRejected(root, null);
        owned();
        for (const { name } of support) {
          if (stillRuns(name) && process.execPath === join(root, runtime)) continue;
          unlinkSync(join(root, name));
        }
        unlinkSync(__filename);
        for (const name of readdirSync(root))
          if (leftover(root, name) || UPDATE_FILES.includes(name) || unfinished(root, name)) rmSync(join(root, name), { recursive: true, force: true });
        removeStartFile(join(root, launcher));
        return console.log(builtPlace ? `Uninstalled ${builtPlace.title}. Your repositories, workspaces and chats stay on this computer.` : "Uninstalled internal host. Profiles retained.");
      }
      if (holding && run) process.once("exit", () => run.release());
      createRequire(__filename)(join(dir, "zeros.cjs"));
    } finally { if (!holding) run?.release(); }
  } finally {
    try { unlock?.(); } finally { lock.release(); }
  }
}
function failed(error: unknown) {
  const full = ["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");
  const fallback = full ? "There is no space left on this computer. Make some room, then try again." : process.argv[2] === "install-user" ? "Zeros install failed. Check private folder permissions and free space." :
    "Internal host unavailable. Check the build, folder and running processes.";
  console.error(error instanceof UpdateRefused ? error.message : fallback);
  process.exitCode = error instanceof UpdateRefused ? error.exit : 1;
  if (process.connected) process.disconnect();
}
nameCommands();
try { main(process.argv.slice(2))?.catch(failed); } catch (error) { failed(error); }
