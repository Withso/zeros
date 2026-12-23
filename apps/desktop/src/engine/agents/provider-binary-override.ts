import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
  parseCliVersion,
  type ProviderBinaryCause,
  type ProviderBinaryOverride,
} from "@zeros/protocol/provider-notice-policy";

import { privateStartDirectory } from "../env/private-directory";
import { isExecutableFileSync } from "./adapters/claude-sdk/binary-resolver";
import { probeCliVersion, type ProbeCommandRunner } from "./probes";

export const OVERRIDE_VERSION_TIMEOUT_MS = 2_000;
const OUTPUT_LIMIT = 64 * 1024;

type RunVersion = (
  ...args: Parameters<ProbeCommandRunner["run"]>
) => Promise<{ exitCode: number | null; stdout: string; stderr?: string }>;

export interface OverrideVersionProbeOptions {
  run?: RunVersion;
  timeoutMs?: number;
  /** PATH for a wrapper script's interpreter (the session's PATH). */
  pathValue?: string;
}

/** The Settings executable path the provider's resolver would select, or null.
 * Mirrors tier 1 of claude-sdk/binary-resolver.ts and codex/binary-resolver.ts;
 * Cursor never runs an override. */
export function overrideBinaryPath(agentId: string, cliBinary: string | undefined): string | null {
  const override = cliBinary?.trim();
  if (!override) return null;
  if (agentId === "claude") return isExecutableFileSync(override) ? override : null;
  if (agentId === "codex") return existsSync(override) ? override : null;
  return null;
}

/** npm tarballs pin mtime to 1985 and the Nix store to 1, so a replaced binary
 * can keep its mtime; its inode, size or ctime still change. */
function binaryIdentity(binary: string): string | null {
  try {
    const real = realpathSync(binary);
    const st = statSync(real);
    return `${real}\0${st.dev}:${st.ino}\0${st.size}\0${st.ctimeMs}`;
  } catch {
    return null;
  }
}

const running = new Set<ChildProcess>();

function killProbe(child: ChildProcess): void {
  // Once the leader has exited its pid may be reused; never signal it again.
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    // The npm `codex` wrapper leaves its native child behind unless the whole
    // group goes.
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}

/** Stop probes still running at engine shutdown. */
export function disposeOverrideVersionProbes(): void {
  for (const child of running) killProbe(child);
  running.clear();
}

/** The custom binary is not yet trusted with the engine's authority variables
 * or a session's credentials: it gets only PATH and HOME, in a neutral cwd. */
function probeEnv(pathValue: string | undefined): Record<string, string> {
  const env: Record<string, string> = { PATH: pathValue ?? process.env.PATH ?? "", HOME: homedir() };
  if (process.platform === "win32") {
    for (const name of ["SystemRoot", "PATHEXT", "TEMP", "TMP"]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
  }
  return env;
}

export function runVersionCommand(
  binary: string,
  args: string[],
  options: { timeoutMs: number; pathValue?: string },
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(binary, args, {
        cwd: privateStartDirectory(),
        env: probeEnv(options.pathValue),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    running.add(child);
    const output = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream]?.setEncoding("utf8").on("data", (chunk: string) => {
        if (output[stream].length < OUTPUT_LIMIT) output[stream] += chunk;
      });
    }
    const timer = setTimeout(() => {
      killProbe(child);
      reject(new Error("version probe timed out"));
    }, options.timeoutMs);
    timer.unref?.();
    child.once("exit", () => running.delete(child));
    child.once("error", (error) => {
      clearTimeout(timer);
      running.delete(child);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, ...output });
    });
  });
}

function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("version probe timed out")), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** One `--version` per binary identity, through the Settings version cache.
 * A hang, failure or unparsable output is unknown (null). */
export async function probeOverrideBinaryVersion(
  binary: string,
  options: OverrideVersionProbeOptions = {},
): Promise<string | null> {
  const identity = binaryIdentity(binary);
  if (!identity) return null;
  const timeoutMs = options.timeoutMs ?? OVERRIDE_VERSION_TIMEOUT_MS;
  const run: RunVersion = options.run ??
    ((target, args) => runVersionCommand(target, args, { timeoutMs, pathValue: options.pathValue }));
  const raw = await probeCliVersion(binary, {
    cacheKey: `override\0${identity}`,
    // Parse here: the shared cache keeps unparsable output as the version and
    // its looser pattern reads `v1.2.3` as `2.3`.
    run: async (target, args, runOptions) => {
      const result = await bounded(run(target, args, { ...runOptions, timeoutMs }), timeoutMs);
      // A wrapper's stderr warning can name its interpreter's version.
      const version = parseCliVersion(result.stdout) ?? parseCliVersion(result.stderr ?? "");
      return { exitCode: result.exitCode, stdout: version ?? "" };
    },
  });
  return raw ? parseCliVersion(raw) : null;
}

/** Waits at most for the bounded probe, which dispatch normally already
 * started, so a fast startup failure still records the version. */
export async function providerBinaryOverrideInfo(
  binary: string,
  cause: ProviderBinaryCause,
  bundledVersion: string | null,
  options: OverrideVersionProbeOptions = {},
): Promise<ProviderBinaryOverride> {
  const version = await probeOverrideBinaryVersion(binary, options);
  return {
    source: "override",
    cause,
    ...(version ? { version } : {}),
    ...(bundledVersion ? { bundledVersion } : {}),
  };
}
