// Unmounts, remounts, replaces and fills the volume under disposable profiles,
// stopped and running, using real loop devices in a private mount namespace.
// Linux only, after `pnpm build:engine`; mounting needs passwordless sudo.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux") throw new Error("Use a disposable Linux test profile.");
const INSIDE = "--in-private-namespace";
if (process.argv[2] !== INSIDE) {
  const { status } = spawnSync("sudo", ["-n", "unshare", "--mount", "--propagation", "private",
    "setpriv", `--reuid=${process.getuid()}`, `--regid=${process.getgid()}`, "--init-groups", "--",
    "env", `PATH=${process.env.PATH}`, `HOME=${process.env.HOME}`, process.execPath, fileURLToPath(import.meta.url), INSIDE], { stdio: "inherit" });
  process.exit(status ?? 1);
}

const fixtures = await import("./profile-recovery-fixtures.mjs");
const { check, checkHost, digest, hasReceipt, HOST_FROM, hostProfile, localProfile, refused, root, runCases, sameRows, serveHostProfile, serveLocal, stored, version, writeChat, writeReceipt, ZEROS, ZEROS_FROM } = fixtures;

const sudo = (...args) => execFileSync("sudo", ["-n", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const device = at => lstatSync(at, { bigint: true }).dev;
const mkfs = ["ext4", "xfs"].map(type => "/usr/sbin/mkfs." + type).find(file => existsSync(file));

/** A volume of its own, mounted at `at` for the first time. */
function newVolume(name, at) {
  const image = join(root, name + ".img");
  writeFileSync(image, "");
  truncateSync(image, 320 * 1024 * 1024);
  execFileSync(mkfs, ["-q", image]);
  mkdirSync(at, { recursive: true });
  mount(image, at);
  sudo("chown", `${process.getuid()}:${process.getgid()}`, at);
  // ext4 only, and unreadable to this user.
  sudo("rm", "-rf", "--", join(at, "lost+found"));
  return image;
}
const mount = (image, at) => sudo("mount", "-o", "loop", image, at);
/** A real unmount: it fails while anything still has the volume open. */
async function unmount(at) {
  for (let attempt = 0; ; attempt++) {
    try { return sudo("umount", at); } catch (error) {
      if (attempt === 50) throw error;
      await new Promise(done => setTimeout(done, 100));
    }
  }
}
/** Mounts the same volume again under another device number, as a disk plugged in again can get. */
function remount(image, at, before) {
  const spare = join(root, "spare.img");
  writeFileSync(spare, Buffer.alloc(4096));
  const held = [];
  try {
    for (;;) {
      mount(image, at);
      if (device(at) !== before) return;
      sudo("umount", at);
      held.push(sudo("losetup", "--find", "--show", spare));
    }
  } finally { for (const loop of held) sudo("losetup", "--detach", loop); }
}
/** The volume leaves while its owner still has files open on it. */
function pullOut(at) {
  let busy = false;
  try { sudo("umount", at); } catch { busy = true; }
  check(busy, "the running owner had nothing open on its volume");
  sudo("umount", "--lazy", at);
}
/** Every entry, with what a write to it would change. */
function contents(at) {
  return readdirSync(at, { recursive: true }).sort().map(name => {
    const file = join(at, name), st = lstatSync(file, { bigint: true });
    return [name, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs, st.isFile() ? digest(file) : ""].join(" ");
  }).join("\n");
}

const local = {
  create: localProfile,
  serve: (profile, options) => serveLocal(profile, fixtures.built.local, options?.work, options),
  write: async (profile, request) => { await writeChat(profile, "acknowledged-late")(request); },
  recovered: profile => serveLocal(profile, fixtures.built.local, () => {}, { extra: ["acknowledged-late"] }),
};
const host = {
  create: hostProfile,
  serve: (profile, options) => serveHostProfile(profile, fixtures.built.host, options),
  write: profile => writeReceipt(profile.hostFile, profile.late = { ...profile.done, operationId: randomUUID(), state: "accepted" }),
  async recovered(profile) {
    await serveHostProfile(profile, fixtures.built.host);
    await checkHost(profile);
    check(hasReceipt(profile.hostFile, profile.late), "an acknowledged receipt was lost");
  },
};

async function withVolume(name, work, make = newVolume) {
  const at = join(root, name);
  const image = make(name, at);
  try { await work(at, image); } finally { try { sudo("umount", "--lazy", at); } catch { /* not mounted */ } }
}
/** Exact to the page, unlike a file system that frees blocks in the background. */
function smallVolume(_, at) {
  mkdirSync(at);
  sudo("mount", "-t", "tmpfs", "-o", `size=64m,mode=700,uid=${process.getuid()},gid=${process.getgid()}`, "tmpfs", at);
}

const stopped = (kind, name, crash) => withVolume(name, async (at, image) => {
  const profile = await kind.create(name);
  await kind.serve(profile, { crash, work: request => kind.write(profile, request) });
  const before = device(at);
  await unmount(at);
  check(!readdirSync(at).length, "the mount point was written to");
  remount(image, at, before);
  await kind.recovered(profile);
});

const running = (kind, name, replaced) => withVolume(name, async (at, image) => {
  let other;
  if (replaced) {
    // A profile that really ran and crashed: its own lock, log and keys, at the same paths and often the same inodes.
    const profile = await kind.create(name);
    await kind.serve(profile, { crash: true });
    await unmount(at);
    other = image;
    image = newVolume(name + "-original", at);
  }
  const profile = await kind.create(name), before = device(at);
  let untouched;
  await kind.serve(profile, { lost: true, work: async request => {
    await kind.write(profile, request);
    pullOut(at);
    if (replaced) mount(other, at);
    untouched = contents(at);
  } });
  check(contents(at) === untouched, replaced ? "the replacement volume was changed" : "the empty mount point was written to");
  if (replaced) await unmount(at);
  remount(image, at, before);
  await kind.recovered(profile);
});

/** A host that ran here before never makes a new profile on whatever is mounted there now. */
const emptied = () => withVolume("host-emptied", async at => {
  const profile = await host.create("host-emptied");
  await unmount(at);
  newVolume("host-emptied-other", at);
  mkdirSync(profile.profile, { mode: 0o700 });
  const untouched = contents(at);
  await refused(fixtures.built.host, stored(profile), profile.env, "a host served from an empty volume");
  check(contents(at) === untouched, "the empty volume was written to");
});

/** The upgrade runs out of space for its copy, then part way through each database. */
const filled = (kind, name) => withVolume(name, async at => {
  const profile = await kind.create(name), filler = join(at, "filler");
  const isHost = kind === host, program = isHost ? fixtures.built.host : fixtures.built.local;
  const databases = [[profile.file, ZEROS_FROM, ZEROS, profile.before], ...(isHost ? [[profile.hostFile, HOST_FROM, fixtures.HOST, profile.hostBefore]] : [])];
  const [size, hostSize] = databases.map(([file]) => statSync(file).size);
  for (const room of [128 << 10, size + (32 << 10), ...(isHost ? [size + hostSize + (96 << 10)] : [])]) {
    const { bavail, bsize } = statfsSync(at);
    execFileSync("fallocate", ["-l", String(bavail * bsize - room), filler]);
    await refused(program, isHost ? stored(profile) : profile.args("start"), profile.env, "served from a full disk");
    rmSync(filler);
    for (const [file, from, to, before] of databases) {
      check([from, to].includes(version(file)), "a full disk left a schema between releases");
      sameRows(before, file, "after the disk filled");
    }
    check(!readdirSync(at, { recursive: true }).some(file => file.includes(".partial")), "an unfinished copy was left on the full disk");
  }
  await kind.serve(profile);
  for (const [file, , to] of databases) check(version(file) === to, "the upgrade did not finish once there was space");
  if (isHost) await checkHost(profile);
}, smallVolume);

const cases = [["Local", local], ["host", host]].flatMap(([title, kind]) => [
  [`${title} stopped, volume remounted`, () => stopped(kind, title + "-stopped", false)],
  [`${title} killed, volume remounted`, () => stopped(kind, title + "-killed", true)],
  [`${title} running, volume removed`, () => running(kind, title + "-removed", false)],
  [`${title} running, volume replaced`, () => running(kind, title + "-replaced", true)],
  [`${title} upgrading, volume full`, () => filled(kind, title + "-full")],
]).concat([["host stopped, empty volume mounted", emptied]]);
await runCases("mounts", cases, ` on ${mkfs.split(".").at(-1)} and tmpfs volumes`);
