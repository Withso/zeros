import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";

/** Where the lookup runs; injected only by tests. */
export interface PrivateGroupSource {
  platform: NodeJS.Platform;
  uid: number | undefined;
  gid: number | undefined;
  user: string;
  /** `getent <database> <key>` output, or null when the lookup failed. */
  getent(database: "group" | "passwd", key?: string): string | null;
}

const GETENT = ["/usr/bin/getent", "/bin/getent"];

function getent(database: "group" | "passwd", key?: string): string | null {
  const bin = GETENT.find(file => existsSync(file));
  if (!bin) return null;
  try {
    return execFileSync(bin, key === undefined ? [database] : [database, key], {
      encoding: "utf8", timeout: 2_000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin" },
    });
  } catch { return null; }
}

function account(): string {
  // A UID without a passwd entry, as in a container started with an arbitrary UID, has no name to match.
  try { return userInfo().username; } catch { return ""; }
}

const system = (): PrivateGroupSource => ({
  platform: process.platform, uid: process.getuid?.(), gid: process.getgid?.(), user: account(), getent,
});

function lookup(gid: number, source: PrivateGroupSource): boolean {
  if (source.platform !== "linux" || source.uid === undefined || source.gid !== gid || !source.user) return false;
  const group = source.getent("group", String(gid))?.split("\n").filter(Boolean);
  if (group?.length !== 1) return false;
  const [name, , id, members, ...rest] = group[0]!.split(":");
  if (rest.length || name !== source.user || id !== String(gid) || (members ?? "").split(",").some(member => member && member !== source.user))
    return false;
  // A member can also be someone whose own primary group this is, which the group entry does not list.
  const accounts = source.getent("passwd");
  if (accounts === null) return false;
  return accounts.split("\n").filter(Boolean).every(line => {
    const [account, , , primary] = line.split(":");
    return primary !== String(gid) || account === source.user;
  });
}

const cache = new Map<number, boolean>();

/**
 * Whether group write on something this user owns gives no one else access:
 * a Linux user private group, which /etc/bashrc's or pam_umask's `umask 002`
 * makes group-writable. Only the account's primary group qualifies, named
 * after the account, with no other member, listed or primary. Any doubt,
 * including a failed or slow lookup, answers false. Looked up once per group.
 */
export function groupWriteIsPrivate(stat: { gid: number }, source?: PrivateGroupSource): boolean {
  if (source) return lookup(stat.gid, source);
  let known = cache.get(stat.gid);
  if (known === undefined) cache.set(stat.gid, known = lookup(stat.gid, system()));
  return known;
}

/** The macOS `admin` group, whose members can already act as root through sudo. */
export const DARWIN_ADMIN_GID = 80;

/**
 * Whether group write on something this user owns lets no one change it who
 * could not already act as root or as this user: a private group as above, or
 * on macOS the `admin` group. Homebrew makes its folders writable by `admin`,
 * and every member of `admin` can use sudo, so that write grants nothing new.
 * The owner rule is unchanged: the folder still belongs to this user or root.
 */
export function groupWriteIsTrusted(stat: { gid: number }, platform: NodeJS.Platform = process.platform): boolean {
  return (platform === "darwin" && stat.gid === DARWIN_ADMIN_GID) || groupWriteIsPrivate(stat);
}
