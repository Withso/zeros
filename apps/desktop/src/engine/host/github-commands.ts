import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, parse } from "node:path";
import { z } from "zod";
import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import { createReachableDirectory } from "../env/private-directory";
import { pathFrontCommand, withZshFolder, writeZshFolder } from "../env/shell-path-front";
import { GitError } from "../git/errors";
import { runGitRead } from "../git/git-exec";
import { HostGithubCli } from "./github-cli";
import type { HostGithubStanding } from "./github-standing";

const QuestionSchema = z.union([
  z.strictObject({ list: z.literal(true) }),
  z.strictObject({ program: z.literal(true) }),
  z.strictObject({ project: RemoteGithubProjectSchema, rejected: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
]);
const SETTINGS = "github.gitconfig", SOCKET = "s", PROGRAM = "program.cjs", OWN = "own", BASH = "bash-env", PERSON_BASH_ENV = "ZEROS_GIT_AUTH_USER_BASH_ENV";
const shell = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const fish = (word: string) => "'" + word.replace(/[\\']/g, "\\$&") + "'";
const quoted = (value: string) => '"' + value.replace(/["\\]/g, "\\$&") + '"';
/** Every character that can follow a repository's name in GitHub's names. */
const NAME = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"];

const HTTPS = "https://github.com/", SSH = ["git@github.com:", "ssh://git@github.com/"];
/** One `insteadOf` or `pushInsteadOf` of the person's own: addresses that begin with `from` begin with `to` instead. */
interface AddressRule { push: boolean; from: string; to: string }

/** Git's settings for all these repositories: Zeros gives the login at exactly their addresses, and each checkout reads its own `rules` too. */
function gitSettings(projects: readonly string[], checkouts: readonly { gitDir: string; rules: string }[], helper: (project: string) => string): string {
  const lines: string[] = [];
  for (const project of projects) for (const end of ["", ".git"])
    lines.push(`[credential "${HTTPS}${project}${end}"]`, "\thelper =", `\thelper = ${quoted(helper(project))}`, "\tuseHttpPath = true");
  // With the slash also in its worktrees.
  for (const { gitDir, rules } of checkouts) for (const end of ["", "/"])
    lines.push(`[includeIf ${quoted(`gitdir:${gitDir.replace(/[*?[\\]/g, "\\$&")}${end}`)}]`, `\tpath = ${quoted(rules)}`);
  // Last of all, so only when nothing else here had a login.
  lines.push(`[credential "https://github.com"]`, `\thelper = ${quoted(helper("-"))}`);
  return lines.join("\n") + "\n";
}

/**
 * Git's settings in the checkouts of one repository: its SSH addresses become the one where Zeros gives the login, and none of the
 * person's own rules takes that one elsewhere. Git compares the beginning of an address only, so every longer name keeps what it had.
 * Git compares all rules with each other, so with those of many repositories in one place each command would take seconds.
 */
function addressRules(project: string, own: readonly AddressRule[]): string {
  const lines: string[] = [];
  for (const push of [false, true]) for (const start of [...SSH, HTTPS]) {
    const address = start + project, rule = own.filter(each => each.push === push && address.startsWith(each.from)).sort((a, b) => b.from.length - a.from.length)[0];
    if (!rule && (push || start === HTTPS)) continue;
    const had = rule ? rule.to + address.slice(rule.from.length) : address;
    const turn = (to: string, end: string) => lines.push(`[url ${quoted(to + end)}]`, `\t${push ? "pushInsteadOf" : "insteadOf"} = ${quoted(address + end)}`);
    for (const end of ["", ".git"]) {
      turn(HTTPS + project, end);
      for (const next of NAME) if (end || next !== ".") turn(had, end + next);
    }
    for (const next of NAME) turn(had, "." + next);
  }
  return lines.join("\n") + "\n";
}

/** The person's own rules, as this host's own Git reads them. Asked at the root of the disk: some people keep their home folder in Git,
 * and this Git reads no settings that a repository around it holds. */
async function ownRules(): Promise<AddressRule[]> {
  const { stdout } = await runGitRead(parse(homedir()).root, ["config", "-z", "--get-regexp", "^url\\..*\\.(push)?insteadof$"]).catch(error => {
    // Git ends with 1 when there are none. Where there's no Git, whoever needs it says so.
    if (!(error instanceof GitError && [1, "ENOENT"].includes(error.context?.exitCode as never))) console.error(`This account's Git address rules not read: ${error?.code ?? "unknown"}`);
    return { stdout: "" };
  });
  return stdout.split("\0").flatMap(row => {
    const [, to, push, from] = /^url\.(.*)\.(push)?insteadof\n(.+)$/s.exec(row) ?? [];
    return to !== undefined && from ? [{ push: !!push, from, to }] : [];
  });
}

declare const __ZEROS_GITHUB_PROGRAM__: string;
/** The program's text, inside a package's own script: an older installation takes no package with a file that it doesn't know. */
const programText = () => typeof __ZEROS_GITHUB_PROGRAM__ === "string" ? __ZEROS_GITHUB_PROGRAM__ : readFileSync(join(__dirname, "github-program.cjs"), "utf8");

type Standing = Pick<HostGithubStanding, "access" | "projects" | "checkouts" | "away" | "onChange">;

/**
 * GitHub for the `git` and `gh` that agents and terminals run on a person's own computer. They find Git's settings and Zeros'
 * `gh` in one folder and ask over the socket in it, so a chat or terminal that is already open sees each change. GitHub's own
 * `gh`, which Zeros' starts, lies there too. An agent's sandbox lets its commands read that folder, not write it. No access ever
 * lies there.
 */
export class HostGithubCommands {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly folder: string, private readonly standing: Standing, private readonly node: string, private readonly cli?: Pick<HostGithubCli, "start" | "bring" | "stop">) {
    this.server = createServer(socket => this.answer(socket)).on("error", () => undefined);
  }

  /** `cli`: what brings GitHub's own `gh` into the folder it is given. */
  static async start(standing: Standing, node = process.execPath, cli?: (folder: string) => Pick<HostGithubCli, "start" | "bring" | "stop">): Promise<HostGithubCommands> {
    const folder = createReachableDirectory("git-", SOCKET), commands = new HostGithubCommands(folder, standing, node, cli?.(join(folder, OWN)));
    try {
      await commands.open();
    } catch (error) {
      await commands.stop();
      throw error;
    }
    return commands;
  }

  /** The folder that has to come first on the PATH. */
  get bin(): string { return join(this.folder, "bin"); }
  private get socket(): string {
    return process.platform === "win32" ? "\\\\.\\pipe\\zeros-github-" + createHash("sha256").update(this.folder).digest("hex").slice(0, 32) : join(this.folder, SOCKET);
  }

  private async open(): Promise<void> {
    mkdirSync(this.bin, { mode: 0o700 });
    writeFileSync(join(this.folder, PROGRAM), programText());
    const gh = join(this.bin, "gh");
    writeFileSync(gh, `#!/bin/sh\nexec ${this.command("gh")} "$@"\n`);
    chmodSync(gh, 0o700);
    await writeZshFolder(this.bin, true);
    writeFileSync(join(this.bin, BASH), `if [ -n "\${${PERSON_BASH_ENV}-}" ]; then export BASH_ENV="$${PERSON_BASH_ENV}"; [ -f "$BASH_ENV" ] && . "$BASH_ENV"; else unset BASH_ENV; fi
${pathFrontCommand(this.bin.replace(/["$`\\]/g, "\\$&"), true)}
`);
    this.own = await ownRules();
    this.write();
    this.standing.onChange = () => { try { this.write(); } catch (error) { console.error(`GitHub settings not written: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`); } };
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject).listen(this.socket, () => { this.server.off("error", reject); resolve(); });
    });
    if (process.platform !== "win32") chmodSync(this.socket, 0o600);
    this.cli?.start();
  }

  private command(...args: string[]): string { return [this.node, join(this.folder, PROGRAM), this.socket, ...args].map(shell).join(" "); }

  private own: AddressRule[] = [];
  private written = "";
  private readonly rules = new Set<string>();
  /** Git reads the files at any moment, so the first is replaced as a whole, once those that it names are there. */
  private write(): void {
    const file = join(this.folder, SETTINGS), helper = (project: string) => "!" + this.command("git", project), projects = this.standing.projects();
    // A line break can't be written in it, and one mistake there ends every `git`.
    const checkouts = this.standing.checkouts().filter(each => !/[\r\n]/.test(each.gitDir)).flatMap(({ project, gitDir }) => {
      const works = projects.find(each => each.toLowerCase() === project.toLowerCase());
      return works ? [{ project: works, gitDir, rules: join(this.folder, `rules-${createHash("sha256").update(works).digest("hex").slice(0, 32)}`) }] : [];
    });
    const text = gitSettings(projects, checkouts, helper);
    if (text === this.written) return;
    for (const { project, rules } of checkouts) if (!this.rules.has(rules)) {
      writeFileSync(rules, addressRules(project, this.own));
      this.rules.add(rules);
    }
    writeFileSync(file + ".new", text);
    renameSync(file + ".new", file);
    this.written = text;
  }

  /** `env` with Git's settings and with start files that put `bin` first again in each shell. `around`: the variables that a
   * program gets besides these. */
  environment(env: Record<string, string>, around: NodeJS.ProcessEnv = {}): Record<string, string> {
    const has = (name: string) => env[name] ?? around[name], count = Number(has("GIT_CONFIG_COUNT")) || 0, out: Record<string, string> = { ...env };
    // All of them, as one that is missing makes every `git` fail.
    for (let index = 0; index < count; index++) for (const name of [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`]) out[name] = has(name) ?? "";
    Object.assign(out, { GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "include.path", [`GIT_CONFIG_VALUE_${count}`]: join(this.folder, SETTINGS).replaceAll("\\", "/") });
    if (process.platform === "win32") return out;
    const zsh = has("ZDOTDIR");
    return { ...withZshFolder({ ...out, ...(zsh && { ZDOTDIR: zsh }) }, this.bin), [PERSON_BASH_ENV]: has("BASH_ENV") ?? "", BASH_ENV: join(this.bin, BASH) };
  }

  /** The same for a script of the repository, whose shell gets `env` and nothing else. */
  script(env: Record<string, string>): Record<string, string> {
    return { ...this.environment(env), PATH: [this.bin, env.PATH].filter(Boolean).join(delimiter) };
  }

  /** The same for a terminal with this shell. `args`: more for the shell. */
  terminal(shell: string, env: Record<string, string>): { env: Record<string, string>; args: string[] } {
    const out = this.script(env), name = basename(shell);
    // An interactive bash reads no BASH_ENV. This runs once in each, before its first prompt and so after the person's files.
    if (/^bash[-.\d]*$/.test(name)) out.PROMPT_COMMAND = [env.PROMPT_COMMAND, `[ -n "\${__zeros_git_front-}" ] || { __zeros_git_front=1; ${pathFrontCommand(this.bin.replace(/["$`\\]/g, "\\$&"), true)}; }`].filter(Boolean).join("\n");
    return { env: out, args: /^fish[-.\d]*$/.test(name) ? ["--init-command", `set -gx PATH ${fish(this.bin)} (string match -v -- ${fish(this.bin)} $PATH)`] : [] };
  }

  private answer(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket)).on("error", () => socket.destroy());
    socket.setTimeout(10_000, () => socket.destroy()).setEncoding("utf8");
    let text = "";
    const listen = (part: string) => {
      text += part;
      if (text.length > 1024) return void socket.destroy();
      if (!text.includes("\n")) return;
      socket.off("data", listen).setTimeout(0);
      let question;
      try { question = QuestionSchema.parse(JSON.parse(text)); } catch { return void socket.destroy(); }
      const answer: Promise<object> = "list" in question ? Promise.resolve({ projects: this.standing.projects(), away: this.standing.away() })
        : "program" in question ? Promise.resolve(this.cli?.bring() ?? null).then(failed => ({ failed })) : this.standing.access(question.project, question.rejected);
      answer.then(value => socket.end(JSON.stringify(value)), () => socket.destroy());
    };
    socket.on("data", listen);
  }

  async stop(): Promise<void> {
    this.standing.onChange = () => undefined;
    for (const socket of this.sockets) socket.destroy();
    await this.cli?.stop();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    rmSync(this.folder, { recursive: true, force: true });
    // Another host of this account may still have its own in there.
    try { rmdirSync(dirname(this.folder)); } catch { /* Not empty. */ }
  }
}

/** A person's permissions and these commands together, on their own computer. */
export class HostGithub {
  private commands: Promise<HostGithubCommands | null> | null = null;
  private stopped = false;

  constructor(readonly standing: HostGithubStanding, private readonly deps: {
    /** Whether Zeros' list says that this is one person's own computer. */
    personal(): boolean;
    /** Agents and terminals that start from here on have them. */
    use(commands: HostGithubCommands | null): void;
  }) {}

  /** At the start, and when Zeros' list, a device or the repositories here changed. If they can't run, everything keeps this computer's own login. */
  async changed(): Promise<void> {
    if (this.stopped) return;
    try {
      this.standing.changed();
      if (this.deps.personal()) await (this.commands ??= this.start().catch(error => { this.commands = null; throw error; }));
    } catch (error) { console.error(`Zeros' git and gh failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`); }
  }

  private async start(): Promise<HostGithubCommands | null> {
    const commands = await HostGithubCommands.start(this.standing, undefined, folder => new HostGithubCli(folder, () => this.standing.projects().length > 0, { home: homedir() }));
    if (this.stopped) { await commands.stop(); return null; }
    this.deps.use(commands);
    return commands;
  }

  /** After the last agent and terminal has ended. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.standing.stop();
    this.deps.use(null);
    await (await this.commands?.catch(() => null))?.stop();
  }
}
