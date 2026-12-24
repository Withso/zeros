// The two native files of a Linux package have to load on the systems that install.sh names, not only where they were built.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Ubuntu 22.04, Debian 12 and Amazon Linux 2023 have these or newer ones. */
const OLDEST = { GLIBC: "2.34", GLIBCXX: "3.4.29" };
const newer = (a, b) => { const [x, y] = [a, b].map(version => version.split(".").map(Number)); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0); return false; };

/** Fails for a file that a system we name couldn't load, and for one that doesn't say what it needs. */
export function checkNative(name, bytes) {
  const found = [...bytes.toString("latin1").matchAll(/(?<![A-Z_])(GLIBC|GLIBCXX)_(\d+(?:\.\d+)+)(?![\d.])/g)];
  if (!found.some(([, library]) => library === "GLIBC")) throw Error(`${name} doesn't say which glibc it needs.`);
  for (const [needs, library, version] of found) if (newer(version, OLDEST[library])) throw Error(`${name} needs ${needs}. Our packages promise ${library}_${OLDEST[library]}.`);
}

/** better-sqlite3 brings a file for arm64 Linux that needs a newer glibc than that, so ours is compiled from its source. */
export function sqliteForArm64Linux(platform = process.platform, arch = process.arch) {
  if (platform !== "linux" || arch !== "arm64") return null;
  const folder = dirname(createRequire(import.meta.url).resolve("better-sqlite3/package.json"));
  execFileSync("npm", ["run", "build-release"], { cwd: folder, stdio: ["ignore", "ignore", "inherit"] });
  return join(folder, "build", "Release", "better_sqlite3.node");
}
