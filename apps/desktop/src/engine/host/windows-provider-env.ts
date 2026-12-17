import { win32 } from "node:path";
import { localWindowsPath } from "./windows-profile";

/** Windows tools can resolve account data through several independent roots. */
export function windowsProviderEnvironment(home: string, scratch: string, system: string | undefined) {
  if (!system || !/^[a-z]:\\Windows$/i.test(system) ||
      !localWindowsPath(home) || !localWindowsPath(scratch)) return undefined;
  return {
    PATH: win32.join(system, "System32"), SystemRoot: system, WINDIR: system,
    TEMP: scratch, TMP: scratch, USERPROFILE: home,
    APPDATA: win32.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: win32.join(home, "AppData", "Local"),
  };
}
