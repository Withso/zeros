// `zeros login` names a Dev preview once. Later commands use the one last signed in to, and `--preview` always wins.
import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readRegularFile } from "../../../scripts/exclusive-file-lock.mjs";

const PREVIEW = /^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/, FILE = "last-preview";

/** `root`: the CLI vault's folder, checked by the caller. */
export function rememberPreview(root: string, preview: string): void {
  const draft = join(root, `.${FILE}-${randomUUID()}`);
  try {
    writeFileSync(draft, preview + "\n", { flag: "wx", mode: 0o600 });
    renameSync(draft, join(root, FILE));
  } finally { rmSync(draft, { force: true }); }
}
function lastPreview(home: string): string | null {
  const root = join(home, ".zeros-cli-dev");
  try {
    if (!lstatSync(root).isDirectory()) return null;
    const saved = readRegularFile(join(root, FILE))?.trim() ?? "";
    return PREVIEW.test(saved) ? saved : null;
  } catch { return null; }
}

/** Commands of this computer's machine key (cli-device.ts): with a code, or alone. */
export const machineCommand = ([command, first]: readonly string[]): boolean => command === "machine" ||
  (command === "connect" && (first === undefined || /^zc-/i.test(first) || ["--preview", "--name", "--help"].includes(first)));

/** Where `--preview` goes in a command that needs one and names none; null for any other. */
function place(args: readonly string[]): number | null {
  const [command, first, second] = args;
  if (args.includes("--preview") || args.includes("--help")) return null;
  if (command === "login" || command === "whoami" || command === "logout") return command === "login" && first === "unlock-key" ? 3 : 1;
  if (command === "connect" && (first === undefined || first === "--name")) return 1;
  if ((command === "connect" || command === "disconnect") && first === "--cloud") return 3;
  if (machineCommand(args) || command === "link") return args.length;
  if (command === "mirror") return first === "service" && second === "enable" ? args.length : null;
  if (command !== "host" || args.includes("--this-computer-only")) return null;
  return first === "enroll" || first === "release" || first === "people" || first === "remove-room" || (first === "projects" && second === "create") ? args.length : null;
}

type Deps = { home?: string; say?: (line: string) => void; fetch?: typeof fetch };
/** Runs a command, with the preview last signed in to when it needs one and names none. */
export async function withLastPreview(args: readonly string[], run: (args: string[]) => Promise<number>,
  { home = homedir(), say = line => console.error(line), fetch: ask = fetch }: Deps = {}): Promise<number> {
  const at = place(args), preview = at === null ? null : lastPreview(home);
  if (at === null || preview === null || at > args.length) return run([...args]);
  // On the error stream: some commands print JSON.
  say(`Using preview ${preview}.`);
  const code = await run([...args.slice(0, at), "--preview", preview, ...args.slice(at)]);
  if (code !== 0 && code !== 2) {
    // Any Zeros refuses this without a sign-in.
    const there = await ask(`https://dev-api.zeros.build/p/${preview}/v1/me`, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5_000) })
      .then(async reply => { await reply.body?.cancel(); return reply.status === 401 || reply.status === 503; }, () => false);
    if (!there) say(`Preview ${preview} doesn't answer. If it is gone, sign in to another one with zeros login --preview zd-<id>/<lease>.`);
  }
  return code;
}
