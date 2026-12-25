// How a person calls an installed `zeros`: by its name where zeros setup could put a start file into their PATH, and by its
// full path otherwise. Sentences just say `zeros`, and the program's output names the form that works here.
import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { builtPlace } from "./cli-place";

const windows = process.platform === "win32";
const COMMANDS = /(?<![\w/\\.~'-])zeros(?= (?:setup|login|logout|whoami|connect|disconnect|devices|machine|agents|host|mirror|link|engine|update|uninstall)\b)/g;
type Where = { home?: string; path?: string };

/** The launcher of the installation this program runs from, whichever of its files was started. Null for a Dev package, a source checkout, and
 * the installer, which runs from a folder that is gone afterwards. */
export function installedLauncher(started = process.argv[1] ?? ""): string | null {
  const dir = dirname(started), root = /^build-[1-9]\d*$/.test(basename(dir)) ? dirname(dir) : dir, launcher = join(root, windows ? "zeros.cmd" : "zeros");
  return builtPlace && ["zeros.cjs", "host.cjs"].includes(basename(started)) && lstatSync(launcher, { throwIfNoEntry: false })?.isFile() ? launcher : null;
}

const quoted = (file: string) => `'${file.replaceAll("'", windows ? "''" : "'\\''")}'`;
/** Where it lies below this home, which Windows writes in any case. Null elsewhere. */
function below(home: string, file: string): string | null {
  let own = home;
  try { own = realpathSync.native(home); } catch { /* as it is named */ }
  const start = file.slice(0, own.length);
  return file[own.length] === sep && (windows ? start.toLowerCase() === own.toLowerCase() : start === own) ? file.slice(own.length) : null;
}
/**
 * Not a link: the launcher finds its files beside its own name. Windows reads a command file in the letters of an old code page,
 * so the home folder is only named by its variable there. Null where that doesn't lead to it.
 */
function startText(launcher: string, home: string): string | null {
  if (!windows) return `#!/bin/sh\n# Made by zeros setup for ${builtPlace?.title}.\nexec ${quoted(launcher)} "$@"\n`;
  const rest = below(home, launcher);
  return rest && /^[\w\\.-]+$/.test(rest) ? `@rem Made by zeros setup for ${builtPlace?.title}.\r\n@"%USERPROFILE%${rest}" %*\r\n` : null;
}
/** On Windows the folder that each account has in its PATH from the start. */
const startFile = (home: string) => windows ? join(home, "AppData", "Local", "Microsoft", "WindowsApps", "zeros.cmd") : join(home, ".local", "bin", "zeros");
function ours(file: string, launcher: string, home: string): boolean {
  try {
    // A link is somebody's own. Windows has neither of the two.
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try { return readFileSync(fd, "utf8") === startText(launcher, home); } finally { closeSync(fd); }
  } catch { return false; }
}
const folders = (path: string) => path.split(delimiter).filter(Boolean);
const same = (a: string, b: string) => windows ? join(a, ".").toLowerCase() === join(b, ".").toLowerCase() : a === b;
/** What its shell would start. PowerShell takes a script before any other file of that name. */
const firstNamed = (path: string) => folders(path).flatMap(folder => (windows ? ["zeros.ps1", "zeros.com", "zeros.exe", "zeros.bat", "zeros.cmd"] : ["zeros"]).map(name => join(folder, name)))
  .find(file => lstatSync(file, { throwIfNoEntry: false }));

export function commandHere(launcher: string, { home = homedir(), path = process.env.PATH ?? "" }: Where = {}): string {
  const file = startFile(home), first = firstNamed(path);
  if (ours(file, launcher, home) && first && same(first, file)) return "zeros";
  // As both windows of a PC take it. With a space in it, as PowerShell does.
  if (windows) { const plain = launcher.replace(/\.cmd$/, ""); return /^[\w:\\.-]+$/.test(plain) ? plain : `& ${quoted(plain)}`; }
  const rest = below(home, launcher), short = rest ? "~" + rest : launcher;
  return /^~?[\w./-]+$/.test(short) ? short : quoted(launcher);
}

/** Makes `zeros` work by its name, only in a folder that is there and in the PATH already, and only where nothing else has that name. */
export function addStartFile(launcher: string, { home = homedir(), path = process.env.PATH ?? "" }: Where = {}): boolean {
  const file = startFile(home), text = startText(launcher, home);
  if (text === null || !folders(path).some(folder => same(folder, dirname(file))) || firstNamed(path)) return false;
  try { writeFileSync(file, text, { flag: "wx", mode: 0o755 }); return true; } catch { return false; }
}
/** Only while it is still exactly the one that setup made. */
export function removeStartFile(launcher: string, home = homedir()): void {
  const file = startFile(home);
  if (ours(file, launcher, home)) unlinkSync(file);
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
