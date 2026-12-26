// The per-user services this machine's service manager holds for one label
// prefix, read back from the definitions service-definition.ts wrote: the
// LaunchAgent plists, the systemd user units, or Task Scheduler's tasks.
// `zeros update` uses it to stop and restart the services that run from the
// installation it updates. Only definitions in the exact form Zeros writes
// are understood; anything else is skipped, never guessed at.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { withoutStart } from "./service-definition";
import type { ServiceRunner } from "./service-install";

export interface InstalledService {
  label: string;
  /** The program and its arguments, as the definition starts them. */
  argv: string[];
}

export interface ServiceInventoryDeps {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  run?: ServiceRunner;
  readDir?: (dir: string) => string[];
  readFile?: (file: string) => string;
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;

const unxml = (value: string) => value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) =>
  ({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" })[name]!);

/** ProgramArguments of a plist launchdPlist wrote. */
export function plistArguments(text: string): string[] | null {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  if (array === undefined) return null;
  const args = [...array.matchAll(/<string>([^<]*)<\/string>/g)].map(match => unxml(match[1]!));
  return args.length ? args : null;
}

/** ExecStart of a unit systemdUnit wrote: every argument quoted, `%` and `$` doubled. */
export function systemdArguments(text: string): string[] | null {
  const line = /^ExecStart=(.*)$/m.exec(text)?.[1];
  if (line === undefined) return null;
  const args: string[] = [];
  const pattern = /"((?:[^"\\]|\\.)*)"(?: |$)/y;
  for (let at = 0; at < line.length;) {
    pattern.lastIndex = at;
    const match = pattern.exec(line);
    if (!match) return null;
    args.push(match[1]!.replace(/\\(.)/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"));
    at = pattern.lastIndex;
  }
  return args.length ? args : null;
}

/** A command line as the Microsoft C runtime splits it, the inverse of windowsArg. */
export function windowsArguments(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " " || line[i] === "\t") i++;
    if (i >= line.length) break;
    let arg = "", quoted = false;
    for (; i < line.length && (quoted || (line[i] !== " " && line[i] !== "\t")); i++) {
      let slashes = 0;
      while (line[i] === "\\") { slashes++; i++; }
      if (line[i] === "\"") {
        arg += "\\".repeat(slashes >> 1);
        if (slashes % 2) arg += "\"";
        else quoted = !quoted;
      } else {
        arg += "\\".repeat(slashes);
        if (i < line.length) arg += line[i];
        else break;
      }
    }
    out.push(arg);
  }
  return out;
}

function systemRun(file: string, args: readonly string[]) {
  const run = spawnSync(file, [...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return { status: run.error ? null : run.status, stdout: typeof run.stdout === "string" ? run.stdout : "" };
}

/** Every service whose label starts with `prefix`, in the order the manager lists them. */
export function installedServices(prefix: string, deps: ServiceInventoryDeps = {}): InstalledService[] {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const readDir = deps.readDir ?? (dir => { try { return readdirSync(dir); } catch { return []; } });
  const readFile = deps.readFile ?? (file => readFileSync(file, "utf8"));
  const fromFiles = (dir: string, suffix: string, parse: (text: string) => string[] | null) =>
    readDir(dir).filter(name => name.startsWith(prefix) && name.endsWith(suffix)).flatMap(name => {
      const label = name.slice(0, -suffix.length);
      if (!LABEL.test(label)) return [];
      let argv: string[] | null = null;
      try { argv = parse(readFile(path.posix.join(dir, name))); } catch { /* unreadable: skipped */ }
      return argv ? [{ label, argv }] : [];
    });
  if (platform === "darwin") return fromFiles(path.posix.join(home, "Library", "LaunchAgents"), ".plist", plistArguments);
  if (platform === "linux") return fromFiles(path.posix.join(home, ".config", "systemd", "user"), ".service", systemdArguments);
  if (platform !== "win32") return [];
  const env = deps.env ?? process.env;
  const shell = path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // One task per line: name, tab, executable, tab, arguments, as UTF-8 so no path is mangled.
  // Both modules are named, so that PowerShell doesn't search all of them (windows-profile.ts).
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Import-Module Microsoft.PowerShell.Utility, ScheduledTasks; " +
    "Get-ScheduledTask -TaskPath '\\' -ErrorAction SilentlyContinue | Where-Object { $_.TaskName.StartsWith($args[0]) } | " +
    "ForEach-Object { $a = $_.Actions | Select-Object -First 1; $_.TaskName + \"`t\" + $a.Execute + \"`t\" + $a.Arguments }";
  const listed = (deps.run ?? systemRun)(shell, ["-NoProfile", "-NonInteractive", "-Command", `& { ${script} } '${prefix.replaceAll("'", "''")}'`]);
  if (listed.status !== 0) return [];
  return listed.stdout.split(/\r?\n/).flatMap(line => {
    const [label, program, args] = line.split("\t");
    if (!label || !program || args === undefined || !LABEL.test(label)) return [];
    const [file] = windowsArguments(program);
    return file ? [{ label, argv: withoutStart([file, ...windowsArguments(args)]) }] : [];
  });
}

/** What a Zeros service definition runs: `node --no-global-search-paths <launcher> <scope...> service run <selector...>`. */
export interface ServiceCommand {
  launcher: string;
  /** The selector's flags and values, in the order `flags` names them. */
  selector: string[];
}

/**
 * The launcher and selector of a service whose definition runs `scope`'s
 * `service run` with exactly `flags`, each with a value; `null` for any other form.
 */
export function serviceCommand(service: InstalledService, scope: readonly string[], flags: readonly string[]): ServiceCommand | null {
  const [, guard, launcher, ...rest] = service.argv;
  const head = [...scope, "service", "run"];
  if (guard !== "--no-global-search-paths" || !launcher || rest.length !== head.length + 2 * flags.length) return null;
  if (head.some((word, i) => rest[i] !== word)) return null;
  const selector = rest.slice(head.length);
  if (flags.some((flag, i) => selector[2 * i] !== flag || !selector[2 * i + 1])) return null;
  return { launcher, selector };
}
