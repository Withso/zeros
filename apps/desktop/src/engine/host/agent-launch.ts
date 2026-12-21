import { open, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import type { RemoteAgentProvider } from "@zeros/protocol/remote-agents";
import { resolveNpmSandboxRuntimeRoot } from "../agents/adapters/codex/binary-resolver";
import { trustedExecutable } from "./trusted-executable";

/**
 * What a provider CLI found on the host actually runs. A native binary runs
 * itself. A script runs under the interpreter its first line names, found as
 * the kernel or `env` would find it, which must be as trusted as the script.
 * An npm Codex wrapper is replaced by the native binary it would start.
 */
export type AgentLaunch = { executable: string; interpreter?: string };
/** Why a found CLI can't run: its interpreter is untrusted, or not on the session PATH. */
export type AgentLaunchRefusal = "untrusted" | "missing";

const SHEBANG_BYTES = 256;

/** The interpreter a script's `#!` line names, and its single argument; null for anything else. */
export function parseShebang(head: string): { interpreter: string; arg?: string } | null {
  if (!head.startsWith("#!")) return null;
  const line = head.slice(2).split("\n", 1)[0]!.replace(/\r$/, "").trim();
  const [interpreter, ...rest] = line.split(/[ \t]+/);
  if (!interpreter || !isAbsolute(interpreter) || rest.length > 1) return null;
  return rest.length ? { interpreter, arg: rest[0] } : { interpreter };
}

async function firstBytes(filename: string) {
  const file = await open(filename, "r");
  try {
    const buffer = Buffer.alloc(SHEBANG_BYTES);
    const { bytesRead } = await file.read(buffer, 0, SHEBANG_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("latin1");
  } finally { await file.close(); }
}

/** The native binary an npm `@openai/codex` wrapper at `script` would run, when it is installed beside it. */
export async function codexNativeTarget(script: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const root = dirname(dirname(script));
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { name?: unknown };
    if (manifest.name !== "@openai/codex" || basename(script) !== "codex.js") return null;
    const runtime = await resolveNpmSandboxRuntimeRoot(join(root, "package.json"));
    return runtime ? await realpath(join(runtime, "bin", platform === "win32" ? "codex.exe" : "codex")) : null;
  } catch { return null; }
}

/**
 * How `filename` runs. `pathDirs` is the PATH a session gets, which `env`
 * would search. Windows runs no scripts.
 */
export async function resolveAgentLaunch(provider: RemoteAgentProvider, filename: string, pathDirs: readonly string[]): Promise<AgentLaunch | AgentLaunchRefusal> {
  const head = await firstBytes(filename).catch(() => "");
  const shebang = parseShebang(head);
  if (!head.startsWith("#!")) return { executable: filename };
  if (!shebang || process.platform === "win32") return "untrusted";
  if (provider === "codex") {
    const native = await codexNativeTarget(filename);
    if (native) return await trustedExecutable(native, "codex") ? { executable: native } : "untrusted";
  }
  let interpreter = shebang.interpreter;
  let name = basename(interpreter);
  if (name === "env") {
    // `env -S …` and options are not followed: only `#!/usr/bin/env <program>`.
    if (!shebang.arg || shebang.arg.startsWith("-") || shebang.arg.includes("/")) return "untrusted";
    name = shebang.arg;
    let found: string | null = null;
    for (const dir of pathDirs) {
      const candidate = join(dir, name);
      if ((await stat(candidate).catch(() => null))?.isFile()) { found = await realpath(candidate).catch(() => null); break; }
    }
    if (!found) return "missing";
    interpreter = found;
  } else {
    interpreter = await realpath(interpreter).catch(() => "");
    if (!interpreter) return "missing";
  }
  return await trustedExecutable(interpreter, basename(interpreter)) ? { executable: filename, interpreter } : "untrusted";
}

/**
 * Windows npm installs a `.cmd` shim, which only cmd.exe can run. The host
 * never runs one: it follows the shim to the package it starts and uses that
 * package's native binary, which exists only for Codex today.
 */
export async function windowsNpmShimTarget(home: string, name: string, provider: RemoteAgentProvider): Promise<string | null> {
  if (provider !== "codex") return null;
  const shim = win32.join(home, "AppData", "Roaming", "npm", name + ".cmd");
  const script = npmShimScript(await readFile(shim, "utf8").catch(() => ""));
  return script ? codexNativeTarget(win32.join(win32.dirname(shim), script), "win32") : null;
}

/** The package script an npm `.cmd` shim starts, relative to the shim's folder; null for anything else. */
export function npmShimScript(text: string): string | null {
  const match = /"%dp0%\\(node_modules\\[^"%*?<>|]+\.js)"/i.exec(text);
  if (!match) return null;
  const relative = match[1]!;
  return relative.split("\\").includes("..") ? null : relative;
}
