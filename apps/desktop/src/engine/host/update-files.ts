// What a host and the updater of its installation leave for each other, as private files in the installation's folder.
import { z } from "zod";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";

export const UPDATE_REQUEST = "update-request";
export const UPDATE_RESULT = "update-result";
/** The newest release the signed feed had, and when it was asked. */
export const UPDATE_FEED = "update-feed";
/** When the last run by itself or by a press came to an end. */
export const UPDATE_ENDED = "update-ended";
export const UPDATE_FILES: readonly string[] = [UPDATE_REQUEST, UPDATE_RESULT, UPDATE_FEED, UPDATE_ENDED];

const version = z.int().positive(), at = z.int().nonnegative();
const files = {
  [UPDATE_REQUEST]: z.strictObject({ version, at }),
  [UPDATE_RESULT]: z.strictObject({ outcome: z.enum(["updated", "no-space", "download-failed", "not-started", "failed"]), at, version }),
  [UPDATE_FEED]: z.strictObject({ version: version.nullable(), at }),
  [UPDATE_ENDED]: z.strictObject({ at }),
};
export type UpdateOutcome = z.infer<(typeof files)["update-result"]>["outcome"];

/** Null when absent, or no longer readable: each only tells what could be asked again. */
export function readUpdateFile<N extends keyof typeof files>(installation: string, name: N): z.infer<(typeof files)[N]> | null {
  try { return files[name].parse(JSON.parse(readPrivateFile(installation, name, 1024) ?? "null")) as z.infer<(typeof files)[N]>; } catch { return null; }
}
export function writeUpdateFile<N extends keyof typeof files>(installation: string, name: N, value: z.infer<(typeof files)[N]>): void {
  writePrivateFile(installation, name, JSON.stringify(value), { exclusive: false });
}
export const removeUpdateFile = (installation: string, name: keyof typeof files) => removePrivateFile(installation, name);
