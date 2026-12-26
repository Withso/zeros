import path from "node:path";
import { expect, it } from "vitest";
import { posixOnly } from "./profile-fixtures";
import { serviceNode, serviceNodeMismatch, type NodeLinkStat, type ServiceNodeDeps } from "../service-node";

const ME = 501, OTHER = 502, CELLAR = "/opt/homebrew/Cellar/node/24.1.0/bin/node";

type Entry = { link?: string; file?: true; uid?: number; gid?: number; mode?: number };

/**
 * A POSIX file system of links and files. Folders not listed are root's,
 * mode 755; listed ones take the given owner and mode.
 */
function fakeFs(entries: Record<string, Entry>, extra: Partial<ServiceNodeDeps> = {}): ServiceNodeDeps {
  const folder = (file: string) => Object.keys(entries).some(name => name.startsWith(file === "/" ? "/" : file + "/"));
  const lstat = (file: string): NodeLinkStat => {
    const entry = entries[file];
    if (!entry && !folder(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    const kind = entry?.link ? "link" : entry?.file ? "file" : "dir";
    return {
      uid: entry?.uid ?? 0, gid: entry?.gid ?? 0, mode: entry?.mode ?? (kind === "link" ? 0o777 : 0o755),
      isDirectory: () => kind === "dir", isSymbolicLink: () => kind === "link", isFile: () => kind === "file",
    };
  };
  const readlink = (file: string) => entries[file]?.link ?? (() => { throw new Error("not a link"); })();
  const realpath = (file: string): string => {
    let at = "/";
    const parts = file.split("/").filter(Boolean);
    for (let hops = 0; parts.length;) {
      const next = path.posix.join(at, parts.shift()!);
      const info = lstat(next);
      if (info.isSymbolicLink()) {
        if (++hops > 40) throw new Error("loop");
        parts.unshift(...path.posix.resolve(at, readlink(next)).split("/").filter(Boolean));
        at = "/";
      } else at = next;
    }
    return at;
  };
  return { platform: "darwin", searchPath: "", runtime: "", major: 24, uid: ME, privateGroup: () => false,
    fs: { lstat, readlink, realpath }, ...extra };
}

posixOnly("prefers a link pinned to the running major, so an upgrade to another major never reaches the service", () => {
  const keg = "/opt/homebrew/Cellar/node@24/24.1.0/bin/node";
  const fs = fakeFs({
    [keg]: { file: true, uid: ME }, "/opt/homebrew/opt/node@24": { link: "../Cellar/node@24/24.1.0", uid: ME },
    "/opt/homebrew/bin/node": { link: "../Cellar/node@24/24.1.0/bin/node", uid: ME },
  });
  expect(serviceNode(keg, [], fs)).toBe("/opt/homebrew/opt/node@24/bin/node");
  // Another major's keg is never recorded for this one; the unversioned link is.
  expect(serviceNode(keg, [], { ...fs, major: 22 })).toBe("/opt/homebrew/bin/node");
});

posixOnly("picks Homebrew's pinned link on a standard Mac, whose folders macOS admin may write", () => {
  // As Homebrew leaves them: this account's folders, group admin, mode 775.
  const keg = "/opt/homebrew/Cellar/node@24/24.21.0/bin/node", admin = { uid: ME, gid: 80, mode: 0o775 };
  const layout = {
    "/opt/homebrew": admin, "/opt/homebrew/opt": admin, "/opt/homebrew/bin": admin, "/opt/homebrew/Cellar": admin,
    "/opt/homebrew/Cellar/node@24": admin, "/opt/homebrew/Cellar/node@24/24.21.0": admin, "/opt/homebrew/Cellar/node@24/24.21.0/bin": admin,
    [keg]: { file: true as const, uid: ME, gid: 80, mode: 0o755 },
    "/opt/homebrew/opt/node@24": { link: "../Cellar/node@24/24.21.0", uid: ME, gid: 80 },
  };
  // The trust rule the services use by default, not an injected one.
  expect(serviceNode(keg, [], { ...fakeFs(layout), privateGroup: undefined })).toBe("/opt/homebrew/opt/node@24/bin/node");
  // On Linux group 80 is an ordinary shared group, so the walk refuses the link.
  expect(serviceNode(keg, [], { ...fakeFs(layout), platform: "linux", privateGroup: undefined })).toBe(keg);
  // A folder writable by any other group is still refused on macOS.
  expect(serviceNode(keg, [], { ...fakeFs({ ...layout, "/opt/homebrew/opt": { uid: ME, gid: 20, mode: 0o775 } }), privateGroup: undefined })).toBe(keg);
});

posixOnly("records the Homebrew link instead of the versioned binary it resolves to", () => {
  const fs = fakeFs({ [CELLAR]: { file: true, uid: ME }, "/opt/homebrew/bin/node": { link: "../Cellar/node/24.1.0/bin/node", uid: ME },
    "/usr/local/bin/node": { link: CELLAR } });
  expect(serviceNode(CELLAR, [], fs)).toBe("/opt/homebrew/bin/node");
  // A link to another Node is passed over.
  expect(serviceNode(CELLAR, [], fakeFs({ [CELLAR]: { file: true }, "/opt/homebrew/Cellar/node/22.0.0/bin/node": { file: true },
    "/opt/homebrew/bin/node": { link: "../Cellar/node/22.0.0/bin/node" }, "/usr/local/bin/node": { link: CELLAR } }))).toBe("/usr/local/bin/node");
  expect(serviceNode(CELLAR, [], fakeFs({ [CELLAR]: { file: true } }))).toBe(CELLAR);
  expect(serviceNode("/usr/local/bin/node", [], fakeFs({ "/usr/local/bin/node": { file: true } }))).toBe("/usr/local/bin/node");
});

posixOnly("passes over a link someone else could change: in another account's or a shared writable folder, or owned by another account", () => {
  const nvm = "/Users/u/.nvm/versions/node/v24.1.0/bin/node";
  const base = { [nvm]: { file: true as const, uid: ME }, "/Users/u": { uid: ME }, "/Users/u/.nvm": { uid: ME } };
  const pick = (entries: Record<string, Entry>, extra: Partial<ServiceNodeDeps> = {}) =>
    serviceNode(nvm, [], fakeFs({ ...base, ...entries }, { searchPath: "/opt/tools/bin", ...extra }));
  expect(pick({ "/opt/tools/bin/node": { link: nvm } })).toBe("/opt/tools/bin/node");
  expect(pick({ "/opt/tools/bin/node": { link: nvm, uid: OTHER } })).toBe(nvm);
  expect(pick({ "/opt/tools/bin/node": { link: nvm }, "/opt/tools/bin": { uid: OTHER } })).toBe(nvm);
  expect(pick({ "/opt/tools/bin/node": { link: nvm }, "/opt/tools": { mode: 0o777 } })).toBe(nvm);
  expect(pick({ "/opt/tools/bin/node": { link: nvm }, "/opt/tools/bin": { uid: ME, mode: 0o775 } })).toBe(nvm);
  // Group write counts only for this account's private group; a sticky folder is exempt.
  expect(pick({ "/opt/tools/bin/node": { link: nvm }, "/opt/tools/bin": { uid: ME, mode: 0o775 } }, { privateGroup: () => true }))
    .toBe("/opt/tools/bin/node");
  expect(pick({ "/opt/tools/bin/node": { link: nvm }, "/opt/tools": { mode: 0o1777 } })).toBe("/opt/tools/bin/node");
  // Each link on the way counts, not only the first: here the middle one sits in a shared writable folder.
  expect(pick({ "/opt/tools/bin/node": { link: "/srv/shared/node" }, "/srv/shared/node": { link: nvm }, "/srv/shared": { mode: 0o777 } })).toBe(nvm);
});

posixOnly("uses the first node on PATH that resolves to the same binary, skipping folders that vanish", () => {
  const nvm = "/Users/u/.nvm/versions/node/v24.1.0/bin/node";
  const fs = fakeFs({
    [nvm]: { file: true, uid: ME }, "/Users/u": { uid: ME }, "/opt/tools/bin/node": { link: nvm },
    "/Users/u/.local/state/fnm_multishells/123_456/bin/node": { link: nvm }, "/private/tmp/x/node": { link: nvm },
    "/tmp": { link: "private/tmp" }, "/run/user/501/bin/node": { link: nvm }, "bin/node": { link: nvm }, "/usr/bin/node": { file: true },
  }, { runtime: "/run/user/501" });
  const searchPath = ["bin", "/Users/u/.local/state/fnm_multishells/123_456/bin", "/tmp/x", "/run/user/501/bin", "/usr/bin", "/opt/tools/bin"]
    .join(":");
  // The temporary root is a real path, as the callers pass it; /tmp/x is matched through its own real path.
  expect(serviceNode(nvm, ["/private/tmp"], { ...fs, searchPath })).toBe("/opt/tools/bin/node");
  expect(serviceNode(nvm, ["/private/tmp"], { ...fs, searchPath: searchPath.replace(":/opt/tools/bin", "") })).toBe(nvm);
  expect(serviceNode(nvm, [], { ...fs, searchPath: "/Users/u/.nvm/versions/node/v24.1.0/bin:/opt/tools/bin" })).toBe(nvm);
});

it("returns the real binary when it lies in a temporary folder, so enable refuses it, and keeps the program on Windows", () => {
  const scratch = "/private/var/folders/xy/T/node-24/bin/node";
  const fs = fakeFs({ [scratch]: { file: true, uid: ME }, "/usr/local/bin/node": { link: scratch } });
  expect(serviceNode(scratch, ["/private/var/folders/xy/T"], fs)).toBe(scratch);
  const exe = "C:\\Program Files\\nodejs\\node.exe";
  expect(serviceNode(exe, [], { ...fs, platform: "win32" })).toBe(exe);
  expect(serviceNode(CELLAR, [], fakeFs({ "/opt/homebrew/bin/node": { link: CELLAR } }))).toBe(CELLAR);
});

it("names a recorded Node that now starts another major, and stays quiet otherwise", async () => {
  const file = process.execPath;
  expect(await serviceNodeMismatch(file, 24, "zeros host service enable", async () => "26.0.1"))
    .toBe(`The service runs ${file}, which now starts Node 26.0.1; it needs Node 24. Install Node 24, then run zeros host service enable again.`);
  expect(await serviceNodeMismatch(file, 24, "zeros host service enable", async () => "24.9.0")).toBeNull();
  expect(await serviceNodeMismatch(file, undefined, "zeros host service enable", async () => "26.0.1")).toBeNull();
  expect(await serviceNodeMismatch(file, 24, "zeros host service enable", async () => null)).toBeNull();
  expect(await serviceNodeMismatch("/no/such/node", 24, "zeros host service enable", async () => "26.0.1")).toBeNull();
  // The real probe reads this Node's own version.
  const { serviceNodeVersion } = await import("../service-node");
  expect(await serviceNodeVersion(process.execPath)).toBe(process.versions.node);
});
