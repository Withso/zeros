import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { runHostAttach } from "../../src/engine/host/attach";
import { HOST_ATTACH_EXIT } from "../../src/engine/host/attach-contract";
import { hostServiceLabel, hostServiceSpec, launchdPlist, systemdUnit } from "../../src/engine/host/service-definition";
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

export function discoverLocalProfile(): string | null {
  if (process.platform !== "darwin" && process.platform !== "linux") return null;
  const prefix = hostServiceLabel("");
  const suffix = process.platform === "darwin" ? ".plist" : ".service";
  let definition = "";
  const [service] = installedServices(prefix, {
    readDir(dir) {
      let names: string[];
      try { names = readdirSync(dir); } catch { return []; }
      const candidates = names.filter(name => name.startsWith(prefix) && name.endsWith(suffix) &&
        z.uuid().safeParse(name.slice(prefix.length, -suffix.length)).success);
      return candidates.length === 1 ? candidates : [];
    },
    readFile(file) {
      definition = readRegistration(file);
      return definition;
    },
  });
  const profile = registeredProfile(service);
  if (!service || !profile) return null;
  const profileId = service.label.slice(prefix.length);
  // The inventory parser can read the first command of a definition with multiple commands.
  try {
    const spec = hostServiceSpec(profile, { profileId, node: service.argv[0]!, launcher: service.argv[2]! });
    const expected = process.platform === "darwin" ? launchdPlist(spec) : systemdUnit(spec);
    return definition === expected ? profileId : null;
  } catch { return null; }
}

export function openLocalHost(profileId: string): AdmittedChannel | null {
  if ((process.platform !== "darwin" && process.platform !== "linux") || !z.uuid().safeParse(profileId).success) return null;
  const label = hostServiceLabel(profileId);
  const [service] = installedServices(label, {
    readDir: () => [label + (process.platform === "darwin" ? ".plist" : ".service")],
    readFile: readRegistration,
  });
  const profile = registeredProfile(service);
  if (!profile) return null;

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
