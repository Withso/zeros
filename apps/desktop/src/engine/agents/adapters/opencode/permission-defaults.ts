import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zerosDataDir } from "../../../db/paths";
import { renameReadOnlyFolder } from "../../rename-folder";
import { insideCheckout } from "../shared/inside-checkout";

/** Set in a host session's environment: a person answers there, whatever the account's own rules allow. */
export const OPENCODE_HOST_QUESTIONS_ENV = "ZEROS_OPENCODE_HOST_QUESTIONS";

// These two files are embedded in the engine bundle. OpenCode loads a server
// plugin from a directory, including its package manifest for entry resolution.
const pluginFiles = (name: string, source: string) => ({
  "package.json": JSON.stringify({ name, version: "1.0.0", type: "module", exports: { "./server": "./index.mjs", ".": "./index.mjs" } }) + "\n",
  "index.mjs": source,
});
type PluginFiles = ReturnType<typeof pluginFiles>;

const defaults = pluginFiles("zeros-opencode-permission-defaults", `const asked = ["shell", "edit", "webfetch", "websearch", "external_directory"];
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
`);

const hostQuestions = pluginFiles("zeros-opencode-host-questions", `import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

const reads = new Set(["read", "glob", "grep"]);
// These act on nothing by themselves: a subagent's own tools ask.
const harmless = new Set(["question", "todowrite", "subagent"]);
// OpenCode's other tools of its own never ask: they plan work for when nobody is there, make worktrees, read and change its
// other sessions and reach its other machines. So they aren't offered. A connected (MCP) server's tools are, and ask.
const known = new Set([...reads, ...harmless, "shell", "edit", "write", "patch", "webfetch", "websearch", "skill"]);
const own = /^(automation|browser|machine|opencode)(\\.|$)/;
const insideCheckout = ${insideCheckout};
const inside = name => insideCheckout({ lstatSync, realpathSync }, path, process.cwd(), name);

// A host cannot accept a later reply after the turn ends. Even in Full Code Mode
// keep shell direct: the enclosing execute job has its own background timer.
function foregroundShell(tool) {
  tool.options = { ...tool.options, codemode: false };
  tool.description = "Run a shell command in the foreground and return its output. Commands wait at most eight minutes. A shorter positive timeout in milliseconds applies. Background execution is unavailable.";
  const execute = tool.execute;
  tool.execute = async (input, context) => {
    const limit = Math.min(input.timeout || Infinity, 8 * 60_000);
    const deadline = new AbortController();
    const signal = AbortSignal.any([context.signal, deadline.signal]);
    let timer;
    try {
      // OpenCode 2.4.4 detaches on its own timeout. Interrupt first, with
      // room for cancellation before ACP's ten-minute inactivity limit.
      const result = await execute({ ...input, background: false, timeout: 9 * 60_000 }, {
        ...context, signal,
        progress(update) {
          // The native shell supplies its ID only after permission and spawn.
          if (update.shellID && !timer) timer = setTimeout(() => deadline.abort(), limit);
          return context.progress(update);
        },
      });
      // A cooperative stop may still settle with a result.
      signal.throwIfAborted();
      if (result.metadata?.status === "running")
        throw new Error("The command is still running. Its result won't appear here automatically.");
      return result;
    } catch (error) {
      if (context.signal.aborted) throw new Error("Stopped waiting for the command.");
      if (deadline.signal.aborted)
        throw new Error("The command timed out after " + limit + " ms. Cancellation was requested. Check whether it is still running before retrying.");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

export default {
  id: "zeros-opencode-host-questions",
  async setup(context) {
    // OpenCode 2.4.4 asks this last, after every rule and saved approval. What one of them denies never gets here.
    await context.permission.hook("evaluate", event => {
      if (event.effect !== "allow" || harmless.has(event.action)) return;
      const names = event.action === "read" ? event.resources : [event.metadata?.path ?? "."];
      if (!reads.has(event.action) || !names.every(inside)) event.effect = "ask";
    });
    // Zeros' own tools as they are, not inside a program of the model's: OpenCode would ask for that too, with its text.
    await context.mcp.transform(draft => {
      for (const [name, server] of draft.list()) if (name === "zeros") server.codemode = false;
    });
    await context.tool.transform(draft => {
      for (const { id, options } of draft.list()) {
        if (options?.namespace ? own.test(options.namespace) : !known.has(id)) draft.remove(id);
        else if (id === "shell" && !options?.namespace) draft.update(id, foregroundShell);
      }
    });
  }
};
`);

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const integrityError = "OpenCode permission defaults are missing or damaged. Restore the Zeros-managed plugin before starting OpenCode.";

async function verify(directory: string, files: PluginFiles): Promise<void> {
  let info = await lstat(directory);
  // Its owner may write in it while another engine puts it there on an older macOS, and still if that one was stopped then.
  if (process.platform === "darwin" && info.isDirectory() && (info.mode & 0o222) === 0o200) {
    await chmod(directory, 0o555);
    info = await lstat(directory);
  }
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

export const prepareOpenCodePermissions = (dataDir = zerosDataDir()) => install("permission-defaults", defaults, dataDir);
export const prepareOpenCodeHostQuestions = (dataDir = zerosDataDir()) => install("host-questions", hostQuestions, dataDir);

async function install(name: string, files: PluginFiles, dataDir: string): Promise<string> {
  let parent = dataDir;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  for (const part of ["agent-runtimes", "opencode", name]) {
    parent = join(parent, part);
    await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(parent)).isDirectory()) throw new Error(integrityError);
  }
  const directory = join(parent, digest(JSON.stringify(files)));
  const installed = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!installed) {
    const stage = await mkdtemp(join(parent, ".install-"));
    try {
      for (const [file, source] of Object.entries(files))
        await writeFile(join(stage, file), source, { mode: 0o444, flag: "wx" });
      await chmod(stage, 0o555);
      await renameReadOnlyFolder(stage, directory).catch(async (error: NodeJS.ErrnoException) => {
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
  try { await verify(directory, files); } catch { throw new Error(integrityError); }
  return pathToFileURL(directory).href;
}
