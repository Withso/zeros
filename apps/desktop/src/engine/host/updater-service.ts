import { createHash, randomInt } from "node:crypto";
import path from "node:path";
import { assertServiceSpec, type ServiceSpec } from "./service-definition";
import { installService, runNightly, serviceState, uninstallService, type ServiceInstallDeps } from "./service-install";
import { installedServices, serviceCommand, type ServiceInventoryDeps } from "./service-inventory";
import { runningSupervisor } from "./service-runner";
import { holdFirstUpdate } from "./update-files";
import { HOST_SERVICE_PREFIX } from "./update-record";

/** One per installation. Its own service: whatever a host's service starts ends with it, also an update that stops that host. */
export const updaterLabel = (installation: string) => "build.zeros.update." + createHash("sha256").update(installation).digest("hex").slice(0, 16);

/** Between 2 and 5 at night, a time of its own for each computer, so that they don't all ask at once. */
export function updaterSpec(installation: string, node: string, logDirectory: string, minutes = randomInt(180)): ServiceSpec {
  return {
    label: updaterLabel(installation), description: "Zeros update",
    program: node, args: ["--no-global-search-paths", path.join(installation, "zeros.cjs"), "update", "--automatic"],
    workingDirectory: installation, logDirectory, nightly: { hour: 2 + Math.floor(minutes / 60), minute: minutes % 60 },
  };
}

export function installUpdater(spec: ServiceSpec, deps: ServiceInstallDeps = {}): void {
  assertServiceSpec(spec, deps.platform);
  try { holdFirstUpdate(spec.workingDirectory); } catch { /* Then it may update at once, as it does at each sign-in. */ }
  installService(spec, deps);
}

export const startUpdater = (installation: string, deps: ServiceInstallDeps = {}): boolean => runNightly(updaterLabel(installation), deps);

/** Goes with the last host service that runs from this installation. */
export function removeUnusedUpdater(installation: string, deps: ServiceInstallDeps = {}, inventory: ServiceInventoryDeps = {}): void {
  const launcher = path.join(installation, "zeros.cjs");
  if (installedServices(HOST_SERVICE_PREFIX, inventory).some(service => serviceCommand(service, ["host"], ["--profile"])?.launcher === launcher)) return;
  uninstallService(updaterLabel(installation), deps, true);
}

/** Whether an update can stop and start the host of this profile. Asks the system at most once a minute: the host waits for each answer. */
export function updaterManages(
  installation: string, profileRoot: string, now = Date.now, deps: ServiceInstallDeps = {},
  supervised = () => runningSupervisor(profileRoot, "zeros-host-service") !== null,
): () => boolean {
  let known = { at: -Infinity, managed: false };
  return () => {
    if (Math.abs(now() - known.at) >= 60_000) known = { at: now(), managed: supervised() && serviceState(updaterLabel(installation), deps).installed };
    return known.managed;
  };
}
