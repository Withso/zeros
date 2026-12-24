// Where a Cloud mirror service keeps its folder, apart from mirror-service.ts
// so the installer's `update` can name it without the CLI it bundles separately.
import path from "node:path";
import { canonicalHostPath } from "./profile";
import { CLI_FOLDER } from "../../cli-place";

/** Where every service of this CLI home keeps its folder: beside the CLI vault, which checks the same root. */
export function mirrorServicesRoot(home: string): string {
  return path.join(canonicalHostPath(home), CLI_FOLDER, "services");
}

/** The private folder that keeps this mirror service's settings, lock, stop request, marker, readiness and log. */
export function mirrorServiceFolder(home: string, label: string): string {
  return path.join(mirrorServicesRoot(home), label);
}
