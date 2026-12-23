import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { inspectProfileOwner } from "../profile-owner";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";
import { socketPath } from "../env/private-directory";
import { MAC_REFUSALS, type MacRefusal } from "../../../shared/mac-access";
import { assertHostProfilePathsSafe, hostProfileLayout } from "./profile";

const registration = z.strictObject({
  version: z.literal(1), profileId: z.uuid(), profileRoot: z.string().min(1).max(4096), writerBootId: z.uuid(),
});
const fileName = (root: string) => createHash("sha256").update(root).digest("hex") + ".json";
const MAX_BYTES = 32 * 1024;

function parseRegistration(text: string): z.infer<typeof registration> | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  return registration.safeParse(value).data ?? null;
}

function directory(create: boolean): string | null {
  const home = homedir();
  const base = join(home, ".zeros-host");
  const dir = join(base, "running");
  if (!create && !lstatSync(dir, { throwIfNoEntry: false })) return null;
  for (const path of [home, base, dir]) {
    if (create && path !== home) {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & (path === dir ? 0o077 : 0o022)))
      throw new Error("Unsafe host discovery directory.");
  }
  return dir;
}

// The signed foreground host holds the profile lock through publication and removal.
// This is only a locator: there is no program to launch or credential to reuse.
export function registerDirectHost(profileRoot: string, profileId: string): () => void {
  const owner = inspectProfileOwner(hostProfileLayout(profileRoot).dataDir);
  if (!owner || owner.pid !== process.pid || owner.mode !== "host") throw new Error("Missing host writer.");
  const dir = directory(true);
  if (!dir) throw new Error("Host discovery unavailable.");
  const name = fileName(profileRoot);
  const text = JSON.stringify(registration.parse({ version: 1, profileId, profileRoot, writerBootId: owner.bootId }));
  writePrivateFile(dir, name, text, { exclusive: false });
  return () => {
    if (directory(false) === dir && readPrivateFile(dir, name, MAX_BYTES) === text) removePrivateFile(dir, name);
  };
}

export function runningDirectHosts(requested?: string) {
  const dir = directory(false);
  if (!dir) return [];
  const hosts = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const text = readPrivateFile(dir, name, MAX_BYTES);
    if (text === null) continue;
    // The name is the hash of the profile root, and a host replaces its record
    // atomically: one that does not match its name cannot be a running host's.
    const entry = parseRegistration(text);
    if (!entry || fileName(entry.profileRoot) !== name) continue;
    const layout = hostProfileLayout(entry.profileRoot);
    if (layout.root !== entry.profileRoot) throw new Error("Invalid host registration.");
    if (requested && requested !== entry.profileId) continue;
    assertHostProfilePathsSafe(layout);
    // A crash can leave the locator behind. A different writer in the same folder cannot inherit it.
    const owner = inspectProfileOwner(layout.dataDir);
    if (owner?.mode === "host" && owner.bootId === entry.writerBootId) hosts.push(entry);
  }
  return hosts;
}

// A separate extension keeps app profiles out of standalone host discovery.
// This locator contains public ids only and expires with the app writer.
const appRecord = registration.extend({
  hostId: z.uuid(),
  /** It isn't reachable, so nobody can be invited yet. */
  refused: z.enum(Object.keys(MAC_REFUSALS) as MacRefusal[]).optional(),
});
const appFile = (root: string) => fileName(root) + ".app";

// The installed profile can already exceed Darwin's 103-byte socket path.
// Keep only the private socket and its short-lived token here.
export function macAdminRoot(profileRoot: string) {
  const socket = socketPath("mac-" + fileName(profileRoot).slice(0, 12), "runtime", "admin", "admin.sock");
  return dirname(dirname(dirname(socket)));
}

export function prepareMacAdmin(profileRoot: string) {
  const dir = macAdminRoot(profileRoot), runtime = join(dir, "runtime");
  for (const path of [dir, runtime]) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = lstatSync(path);
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077)) throw new Error("Unsafe app socket directory.");
  }
  return () => {
    for (const path of [join(runtime, "admin"), runtime, dir]) {
      try { rmdirSync(path); } catch { /* Leave a nonempty directory untouched. */ }
    }
  };
}

export function registerMacHost(data: string, id: { hostId: string; profileId: string }, profileRoot: string, refused?: MacRefusal) {
  const owner = inspectProfileOwner(data);
  if (owner?.mode !== "service" || owner.pid !== process.pid) throw new Error("Missing app writer.");
  const dir = directory(true);
  if (!dir) throw new Error("App discovery unavailable.");
  const name = appFile(profileRoot);
  const text = JSON.stringify(appRecord.parse({ version: 1, ...id, profileRoot, writerBootId: owner.bootId, ...(refused && { refused }) }));
  writePrivateFile(dir, name, text, { exclusive: false });
  return () => {
    if (directory(false) === dir && readPrivateFile(dir, name, MAX_BYTES) === text) removePrivateFile(dir, name);
  };
}

/** The apps a device can be invited to. */
export const runningMacHosts = () => macHosts().filter(app => !app.refused);
/** Why the app on this Mac can't be reached, while it isn't. */
export const refusedMacHost = () => macHosts().find(app => app.refused)?.refused;

function macHosts() {
  const dir = process.platform !== "win32" && directory(false);
  if (!dir) return [];
  const apps: z.infer<typeof appRecord>[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json.app")) continue;
    const text = readPrivateFile(dir, name, MAX_BYTES);
    if (text === null) continue;
    const entry = appRecord.parse(JSON.parse(text));
    const layout = hostProfileLayout(entry.profileRoot);
    const data = dirname(layout.root);
    if (layout.root !== entry.profileRoot || !/^remote(-[0-9a-f-]{36})?$/.test(basename(layout.root)) || name !== appFile(layout.root))
      throw new Error("Invalid app registration.");
    const owner = inspectProfileOwner(data);
    if (owner?.mode !== "service" || owner.bootId !== entry.writerBootId) continue;
    assertHostProfilePathsSafe(layout);
    apps.push(entry);
  }
  return apps;
}
