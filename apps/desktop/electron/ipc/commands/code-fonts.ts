import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codeFontFamilySchema } from "@zeros/protocol/personal-preferences";
import { withoutLocalDevelopment } from "../../../src/engine/env/local-development";

const run = promisify(execFile);
const limit = 256;

// Check coverage before measuring. NSString otherwise silently measures
// fallback glyphs for symbol fonts. Patched families can lose isFixedPitch.
const discover = `
ObjC.import("AppKit");
function run() {
  const manager = $.NSFontManager.sharedFontManager;
  const names = ObjC.deepUnwrap(manager.availableFontFamilies);
  const attrs = $.NSMutableDictionary.alloc.init;
  const sample = "iWm0=>";
  return JSON.stringify(names.filter(function (name) {
    if (!name || name[0] === "." || name.length > 128) return false;
    const font = manager.fontWithFamilyTraitsWeightSize(name, 0, 5, 32);
    if (font.isNil()) return false;
    const chars = font.coveredCharacterSet;
    for (let i = 0; i < sample.length; i++) {
      if (!chars.characterIsMember(sample.charCodeAt(i))) return false;
    }
    if (font.isFixedPitch) return true;
    attrs.setObjectForKey(font, $.NSFontAttributeName);
    const width = function (ch) { return $(ch).sizeWithAttributes(attrs).width; };
    const advance = width("i");
    return advance > 0 && width("W") === advance && width("m") === advance && width("0") === advance;
  }));
}`;

export function selectCodeFonts(names: unknown[], selected?: unknown): string[] {
  const unique = new Map<string, string>();
  for (const name of names) {
    const parsed = codeFontFamilySchema.safeParse(name);
    if (!parsed.success) continue;
    unique.set(parsed.data.toLowerCase(), parsed.data);
  }
  const sorted = [...unique.values()].sort((a, b) => a.localeCompare(b));
  return sorted.filter((name, index) => index < limit || name === selected);
}

let reading: Promise<string> | undefined;

export async function listCodeFonts(selected?: unknown): Promise<string[]> {
  if (process.platform !== "darwin") throw new Error("Font discovery unavailable");
  reading ??= run("/usr/bin/osascript", ["-l", "JavaScript", "-e", discover], {
    timeout: 5000, killSignal: "SIGKILL", maxBuffer: 512 * 1024, env: withoutLocalDevelopment(process.env),
  }).then(result => result.stdout).finally(() => { reading = undefined; });
  const names: unknown = JSON.parse(await reading);
  if (!Array.isArray(names) || !names.length) throw new Error("Font discovery unavailable");
  return selectCodeFonts(names, selected);
}
