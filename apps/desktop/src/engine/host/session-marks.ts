import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { endProcesses, readProcesses, type Processes } from "../agents/adapters/shared/processes";

/** The variable that everything an agent's session starts inherits. */
export const SESSION_MARK = "ZEROS_AGENT_SESSION";
/** Only for a Mac's shell: the file that it holds open, and what its start files were before. */
const SHELL_FILE = "ZEROS_AGENT_SHELL_FILE", OWN = "ZEROS_AGENT_OWN_";
/** What a shell reads first, whatever it was started for. zsh looks for `.zshenv` in the first, bash reads the second. */
const START_FILES = ["ZDOTDIR", "BASH_ENV"] as const;
/** The first bash of all takes a connection as its input for a remote shell, and reads only `~/.bashrc`. This says that Zeros counted one before it. */
const FIRST = "ZEROS_AGENT_FIRST_SHELL";
const MARK = new RegExp(`(?:^|[\\0 ])${SESSION_MARK}=([0-9a-f]{32}\\.[0-9a-f]{32})(?=[\\0 ]|$)`);
/** Zeros itself, where it runs or manages a host. Not a shell that was only given such a line, nor another program's own `src/cli.ts`. */
export const ZEROS_HOST = /^(?:(?! -\w*c ).)*[\\/ ](?:zeros\.cjs|apps[\\/]desktop[\\/]src[\\/]cli\.ts) (?:host|setup|update|uninstall|engine|serve)(?: |$)/;

/** `shown`: the programs that show their variables. Missing where all do. */
export interface MarkedLook { processes: Processes; marks: ReadonlyMap<number, string>; shown?: ReadonlySet<number> }
export interface MarkSystem {
  /** Programs here can hide their variables, so a session's shell also holds a file open. */
  shells: boolean;
  /** `files`: what sessions' shells may hold open, each named like the second half of its mark. */
  look(files: readonly string[], profile: string): Promise<MarkedLook>;
}

const linux: MarkSystem = {
  shells: false,
  async look() {
    const processes = await readProcesses("command"), marks = new Map<number, string>();
    for (const id of processes.keys()) {
      // Another account's, or one that ended meanwhile.
      try { const mark = MARK.exec(readFileSync(`/proc/${id}/environ`, "latin1"))?.[1]; if (mark) marks.set(id, mark); } catch { /* Not ours to read. */ }
    }
    return { processes, marks };
  },
};

/** Who holds one of these files open, and which. */
async function holders(files: readonly string[]): Promise<Map<number, string>> {
  const held = new Map<number, string>();
  if (!files.length) return held;
  const output = await promisify(execFile)("/usr/sbin/lsof", ["-w", "-F", "pn", "--", ...files], { env: { LC_ALL: "C" }, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 })
    // Its answer when one of the files is held by nobody.
    .catch((error: { code?: unknown; stdout?: string }) => { if (error.code === 1) return { stdout: error.stdout ?? "" }; throw error; });
  let id = 0;
  for (const line of output.stdout.split("\n"))
    if (line.startsWith("p")) id = Number(line.slice(1));
    else if (line.startsWith("n") && id) held.set(id, basename(line.slice(1)));
  return held;
}

const mac: MarkSystem = {
  shells: true,
  async look(files, profile) {
    const held = await holders(files), [processes, plain] = await Promise.all([readProcesses("variables"), readProcesses("command")]);
    const marks = new Map<number, string>(), shown = new Set<number>();
    for (const [id, { command }] of processes) {
      const mark = held.has(id) ? `${profile}.${held.get(id)}` : MARK.exec(command!)?.[1];
      if (mark) marks.set(id, mark);
      // Its variables stand behind its command line, which can set some itself: `cd app && PORT=3001 npm run dev`.
      if (plain.has(id) && plain.get(id)!.command !== command) shown.add(id);
    }
    return { processes, marks, shown };
  },
};

/**
 * Ends what agents left running under a host that was ended hard. Only with the profile's lock: a running host's agents
 * carry the same marks. This process may itself be an agent's: nothing it starts is that session's.
 */
export async function endEarlierCommands(profileId: string, runtimeDir: string): Promise<void> {
  delete process.env[SESSION_MARK];
  await SessionMarks.of(profileId, runtimeDir)?.end().catch(() => console.error("Not everything that agents left running before could be ended."));
}

const folderOf = (runtimeDir: string) => join(runtimeDir, "agent-shells");
/** What the shells of a session's commands read at their start, also inside an agent's sandbox. None may write it: a shell outside of it reads the same. */
export const sessionShellFiles = (runtimeDir: string, platform: NodeJS.Platform = process.platform): string[] => platform === "darwin" ? [folderOf(runtimeDir)] : [];

/** The account's own systemd. It takes over what lost its parent, as process 1 does. */
const MANAGER = /^(?:\S*[\\/])?systemd --user(?: |$)/;
/** Whoever takes over a program here once its parent has ended: process 1, or in a container often another. */
async function reaper(): Promise<number> {
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", "(sleep 5 >/dev/null 2>&1 & echo $!)"], { env: { PATH: "/usr/bin:/bin" }, timeout: 5_000 }), id = Number(stdout);
  if (!(id > 1)) return 1;
  try { return (await readProcesses()).get(id)?.parent ?? 1; } finally { try { process.kill(id); } catch { /* It ended. */ } }
}

/**
 * What a host that an agent itself started must not end: hosts, all that leads to one, and what those hosts run. And what
 * a living program of somebody else runs, such as the person's own process manager, though an agent gave it that program:
 * it would only start it again. One that shows no variables says nothing about whose it is.
 */
function sparedBy({ processes, marks, shown }: MarkedLook, takesOver: number): Set<number> {
  const hosts = new Set([process.pid]), spared = new Set<number>();
  for (const id of marks.keys()) if (ZEROS_HOST.test(processes.get(id)!.command!)) hosts.add(id);
  for (const host of hosts) for (let at: number | undefined = host; at && !spared.has(at); at = processes.get(at)?.parent) spared.add(at);
  const leads = new Set(spared);
  for (const id of processes.keys()) {
    const seen = new Set<number>();
    for (let at: number | undefined = id; at && !seen.has(at) && (leads.has(at) || !marks.has(at)); at = processes.get(at)?.parent) {
      if (hosts.has(at)) { spared.add(id); break; }
      seen.add(at);
    }
  }
  for (const id of marks.keys()) {
    let top = id;
    for (let at = processes.get(id)?.parent, seen = new Set([id]); at && at !== 1 && at !== takesOver && !seen.has(at) && processes.has(at) && !MANAGER.test(processes.get(at)!.command ?? ""); at = processes.get(at)?.parent) {
      // It runs below a host, and there only its mark counts.
      if (leads.has(at)) { top = id; break; }
      seen.add(at);
      if (marks.has(at) || !shown || shown.has(at)) top = at;
    }
    if (!marks.has(top)) spared.add(id);
  }
  return spared;
}

/**
 * What an agent's commands leave running on a computer that others connect to. A shell command that goes on in the
 * background leaves its agent's process group, so the agent's end doesn't reach it. Each session has a mark that
 * everything it starts inherits, and by it the host finds what is left once the session's right to run has ended.
 *
 * The mark is random and says nothing about whose it is. A program can read it, and take another's: that opens
 * nothing, it only ends with that session then, or still with its own on a Mac. On Windows nothing can be found by it.
 */
export class SessionMarks {
  /** The same after a restart, so that a host finds what an earlier one couldn't end. */
  private readonly profile: string;
  private readonly folder: string;
  private reaper?: Promise<number>;

  static of(profileId: string, runtimeDir: string): SessionMarks | undefined {
    return process.platform === "win32" ? undefined : new SessionMarks(profileId, runtimeDir);
  }

  constructor(profileId: string, runtimeDir: string, private readonly system: MarkSystem = process.platform === "darwin" ? mac : linux) {
    this.profile = createHash("sha256").update(`zeros agent sessions\0${profileId}`).digest("hex").slice(0, 32);
    this.folder = folderOf(runtimeDir);
  }

  create(): string { return `${this.profile}.${randomBytes(16).toString("hex")}`; }

  /** The variables of this session's program. `shells`: it starts a shell for each command, which can read `sessionShellFiles`.
   * `session`: the others that it gets. Start files named there stand in for the account's own. */
  variables(mark: string, shells = true, session: Readonly<Record<string, string>> = {}): Record<string, string> {
    const variables = { [SESSION_MARK]: mark };
    if (!shells || !this.system.shells) return variables;
    try {
      const files = this.startFiles(session), file = this.file(mark);
      try { writeFileSync(file, "", { flag: "wx", mode: 0o400 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      return { ...variables, ...files, [SHELL_FILE]: file };
    }
    catch { console.error("Commands that agents leave running on this Mac may not all be found: their shell could not be prepared."); return variables; }
  }

  /** Whether anything of one of these sessions still runs. */
  async runs(...sessions: string[]): Promise<boolean> {
    const { marks } = await this.look(sessions.length === 1 ? sessions[0] : undefined);
    return [...marks.values()].some(mark => sessions.includes(mark));
  }

  /** Ends what this session's commands left running; without one, what any session of this profile did. */
  async end(only?: string): Promise<void> {
    const groups = new Map<number, string | undefined>(), takesOver = await (this.reaper ??= reaper().catch(() => 1));
    await endProcesses(async () => {
      const looked = await this.look(only), { processes, marks } = looked, spared = sparedBy(looked, takesOver);
      const mine = (id: number) => { const mark = marks.get(id); return !!mark && !spared.has(id) && (only ? mark === only : mark.startsWith(`${this.profile}.`)); };
      const found = new Set([...marks.keys()].filter(mine)), kept = new Set([...processes].filter(([id]) => spared.has(id)).map(([, row]) => row.group));
      // One that shows its mark tells whose its whole group is, also after it has ended.
      for (const id of found) { const { group } = processes.get(id)!; if (!kept.has(group) && !groups.has(group)) groups.set(group, processes.get(group)?.start); }
      for (const [id, { group }] of processes)
        if (groups.has(group) && !kept.has(group) && !marks.has(id) && [undefined, groups.get(group)].includes(processes.get(group)?.start)) found.add(id);
      return { processes, found, spared };
    });
    this.forget(only);
  }

  /** Once nothing of a session runs any more. */
  forget(only?: string): void { if (this.system.shells) rmSync(only ? this.file(only) : this.folder, { recursive: true, force: true }); }

  private file(mark: string): string { return join(this.folder, mark.slice(mark.indexOf(".") + 1)); }

  private look(only?: string): Promise<MarkedLook> {
    let files: string[] = [];
    if (this.system.shells) try { files = readdirSync(this.folder).filter(name => /^[0-9a-f]{32}$/.test(name)).map(name => join(this.folder, name)); } catch { /* No shell has started yet. */ }
    return this.system.look(only ? files.filter(file => file === this.file(only)) : files, this.profile);
  }

  /**
   * Has the first shell of each command open the session's file, which everything the shell starts then holds too, and go
   * on as it would have. Only to read: in Claude's sandbox that shell is the first, and nothing there writes this folder.
   */
  private startFiles(session: Readonly<Record<string, string>>): Record<string, string> {
    const text = `[ -z "$${SHELL_FILE}" ] || { { : <"$${SHELL_FILE}"; } 2>/dev/null && exec 9<"$${SHELL_FILE}"; }
${START_FILES.map(name => `if [ -n "$${OWN}${name}" ]; then export ${name}="$${OWN}${name}"; else unset ${name}; fi`).join("\n")}
unset ${[SHELL_FILE, ...START_FILES.map(name => OWN + name)].join(" ")}
`;
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const write = (name: string, next: string, before = "") => {
      const file = join(this.folder, name), content = `${text}${before}[ ! -r "${next}" ] || . "${next}"\n`;
      try { if (readFileSync(file, "utf8") === content) return file; } catch { /* Not there yet. */ }
      // Never half of it, also for a shell that is just starting.
      writeFileSync(`${file}.next`, content, { mode: 0o600 });
      renameSync(`${file}.next`, file);
      return file;
    };
    const first = (then = "") => `if [ -n "$${FIRST}" ]; then unset ${FIRST}; SHLVL=1${then}; fi\n`;
    // The computer's own file came before this one, and may set the folder only where there is none yet.
    write(".zshenv", "${ZDOTDIR:-$HOME}/.zshenv", `${first()}[ -n "$ZDOTDIR" ] || [ ! -r /etc/zshenv ] || case "$(</etc/zshenv)" in *ZDOTDIR*) . /etc/zshenv;; esac\n`);
    const bash = write("bash", "$BASH_ENV", first("; [ ! -S /dev/stdin ] || [ ! -r ~/.bashrc ] || . ~/.bashrc"));
    return { ZDOTDIR: this.folder, BASH_ENV: bash, ...(!(session.SHLVL ?? process.env.SHLVL) && { SHLVL: "1", [FIRST]: "1" }),
      ...Object.fromEntries(START_FILES.flatMap(name => { const own = session[name] ?? process.env[name]; return own ? [[OWN + name, own]] : []; })) };
  }
}
