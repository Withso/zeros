import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { zerosDataDir } from "../../../db/paths";
import { compareVersions } from "../../probes";
import type { AcpProviderDescriptor, AcpRuntimeTarget, AcpLaunchContext } from "./descriptor";

type Provider = Pick<AcpProviderDescriptor, "id" | "runtime">;
const installs = new Map<string, Promise<void>>();
const execute = promisify(execFile);

function safePath(path: string) {
  if (!path.split("/").every(part => /^[a-zA-Z0-9_][a-zA-Z0-9._+-]*$/.test(part))) {
    throw new Error("Invalid ACP runtime manifest path");
  }
  return path;
}

export function acpRuntimeLocation(provider: Provider) {
  const platform = process.platform + "-" + process.arch;
  const target = provider.runtime.targets[platform];
  if (!target) throw new Error("No managed runtime for " + platform);
  const parent = join(zerosDataDir(), "agent-runtimes", safePath(provider.id), safePath(provider.runtime.version));
  const root = join(parent, platform);
  return { root, target, executable: join(root, safePath(target.executablePath)) };
}

async function install(root: string, target: AcpRuntimeTarget, provider: Provider, context?: AcpLaunchContext) {
  if (new URL(target.archiveUrl).protocol !== "https:") throw new Error("The runtime download requires HTTPS");
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(dirname(root), ".install-"));
  const stage = scratch;
  const file = join(stage, safePath(target.executablePath));
  const locked: string[] = [];
  try {
    const response = await fetch(target.archiveUrl, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error("Could not download ACP runtime (HTTP " + response.status + ")");
    const archive = join(scratch, ".download.tgz");
    const hash = createHash("sha512");
    await pipeline(response.body, async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(archive, { flags: "wx", mode: 0o600 }));
    if ("sha512-" + hash.digest("base64") !== target.integrity) throw new Error("ACP runtime checksum mismatch");
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    // Extract one pinned member to stdout. Archive paths and links never select a host destination.
    const tar = spawn("tar", ["-xzOf", archive, target.executablePath], { stdio: ["ignore", "pipe", "ignore"] });
    await Promise.all([
      pipeline(tar.stdout, createWriteStream(file, { flags: "wx", mode: 0o500 })),
      new Promise<void>((resolve, reject) => {
        tar.once("error", reject);
        tar.once("close", code => code === 0 ? resolve() : reject(new Error("Could not extract " + basename(file))));
      }),
    ]);
    await rm(archive);
    await chmod(file, 0o555);
    await probeVersion(provider, file, true, context);
    for (let folder = dirname(file); ; folder = dirname(folder)) {
      await chmod(folder, 0o555);
      locked.push(folder);
      if (folder === stage) break;
    }
    try {
      await rename(stage, root);
      locked.length = 0;
    } catch (error) {
      // A separate engine may have published the same verified pin first.
      if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await access(join(root, target.executablePath));
    }
  } finally {
    for (const folder of locked.reverse()) await chmod(folder, 0o700);
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function resolveAcpRuntime(provider: Provider, override?: string, context?: AcpLaunchContext) {
  let executable = override;
  if (executable && !isAbsolute(executable)) throw new Error("Choose an absolute ACP executable path");
  if (!executable) {
    const location = acpRuntimeLocation(provider);
    executable = location.executable;
    try {
      await access(executable);
    } catch {
      let pending = installs.get(location.root);
      if (!pending) {
        pending = install(location.root, location.target, provider, context).finally(() => installs.delete(location.root));
        installs.set(location.root, pending);
      }
      await pending;
    }
  }
  const version = await probeVersion(provider, executable, !override, context);
  return { executable, version };
}

async function probeVersion(provider: Provider, executable: string, pinned: boolean, context?: AcpLaunchContext) {
  const args = [...(provider.runtime.versionArgs ?? ["--version"])];
  const spec = context?.executionBoundary?.wrapSpawn({ command: executable, args, cwd: context.cwd, env: context.env ?? {}, stdio: "pipe" });
  const probe = execute(spec?.command ?? executable, [...(spec?.args ?? args)], {
    env: spec?.env ?? context?.env ?? { PATH: process.env.PATH }, cwd: spec?.cwd ?? context?.cwd,
    timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 32768,
  });
  if (spec && context?.executionBoundary) {
    if (probe.child.pid) context.executionBoundary.trackProcess(probe.child);
    else context.executionBoundary.cancelUnstartedLaunch?.(spec);
  }
  const { stdout } = await probe.catch(() => { throw new Error("Could not probe " + provider.id + " executable version"); });
  const version = provider.runtime.parseVersion ? provider.runtime.parseVersion(stdout) : stdout.match(/\d+\.\d+\.\d+/)?.[0];
  if (!version || compareVersions(version, provider.runtime.minimumVersion) < 0) {
    throw new Error(provider.id + " requires version " + provider.runtime.minimumVersion + " or newer");
  }
  if (pinned && version !== provider.runtime.version) throw new Error("Installed ACP runtime version does not match its pin");
  return version;
}
