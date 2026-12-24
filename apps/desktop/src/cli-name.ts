// How a person calls an installed `zeros`: by its name where zeros setup could put a start file into their PATH, and by its
// full path otherwise. Sentences just say `zeros`, and the program's output names the form that works here.
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { builtPlace } from "./cli-place";

const COMMANDS = /(?<![\w/.~'-])zeros(?= (?:setup|login|logout|whoami|connect|disconnect|devices|machine|agents|host|mirror|link|engine|update|uninstall)\b)/g;
type Where = { home?: string; path?: string };

/** The launcher of the installation this program runs from, whichever of its files was started. Null for a Dev package, a source checkout, and
 * the installer, which runs from a folder that is gone afterwards. */
export function installedLauncher(started = process.argv[1] ?? ""): string | null {
  const dir = dirname(started), root = /^build-[1-9]\d*$/.test(basename(dir)) ? dirname(dir) : dir, launcher = join(root, "zeros");
  return builtPlace && ["zeros.cjs", "host.cjs"].includes(basename(started)) && process.platform !== "win32" && lstatSync(launcher, { throwIfNoEntry: false })?.isFile() ? launcher : null;
}

const quoted = (file: string) => `'${file.replaceAll("'", "'\\''")}'`;
/** Not a link: the launcher finds its files beside its own name. */
const startText = (launcher: string) => `#!/bin/sh\n# Made by zeros setup for ${builtPlace?.title}.\nexec ${quoted(launcher)} "$@"\n`;
const startFile = (home: string) => join(home, ".local", "bin", "zeros");
function ours(file: string, launcher: string): boolean {
  try { return lstatSync(file).isFile() && readFileSync(file, "utf8") === startText(launcher); } catch { return false; }
}
const folders = (path: string) => path.split(delimiter).filter(Boolean);
const firstNamed = (path: string) => folders(path).map(folder => join(folder, "zeros")).find(file => lstatSync(file, { throwIfNoEntry: false }));

export function commandHere(launcher: string, { home = homedir(), path = process.env.PATH ?? "" }: Where = {}): string {
  const file = startFile(home);
  if (ours(file, launcher) && firstNamed(path) === file) return "zeros";
  let own = home;
  try { own = realpathSync.native(home); } catch { /* as it is named */ }
  const short = launcher.startsWith(own + "/") ? "~" + launcher.slice(own.length) : launcher;
  return /^~?[\w./-]+$/.test(short) ? short : quoted(launcher);
}

/** Makes `zeros` work by its name, only in a folder that is there and in the PATH already, and only where nothing else has that name. */
export function addStartFile(launcher: string, { home = homedir(), path = process.env.PATH ?? "" }: Where = {}): boolean {
  const file = startFile(home);
  if (!folders(path).includes(dirname(file)) || firstNamed(path)) return false;
  try { writeFileSync(file, startText(launcher), { flag: "wx", mode: 0o755 }); return true; } catch { return false; }
}
/** Only while it is still exactly the one that setup made. */
export function removeStartFile(launcher: string, home = homedir()): void {
  const file = startFile(home);
  if (ours(file, launcher)) unlinkSync(file);
}

/** The line to paste into the app stays as it is: a computer may be called `zeros host`. */
export const named = (text: string, command: string): string => /^\{"name":.*"invitation":/.test(text) ? text : text.replace(COMMANDS, () => command);
/** From here on, every sentence of this program names the command that works on this computer. */
export function nameCommands(launcher = installedLauncher(), where: Where = {}): void {
  if (!launcher) return;
  for (const to of ["log", "error"] as const) {
    const say = console[to].bind(console);
    console[to] = (...words: unknown[]) => say(...words.map(word => typeof word === "string" ? named(word, commandHere(launcher, where)) : word));
  }
}
