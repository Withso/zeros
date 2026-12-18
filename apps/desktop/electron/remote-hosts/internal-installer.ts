import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";
import { acquireHostProfileLock } from "../../src/engine/host/profile-lock";
import { hostProfileLayout } from "../../src/engine/host/profile";
import { assertWindowsStorage, createPrivateWindowsProfile } from "../../src/engine/host/windows-profile";
import { syncDirectory } from "./controller-identity";
import { lockHostInstallation } from "./host-install";

declare const __ZEROS_INTERNAL_ISSUER__: string;
const issuer = createPublicKey({ type: "spki", format: "der", key: Buffer.from(__ZEROS_INTERNAL_ISSUER__, "base64") });
const windows = process.platform === "win32";
const unavailable = () => new Error("Host package unavailable");
const names = z.enum(["zeros.cjs", "host.cjs", "sqlite.node", "pty.node", "terminal.exe", "spawn-helper",
  "claude", "claude.cjs", "codex", "cursor.cjs"]);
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

function publish(root: string, from: string, current: number, owned: () => void) {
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
      save(join(staging, item.name), checked(from, item), ["spawn-helper", "terminal.exe", "claude", "codex"].includes(item.name));
      created.push(item.name);
    }
    save(join(staging, "release.json"), record);
    created.push("release.json");
    if (!windows) syncDirectory(staging);
    inspect(staging, true);
    requireStaging();
    renameSync(staging, join(root, "build-" + version));
  } catch (error) {
    requireStaging();
    for (const file of created) unlinkSync(join(staging, file));
    rmdirSync(staging);
    throw error;
  }
  if (!windows) syncDirectory(root);
  return version;
}

function main(args: string[]) {
  if (process.versions.node.split(".")[0] !== "24") throw unavailable();
  const [action, dest, source] = args;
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
    const versions = readdirSync(root).filter(name => !["install.lock", "run.lock", "zeros.cjs"].includes(name)).map(name => {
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
    owned();
    if (action === "build-version" && args.length === 1) return console.log("Internal host version", latest);
    const holding = action === "host" && (dest === "relay" || dest === "start") || action === "connect";
    const run = holding || action === "update" || action === "uninstall"
      ? acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, "run.lock") }) : undefined;
    try {
      if (action === "update" && args.length === 2) return console.log("Installed internal host version", publish(root, dest!, latest, owned));
      if (action === "uninstall" && args.length === 1) {
        const checked = versions.map(n => {
          const path = join(root, "build-" + n);
          const release = inspect(path, true);
          if (release.version !== n) throw unavailable();
          return { path, release };
        });
        for (const { path, release } of checked) {
          owned();
          for (const file of release.files) unlinkSync(join(path, file.name));
          unlinkSync(join(path, "release.json"));
          rmdirSync(path);
        }
        unlinkSync(__filename);
        return console.log("Uninstalled internal host. Profiles retained.");
      }
      if (holding && run) process.once("exit", () => run.release());
      createRequire(__filename)(join(dir, "zeros.cjs"));
    } finally { if (!holding) run?.release(); }
  } finally { lock.release(); }
}
try { main(process.argv.slice(2)); }
catch {
  console.error("Internal host unavailable. Check the build, folder and running processes.");
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}
