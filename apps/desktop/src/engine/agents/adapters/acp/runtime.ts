import type { AgentInstallProgress } from "@zeros/protocol/messages";
import {
  acquireExclusiveLock,
  LockBusyError,
  ownerAlive,
} from "../../../../../../../scripts/exclusive-file-lock.mjs";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  rm,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { zerosDataDir } from "../../../db/paths";
import { compareVersions } from "../../probes";
import { renameReadOnlyFolder } from "../../rename-folder";
import type {
  AcpProviderDescriptor,
  AcpRuntimeTarget,
  AcpLaunchContext,
} from "./descriptor";

type Provider = Pick<AcpProviderDescriptor, "id" | "runtime">;
type RuntimeContext = Pick<AcpLaunchContext, "cwd" | "executionBoundary"> & {
  hostInstall?: HostInstall;
};
type HostInstall = {
  trusted(file: string): Promise<boolean>;
  tar?: string;
  env?: Record<string, string>;
  protectedBy?: "access-list";
};
const hostEnvironment = (host: HostInstall) => host.env ?? { PATH: "/usr/bin:/bin" };
const installs = new Map<string, Promise<void>>();
const execute = promisify(execFile);
type InstallListener = (agentId: string, progress: AgentInstallProgress) => void;
const listeners = new Set<InstallListener>();
const progress = new Map<string, AgentInstallProgress>();

export function replayAcpInstalls(listener: InstallListener) {
  for (const [id, value] of progress) listener(id, value);
}

export function onAcpInstall(listener: InstallListener) {
  listeners.add(listener);
  replayAcpInstalls(listener);
  return () => listeners.delete(listener);
}

function report(id: string, value: AgentInstallProgress) {
  if (progress.get(id) === value) return;
  if (value === null) progress.delete(id);
  else progress.set(id, value);
  for (const listener of listeners) listener(id, value);
}

function agentName(id: string) {
  return id === "opencode" ? "OpenCode" : id === "antigravity" ? "Antigravity" : "the agent";
}

function diskFull(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOSPC";
}

function safePath(path: string) {
  if (
    !path
      .split("/")
      .every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9._+-]*$/.test(part))
  ) {
    throw new Error("Invalid ACP runtime manifest path");
  }
  return path;
}

export function acpRuntimeLocation(provider: Provider, dataDir = zerosDataDir()) {
  const platform = process.platform + "-" + process.arch;
  const target = provider.runtime.targets[platform];
  if (!target) throw new Error("No managed runtime for " + platform);
  const parent = join(
    dataDir,
    "agent-runtimes",
    safePath(provider.id),
    safePath(provider.runtime.version),
  );
  const root = join(parent, platform);
  return {
    root,
    target,
    executable: join(root, safePath(target.executablePath)),
  };
}

async function installUnderLock(
  root: string,
  target: AcpRuntimeTarget,
  provider: Provider,
  context?: RuntimeContext,
) {
  const deadline = Date.now() + 360_000;
  for (;;) {
    let release: () => void;
    try {
      release = acquireExclusiveLock({
        file: root + ".lock",
        // A PID alone outlives a reboot; ownerAlive also checks the run it names.
        classify: ({ owner }) => (owner && ownerAlive(owner) ? "live" : "stale"),
      });
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      if (context?.hostInstall && Date.now() > deadline)
        throw new Error(
          "Another process is still installing this agent. Retry the download.",
        );
      if (!context?.hostInstall) report(provider.id, "downloading");
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    try {
      const installed = await stat(join(root, target.executablePath)).then(
        (info) => info.isFile(),
        () => false,
      );
      if (!installed) await install(root, target, provider, context);
      return;
    } finally {
      release();
    }
  }
}

async function download(id: string, url: string, archive: string, host: boolean) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), host ? 300_000 : 60_000);
  try {
    if (!host) report(id, "downloading");
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok || !response.body)
      throw new Error("Could not download ACP runtime (HTTP " + response.status + ")");
    const total = Number(response.headers.get("content-length"));
    const known = Number.isSafeInteger(total) && total > 0 && !response.headers.has("content-encoding");
    if (!host && known) report(id, 0);
    let received = 0;
    const hash = createHash("sha512");
    await pipeline(
      response.body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          if (!host && chunk.byteLength) {
            timer.refresh();
            received += chunk.byteLength;
            if (known) report(id, Math.min(100, Math.floor(received * 100 / total)));
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
      { signal: controller.signal },
    );
    if (!host) report(id, "installing");
    return hash;
  } catch (error) {
    if (host || diskFull(error)) throw error;
    const reason = controller.signal.aborted ? " Nothing arrived for a minute." : "";
    throw new Error(`Couldn’t download ${agentName(id)}.${reason} Check your connection.`);
  } finally {
    clearTimeout(timer);
  }
}

async function install(
  root: string,
  target: AcpRuntimeTarget,
  provider: Provider,
  context?: RuntimeContext,
) {
  if (new URL(target.archiveUrl).protocol !== "https:")
    throw new Error("The runtime download requires HTTPS");
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(dirname(root), ".install-"));
  const stage = scratch;
  const file = join(stage, safePath(target.executablePath));
  const locked: string[] = [];
  try {
    const archive = join(scratch, ".download.tgz");
    const hash = await download(provider.id, target.archiveUrl, archive, !!context?.hostInstall);
    const integrity = /^[0-9a-f]{128}$/i.test(target.integrity)
      ? "sha512-" + Buffer.from(target.integrity, "hex").toString("base64")
      : target.integrity;
    if ("sha512-" + hash.digest("base64") !== integrity)
      throw new Error("ACP runtime checksum mismatch");
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    // Extract one pinned member to stdout. Archive paths and links never select a host destination.
    const host = context?.hostInstall;
    const tar = spawn(host?.tar ?? "tar", ["-xzOf", archive, target.executablePath], {
      stdio: ["ignore", "pipe", "ignore"],
      // Host installation must not honor checkout-supplied tools or archive options.
      ...(host && { env: hostEnvironment(host), cwd: scratch }),
    });
    await Promise.all([
      pipeline(
        tar.stdout,
        createWriteStream(file, { flags: "wx", mode: 0o600 }),
      ),
      new Promise<void>((resolve, reject) => {
        tar.once("error", reject);
        tar.once("close", (code) =>
          code === 0
            ? resolve()
            : reject(new Error("Could not extract " + basename(file))),
        );
      }),
    ]);
    await rm(archive);
    if (process.platform === "darwin" && target.macosTeamId) {
      if (!/^[A-Z0-9]{10}$/.test(target.macosTeamId))
        throw new Error("Invalid macOS signing team");
      const requirement =
        '=anchor apple generic and certificate leaf[subject.OU] = "' +
        target.macosTeamId +
        '"';
      await execute("/usr/bin/codesign", [
        "--verify",
        "--strict",
        "-R",
        requirement,
        file,
      ]).catch(() => {
        throw new Error(
          "The downloaded agent has an unexpected macOS signature.",
        );
      });
      await execute("/usr/bin/xattr", [
        "-w",
        "com.apple.quarantine",
        "0081;" + Math.floor(Date.now() / 1000).toString(16) + ";Zeros;",
        file,
      ]);
    }
    const useFileModes = host?.protectedBy !== "access-list";
    if (useFileModes) await chmod(file, 0o555);
    await probeVersion(provider, file, true, context);
    if (useFileModes) {
      for (let folder = dirname(file); ; folder = dirname(folder)) {
        await chmod(folder, 0o555);
        locked.push(folder);
        if (folder === stage) break;
      }
    }
    try {
      await renameReadOnlyFolder(stage, root);
      locked.length = 0;
    } catch (error) {
      // A separate engine may have published the same verified pin first.
      if (
        !["ENOTEMPTY", "EEXIST"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
      await access(join(root, target.executablePath));
    }
  } finally {
    for (const folder of locked.reverse()) await chmod(folder, 0o700);
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function resolveAcpRuntime(
  provider: Provider,
  override?: string,
  launch?: AcpLaunchContext,
  host?: HostInstall & { dataDir: string; cwd: string },
) {
  const context: RuntimeContext | undefined = host ? { cwd: host.cwd, hostInstall: host } : launch;
  let executable = override;
  if (executable && !isAbsolute(executable))
    throw new Error("Choose an absolute ACP executable path");
  if (!executable) {
    const location = acpRuntimeLocation(provider, host?.dataDir);
    executable = location.executable;
    try {
      await access(executable);
    } catch {
      let pending = installs.get(location.root);
      if (!pending) {
        pending = installUnderLock(
          location.root,
          location.target,
          provider,
          context,
        ).catch(error => {
          if (!host && diskFull(error)) throw new Error("Not enough space on this Mac.");
          throw error;
        }).finally(() => {
          installs.delete(location.root);
          if (!host) report(provider.id, null);
        });
        installs.set(location.root, pending);
      }
      await pending;
    }
  }
  const version = await probeVersion(provider, executable, !override, context);
  return { executable, version };
}

/** Inventory reads never download or execute a binary. Only the verified
 * managed directory name establishes a version without a process probe. */
export async function inspectAcpRuntime(provider: Provider, override?: string) {
  const executable = override ?? acpRuntimeLocation(provider).executable;
  if (!isAbsolute(executable))
    throw new Error("Choose an absolute ACP executable path");
  const info = await stat(executable).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw new Error("Could not inspect the selected agent executable");
  });
  if (!info?.isFile()) return {};
  return {
    executable,
    version: override ? undefined : provider.runtime.version,
  };
}

async function probeVersion(
  provider: Provider,
  executable: string,
  pinned: boolean,
  context?: RuntimeContext,
) {
  if (context?.hostInstall && !await context.hostInstall.trusted(executable))
    throw new Error("Untrusted host runtime");
  const args = [...(provider.runtime.versionArgs ?? ["--version"])];
  // Version checks must not receive the chat environment, saved provider
  // credentials or inherited model API keys.
  const env: Record<string, string> = {
    ...(context?.hostInstall ? hostEnvironment(context.hostInstall) : {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ...(process.platform === "win32" && process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
    }),
    // Without it OpenCode asks the system for a home, and writes its log there even when this process has another one.
    HOME: homedir(),
    ...(process.platform === "win32" && { USERPROFILE: homedir() }),
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  };
  const spec = context?.executionBoundary?.wrapSpawn({
    command: executable,
    args,
    cwd: context.cwd,
    env,
    stdio: "pipe",
  });
  const probe = execute(
    spec?.command ?? executable,
    [...(spec?.args ?? args)],
    {
      env: spec?.env ?? env,
      cwd: spec?.cwd ?? context?.cwd,
      timeout: 10_000,
      killSignal: "SIGKILL",
      maxBuffer: 32768,
    },
  );
  if (spec && context?.executionBoundary) {
    if (probe.child.pid) context.executionBoundary.trackProcess(probe.child);
    else context.executionBoundary.cancelUnstartedLaunch?.(spec);
  }
  const { stdout } = await probe.catch(() => {
    throw new Error(
      "Could not run the " +
        provider.id +
        " version probe. Check the executable path and operating-system execution permissions",
    );
  });
  const version = provider.runtime.parseVersion
    ? provider.runtime.parseVersion(stdout)
    : stdout.match(/\d+\.\d+\.\d+/)?.[0];
  if (
    !version ||
    compareVersions(version, provider.runtime.minimumVersion) < 0
  ) {
    throw new Error(
      provider.id +
        " requires version " +
        provider.runtime.minimumVersion +
        " or newer",
    );
  }
  if (pinned && version !== provider.runtime.version)
    throw new Error("Installed ACP runtime version does not match its pin");
  return version;
}
