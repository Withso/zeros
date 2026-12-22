import { join } from "node:path";

declare const __ZEROS_HOST_PACKAGE__: boolean;

/** The file every provider process of a host's sessions starts under, which owns and ends it. */
export const HOST_SUPERVISOR_FILE = "host-process-supervisor.mjs";

/**
 * The agent process supervisor: in a host package, the signed file beside
 * the engine, which the package's launcher verifies with the rest; in a
 * checkout, its source.
 */
export function hostSupervisorScript(): string {
  return typeof __ZEROS_HOST_PACKAGE__ !== "undefined" && __ZEROS_HOST_PACKAGE__
    ? join(__dirname, HOST_SUPERVISOR_FILE)
    : join(__dirname, "..", "agents", "containment", HOST_SUPERVISOR_FILE);
}
