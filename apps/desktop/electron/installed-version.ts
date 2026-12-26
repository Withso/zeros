import { readFileSync } from "node:fs";
import path from "node:path";

/** The version of the program on disk. It differs from the running one once
 * another person on this Mac updated the app they share. Null off macOS and
 * when the bundle can't be read. */
export function installedVersion(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const plist = readFileSync(path.join(path.dirname(process.execPath), "..", "Info.plist"), "utf8");
    return /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<\s]{1,64})\s*<\/string>/.exec(plist)?.[1] ?? null;
  } catch {
    return null;
  }
}
