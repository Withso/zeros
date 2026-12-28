import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { runningDirectHosts } from "../../src/engine/host/direct-registration";
import { runHostAttach } from "../../src/engine/host/attach";
import { HOST_ATTACH_EXIT } from "../../src/engine/host/attach-contract";
import { hostServiceLabel, hostServiceSpec, launchdPlist, previousHostUnit, systemdUnit } from "../../src/engine/host/service-definition";
import { installedServices, serviceCommand, type InstalledService } from "../../src/engine/host/service-inventory";
import type { AdmittedChannel } from "./controller";

function readRegistration(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o022) || stat.size > 65_536)
      throw new Error("Invalid service registration.");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function registeredProfile(service: InstalledService | undefined): string | null {
  const profile = service && serviceCommand(service, ["host"], ["--profile"])?.selector[1];
  return profile && isAbsolute(profile) && resolve(profile) === profile ? profile : null;
}

function localProfile(requested?: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") return null;
  const prefix = hostServiceLabel("");
  const suffix = process.platform === "darwin" ? ".plist" : ".service";
  try {
    let definition = "";
    let candidates = 0;
    const [service] = installedServices(prefix, {
      readDir(dir) {
        let names: string[];
        try { names = readdirSync(dir); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
        const matching = names.filter(name => name.startsWith(prefix) && name.endsWith(suffix) &&
          (requested ? name === hostServiceLabel(requested) + suffix : z.uuid().safeParse(name.slice(prefix.length, -suffix.length)).success));
        candidates = matching.length;
        return candidates === 1 ? matching : [];
      },
      readFile(file) {
        definition = readRegistration(file);
        return definition;
      },
    });
    let found: { profileId: string; profileRoot: string } | undefined;
    if (candidates) {
      const profileRoot = registeredProfile(service);
      if (!service || !profileRoot) return null;
      const profileId = service.label.slice(prefix.length);
      const spec = hostServiceSpec(profileRoot, { profileId, node: service.argv[0]!, launcher: service.argv[2]! });
      if (process.platform === "darwin" ? definition !== launchdPlist(spec)
        : definition !== systemdUnit(spec) && definition !== previousHostUnit(spec)) return null;
      found = { profileId, profileRoot };
    }
    for (const live of runningDirectHosts(requested)) {
      if (found && (found.profileId !== live.profileId || found.profileRoot !== live.profileRoot)) return null;
      found = live;
    }
    return found ?? null;
  } catch { return null; }
}

export function discoverLocalProfile(): string | null {
  return localProfile()?.profileId ?? null;
}

export function localProfileRoot(profileId: string): string | null {
  return z.uuid().safeParse(profileId).success ? localProfile(profileId)?.profileRoot ?? null : null;
}

export function openLocalHost(profileId: string): AdmittedChannel | null {
  const profile = localProfileRoot(profileId);
  return profile ? openHostAt(profile) : null;
}

export function openHostAt(profile: string): AdmittedChannel {
  // A registration locates a socket only. Never run its program or read the host's admin key.
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const ended = runHostAttach(["--profile", profile], { stdin, stdout, stderr: { write() {} } }).then(code => {
    stdin.destroy();
    stdout.end();
    return code === HOST_ATTACH_EXIT.notRunning ? { kind: "host-not-running" as const } : { kind: "ended" as const, code, signal: null };
  });
  return {
    ended,
    listen(receive) { stdout.on("data", receive); },
    send(bytes) { stdin.write(bytes); },
    close() { stdin.end(); },
  };
}
