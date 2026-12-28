import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";

async function identity(root: string) {
  const stat = await lstat(root, { bigint: true });
  if (!stat.isDirectory() || await realpath(root) !== root) throw new Error("Staging folder changed");
  return `${stat.ino}:${stat.birthtimeNs}`;
}

function stage(root: string, id: string, receipt?: string) {
  const marker = path.join(root, ".owner");
  async function verify() {
    if (path.basename(root) !== `.zeros-clone-${id}` ||
        !(await lstat(marker)).isFile() ||
        await readFile(marker, "utf8") !== `${id}:${await identity(root)}`) {
      throw new Error("Unrecognized staging folder");
    }
  }
  async function clean() {
    try {
      await verify();
      await rm(path.join(root, "checkout"), { recursive: true, force: true });
      await verify();
      await rm(marker);
      await rmdir(root);
      if (receipt) await rm(receipt, { force: true });
    } catch { /* Leave uncertain folders alone. Retry failed removals next launch. */ }
  }
  return { root, marker, verify, clean };
}

export async function stageClone(parent: string, records?: string) {
  const id = randomUUID();
  const root = path.join(await realpath(parent), `.zeros-clone-${id}`);
  const receipt = records && path.join(records, id);
  if (records) await mkdir(records, { recursive: true, mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  const result = stage(root, id, receipt);
  const owner = await identity(root);
  try {
    await writeFile(result.marker, `${id}:${owner}`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    // An exclusive write can run out of space after creating the file. No checkout exists yet.
    if (await identity(root).catch(() => null) === owner) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOSPC" || code === "EDQUOT") await rm(result.marker, { force: true }).catch(() => {});
      await rmdir(root).catch(() => {});
    }
    throw error;
  }
  try {
    if (receipt) await writeFile(receipt, root, { flag: "wx", mode: 0o600 });
    return result;
  } catch (error) {
    await result.clean();
    throw error;
  }
}

/** Only visit recorded staging directories. A final destination is never recorded. */
export async function recoverClones(records: string) {
  for (const id of await readdir(records).catch(() => [])) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    const receipt = path.join(records, id);
    const root = await readFile(receipt, "utf8").catch(() => "");
    if (path.isAbsolute(root)) await stage(root, id, receipt).clean();
  }
}
