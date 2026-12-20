import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zerosDataDir } from "../../../db/paths";

// These two files are embedded in the engine bundle. OpenCode loads a server
// plugin from a directory, including its package manifest for entry resolution.
const files = {
  "package.json": JSON.stringify({
    name: "zeros-opencode-permission-defaults", version: "1.0.0", type: "module",
    exports: { "./server": "./index.mjs", ".": "./index.mjs" },
  }) + "\n",
  "index.mjs": `const asked = ["shell", "edit", "webfetch", "websearch", "external_directory"];
const ask = action => ({ action, resource: "*", effect: "ask" });

export default {
  id: "zeros-opencode-permission-defaults",
  async setup(context) {
    await context.agent.transform(editor => {
      for (const { id } of editor.list()) {
        editor.update(id, agent => {
          // OpenCode starts every agent with allow-all. Keep all subsequently
          // registered native, plugin and user rules at higher precedence.
          // webfetch also covers Code Mode's fetch, and external_directory
          // every tool's path outside the project.
          const [first] = agent.permissions;
          const base = first?.action === "*" && first.resource === "*" && first.effect === "allow";
          agent.permissions.splice(base ? 1 : 0, 0, ...asked.map(ask));
          // A native subagent such as explore allows shell and web access
          // again after these, so a subagent asks last wherever it would
          // otherwise allow, without loosening a deny.
          if (agent.mode !== "subagent") return;
          for (const action of asked) {
            const last = agent.permissions.findLast(rule => rule.resource === "*" && (rule.action === action || rule.action === "*"));
            if (last?.effect === "allow") agent.permissions.push(ask(action));
          }
        });
      }
    });
  }
};
`,
};

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const generation = digest(JSON.stringify(files));
const integrityError = "OpenCode permission defaults are missing or damaged. Restore the Zeros-managed plugin before starting OpenCode.";

async function verify(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o222)) throw new Error(integrityError);
  for (const [name, source] of Object.entries(files)) {
    const file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o222) || stat.size !== Buffer.byteLength(source) ||
          digest(await file.readFile()) !== digest(source)) throw new Error(integrityError);
    } finally { await file.close(); }
  }
}

export async function prepareOpenCodePermissions(dataDir = zerosDataDir()): Promise<string> {
  let parent = dataDir;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  for (const part of ["agent-runtimes", "opencode", "permission-defaults"]) {
    parent = join(parent, part);
    await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(parent)).isDirectory()) throw new Error(integrityError);
  }
  const directory = join(parent, generation);
  const installed = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!installed) {
    const stage = await mkdtemp(join(parent, ".install-"));
    try {
      for (const [name, source] of Object.entries(files))
        await writeFile(join(stage, name), source, { mode: 0o444, flag: "wx" });
      await chmod(stage, 0o555);
      await rename(stage, directory).catch(async (error: NodeJS.ErrnoException) => {
        // macOS may report EACCES when the concurrent winner is read-only.
        // Accept it only if the destination exists; verify its bytes below.
        if (!["EEXIST", "ENOTEMPTY", "EACCES"].includes(error.code ?? "") ||
            !await lstat(directory).then(() => true, () => false)) throw error;
      });
    } finally {
      await chmod(stage, 0o700).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await rm(stage, { recursive: true, force: true });
    }
  }
  // A damaged installed generation must never silently run without its policy.
  try { await verify(directory); } catch { throw new Error(integrityError); }
  return pathToFileURL(directory).href;
}
