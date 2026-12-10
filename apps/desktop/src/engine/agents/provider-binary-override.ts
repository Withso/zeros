import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { parseCliVersion, type ProviderBinaryOverride } from "@zeros/protocol/provider-notice-policy";

import { isExecutableFileSync } from "./adapters/claude-sdk/binary-resolver";

export const OVERRIDE_VERSION_TIMEOUT_MS = 2_000;

export interface OverrideVersionProbeDeps {
  run?: (binary: string, args: string[], timeoutMs: number) => Promise<string>;
  timeoutMs?: number;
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

type VersionEntry = { mtimeMs: number; version?: string | null; pending?: Promise<string | null> };
const versions = new Map<string, VersionEntry>();

export function resetOverrideBinaryVersionsForTests(): void {
  versions.clear();
}

function modifiedAt(binary: string): number | null {
  try {
    return statSync(binary).mtimeMs;
  } catch {
    return null;
  }
}

function runVersion(binary: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout, stderr) => error ? reject(error) : resolve(`${stdout}\n${stderr}`));
  });
}

/** One `--version` per path and mtime. A hang, failure or unparsable output
 * caches null, so a broken binary is not respawned on every failed turn. */
export function probeOverrideBinaryVersion(
  binary: string,
  deps: OverrideVersionProbeDeps = {},
): Promise<string | null> {
  const mtimeMs = modifiedAt(binary);
  if (mtimeMs === null) return Promise.resolve(null);
  const cached = versions.get(binary);
  if (cached?.mtimeMs === mtimeMs) {
    if (cached.version !== undefined) return Promise.resolve(cached.version);
    if (cached.pending) return cached.pending;
  }
  const timeoutMs = deps.timeoutMs ?? OVERRIDE_VERSION_TIMEOUT_MS;
  const entry: VersionEntry = { mtimeMs };
  let timer: ReturnType<typeof setTimeout> | undefined;
  entry.pending = Promise.race([
    (deps.run ?? runVersion)(binary, ["--version"], timeoutMs).then(parseCliVersion, () => null),
    new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
  ]).then(version => {
    clearTimeout(timer);
    entry.version = version;
    entry.pending = undefined;
    return version;
  });
  versions.set(binary, entry);
  return entry.pending;
}

/** Synchronous: reports the version already probed and starts a probe otherwise. */
export function providerBinaryOverrideInfo(
  binary: string,
  bundledVersion: string | null,
  deps: OverrideVersionProbeDeps = {},
): ProviderBinaryOverride {
  const cached = versions.get(binary);
  const version = cached && cached.mtimeMs === modifiedAt(binary) ? cached.version : undefined;
  if (version === undefined) void probeOverrideBinaryVersion(binary, deps);
  return {
    source: "override",
    ...(version ? { version } : {}),
    ...(bundledVersion ? { bundledVersion } : {}),
  };
}
