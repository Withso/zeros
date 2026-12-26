import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { accountShell } from "../account-shell";
import type { InstallFailure } from "../agent-install";
import { HostGithubCommands } from "../github-commands";
import type { GithubHandOut } from "../github-standing";
import { hostSandboxDenied } from "../sandbox-paths";
import { SessionMarks } from "../session-marks";

/** Real Git, a real bash and Zeros' own program; only GitHub's `gh` is a script that says what it got. */
const TOKEN = "ghu_from_zeros";
let root: string, home: string, tools: string, system: string, repo: string, commands: HostGithubCommands;
let answers: Record<string, GithubHandOut>;
let checkouts: { project: string; gitDir: string }[], away: string[];
const standing = { projects: vi.fn<() => string[]>(), checkouts: () => checkouts, away: () => away, access: vi.fn<(project: string, rejected?: string) => Promise<GithubHandOut>>(), onChange: () => {} };
const works = (): GithubHandOut => ({ state: "token", token: TOKEN, expiresAt: Date.now() + 500_000 });

type Ran = { code: number; out: string; err: string };
const start = (file: string, args: string[], { input = "", cwd = repo, env = {} }: { input?: string; cwd?: string; env?: Record<string, string> } = {}) => new Promise<Ran>(resolve => {
  const child = execFile(file, args, { cwd, env: { ...session(), ...env } }, (error, out, err) => resolve({ code: error ? Number(error.code) : 0, out, err }));
  // Most commands end without reading it.
  child.stdin!.on("error", () => undefined).end(input);
});
const bare = () => ({ HOME: home, PATH: [tools, system].join(delimiter), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LANG: "C" });
/** What an agent gets: the host puts the folder first on its PATH. */
const session = (more: Record<string, string> = {}) => ({ ...commands.environment({ ...bare(), ...more }), PATH: [commands.bin, bare().PATH].join(delimiter) });
const git = (...args: string[]) => start("git", args);
const fill = (address: string) => start("git", ["credential", "fill"], { input: `url=${address}\n\n` });
/** What `gh` got: the login in its environment and its arguments. */
const gh = async (args: string[], more: Parameters<typeof start>[2] = {}) => {
  const ran = await start("gh", args, more);
  return { ...ran, token: /^token=(.*)$/m.exec(ran.out)?.[1] };
};

beforeEach(async () => {
  // A socket's path must be short on macOS.
  root = realpathSync(mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "ghc-")));
  [home, tools, system, repo] = ["home", "tools", "system", process.platform === "win32" ? "re[p]o !" : "re[p]o *"].map(name => join(root, name)) as [string, string, string, string];
  for (const folder of [home, tools, system, repo]) mkdirSync(folder);
  // Not the system's own folders: some computers have a `gh` there.
  for (const name of ["git", "bash", "cat"]) writeFileSync(join(system, name), `#!/bin/sh\nexec ${["/usr/bin", "/bin"].map(folder => join(folder, name)).find(existsSync)} "$@"\n`, { mode: 0o755 });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  // This computer's own login, which knows every address.
  writeFileSync(join(home, "own"), "#!/bin/sh\ncat >/dev/null\n[ \"$1\" = get ] && [ -f \"$HOME/signed-in\" ] && printf 'username=me\\npassword=own\\n'\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(home, ".gitconfig"), `[credential]\n\thelper = ${join(home, "own")}\n`);
  writeFileSync(join(home, "signed-in"), "");
  writeFileSync(join(tools, "gh"), `#!/bin/sh
if [ "$1 $2" = "auth token" ]; then [ -f "$HOME/signed-in" ]; exit; fi
echo "token=$GH_TOKEN"; for each in "$@"; do echo "arg=$each"; done
[ -n "$GH_TOKEN" ] || [ -f "$HOME/signed-in" ] || exit 4
exit "\${GH_ENDS_WITH:-0}"
`, { mode: 0o755 });
  answers = { "me/web": works() };
  checkouts = [{ project: "me/web", gitDir: join(repo, ".git") }];
  away = [];
  standing.projects.mockReset().mockImplementation(() => Object.keys(answers));
  standing.access.mockReset().mockImplementation(async project => answers[project] ?? { state: "none" });
  commands = await HostGithubCommands.start(standing);
  await git("init", "-q", "-b", "main");
  await git("remote", "add", "origin", "git@github.com:me/web.git");
});
afterEach(async () => {
  await commands.stop();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const folder = () => { const parent = join(home, ".local-zeros-git"); return join(parent, readdirSync(parent)[0]!); };
const signOut = () => rmSync(join(home, "signed-in"));

describe.skipIf(process.platform === "win32")("Git", () => {
  it("gets Zeros' login at exactly the addresses of an allowed repository", async () => {
    for (const address of ["https://github.com/me/web", "https://github.com/me/web.git", "https://github.com/me/web.git/info/lfs", "https://someone@github.com/me/web.git"])
      expect((await fill(address)).out).toContain(`username=x-access-token\npassword=${TOKEN}\n`);
    for (const address of ["https://github.com/me/web2.git", "https://github.com/me/web.github.io", "https://github.com/me/web.git2", "https://github.com/other/web.git",
      "https://github.com/", "https://gitlab.com/me/web.git", "http://github.com/me/web.git"]) expect((await fill(address)).out).toContain("username=me\npassword=own\n");
  });

  /** Where Git goes for this address. */
  const at = async (address: string, cwd = repo) => (await start("git", ["ls-remote", "--get-url", address], { cwd })).out.trim();

  it("takes the SSH address of an allowed repository there too, and leaves every other address alone", async () => {
    for (const [ssh, https] of [["git@github.com:me/web.git", "me/web.git"], ["git@github.com:me/web", "me/web"], ["ssh://git@github.com/me/web.git", "me/web.git"], ["ssh://git@github.com/me/web", "me/web"]])
      expect(await at(ssh!)).toBe(`https://github.com/${https}`);
    for (const other of ["git@github.com:me/web2.git", "git@github.com:me/web-2", "git@github.com:me/web.github.io.git", "git@github.com:me/web.js", "git@github.com:me/web.git2", "git@github.com:me/webs/x",
      "git@github.com:you/web.git", "ssh://git@github.com/me/website.git", "git@gitlab.com:me/web.git"]) expect(await at(other)).toBe(other);
  });

  it("does so in the checkouts and worktrees that Zeros has of it, and nowhere else", async () => {
    const worktree = join(root, "worktree"), elsewhere = join(root, "elsewhere"), ssh = "git@github.com:me/web.git";
    await git("-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "--allow-empty", "-m", "first");
    await git("worktree", "add", "-q", worktree);
    await git("init", "-q", elsewhere);
    expect([await at(ssh), await at(ssh, worktree), await at(ssh, elsewhere), await at(ssh, home)]).toEqual([...Array(2).fill("https://github.com/me/web.git"), ssh, ssh]);
    // Another checkout of it was added, then this one left Zeros.
    checkouts.push({ project: "ME/web", gitDir: join(elsewhere, ".git") });
    standing.onChange();
    expect(await at(ssh, elsewhere)).toBe("https://github.com/me/web.git");
    checkouts.shift();
    standing.onChange();
    expect([await at(ssh), await at(ssh, elsewhere)]).toEqual([ssh, "https://github.com/me/web.git"]);
  });

  it("reads no more address rules with a hundred repositories than with one", async () => {
    const read = async () => { const names = (await git("config", "--list", "--name-only")).out.split("\n"); return [names.filter(name => name.startsWith("url.")).length, names.length] as const; };
    const [rules, all] = await read();
    for (let number = 1; number < 100; number++) {
      answers[`me/web-${number}`] = works();
      checkouts.push({ project: `me/web-${number}`, gitDir: join(root, `${number}`, ".git") });
    }
    standing.onChange();
    const [now, more] = await read();
    expect(rules).toBeGreaterThan(100);
    expect(now).toBe(rules);
    expect(more - all).toBeLessThanOrEqual(99 * 8);
  });

  it("goes on with everything else when a folder's name has a line break", async () => {
    checkouts.push({ project: "me/web", gitDir: join(root, "two\nlines", ".git") });
    standing.onChange();
    expect([await at("git@github.com:me/web"), (await fill("https://github.com/me/web")).out]).toEqual(["https://github.com/me/web", expect.stringContaining(`password=${TOKEN}`)]);
  });

  it.each([
    ["https to ssh", "git@github.com:", "https://github.com/", "https://github.com/me/web", "git@github.com:me/web-docs.git"],
    ["ssh to https", "https://github.com/", "git@github.com:", "git@github.com:me/web", "https://github.com/me/web-docs.git"],
  ])("keeps the person's own rule %s for every other repository only", async (_, to, from, own, docs) => {
    await commands.stop();
    writeFileSync(join(home, ".gitconfig"), `[url "${to}"]\n\tinsteadOf = ${from}\n\tpushInsteadOf = ${from}\n`);
    commands = await HostGithubCommands.start(standing);
    const pushes = async (address: string) => { await git("remote", "set-url", "origin", address); return (await git("remote", "get-url", "--push", "origin")).out.trim(); };
    for (const end of ["", ".git"]) for (const where of [at, pushes]) expect(await where(own + end)).toBe(`https://github.com/me/web${end}`);
    for (const where of [at, pushes]) {
      expect(await where(`${own}-docs.git`)).toBe(docs);
      expect(await where(`${own}.github.io`)).toBe(docs.replace("-docs.git", ".github.io"));
      expect(await where(`${from}you/api`)).toBe(`${to}you/api`);
    }
  });

  it("knows the person's own rules also when they keep their home folder in Git", async () => {
    await commands.stop();
    await start("git", ["init", "-q", home]);
    writeFileSync(join(home, ".gitconfig"), `[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n`);
    commands = await HostGithubCommands.start(standing);
    expect(await at("https://github.com/me/web")).toBe("https://github.com/me/web");
    expect(await at("https://github.com/you/api")).toBe("git@github.com:you/api");
  });

  it("says when it can't read them, and starts without them", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => { said.mockRestore(); });
    const again = async (settings: string) => { await commands.stop(); writeFileSync(join(home, ".gitconfig"), settings); commands = await HostGithubCommands.start(standing); };
    await again("");
    expect(said).not.toHaveBeenCalled();
    await again("[url \"git@github.com:\n");
    expect(said.mock.calls).toEqual([["This account's Git address rules not read: GIT_COMMAND_FAILED"]]);
  });

  it("sees each change in a session that is already open", async () => {
    const env = session(), ask = () => start("git", ["credential", "fill"], { input: "url=https://github.com/me/api.git\n\n", env });
    expect((await ask()).out).toContain("password=own");
    answers["me/api"] = works();
    standing.onChange();
    expect((await ask()).out).toContain(`password=${TOKEN}`);
    answers = {};
    standing.onChange();
    expect((await ask()).out).toContain("password=own");
  });

  it("says why there is no access, in words, and never asks at the terminal instead", async () => {
    answers["me/web"] = { state: "refused", reason: "unavailable" };
    const ran = await fill("https://github.com/me/web.git");
    expect(ran.err).toContain("zeros: Zeros can't get access to me/web right now. Try again in a minute.");
    expect(ran.err).toContain("told us to quit");
    expect(ran.code).not.toBe(0);
  });

  it("names the repository when nobody has a login for it", async () => {
    await git("remote", "set-url", "origin", "git@github.com:me/api.git");
    signOut();
    const ran = await fill("https://github.com/me/api.git");
    expect(ran.err).toContain("zeros: GitHub isn't set up here for me/api. Add it to this computer in Zeros, or sign in to GitHub on this computer.");
    writeFileSync(join(home, "signed-in"), "");
    expect((await fill("https://github.com/me/api.git")).err).toBe("");
  });

  it("says that Zeros is away, not that something is missing, where nobody else has a login", async () => {
    answers = {};
    away = ["me/web"];
    standing.onChange();
    expect((await fill("https://github.com/me/web.git")).out).toContain("password=own");
    signOut();
    expect((await fill("https://github.com/me/web.git")).err).toContain("zeros: Zeros can't get access to me/web right now. Try again in a minute.\n");
  });

  it("tells the computer which access GitHub turned down", async () => {
    await start("git", ["credential", "reject"], { input: `url=https://github.com/me/web.git\nusername=x-access-token\npassword=${TOKEN}\n\n` });
    expect(standing.access).toHaveBeenCalledWith("me/web", createHash("sha256").update(TOKEN).digest("hex"));
  });

  it("keeps the settings that a session already brings", async () => {
    const brought = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Agent" };
    for (const env of [session(brought), { ...session(), ...commands.environment({}, brought) }]) {
      expect((await start("git", ["config", "user.name"], { env })).out.trim()).toBe("Agent");
      expect((await start("git", ["credential", "fill"], { input: "url=https://github.com/me/web.git\n\n", env })).out).toContain(TOKEN);
    }
  });
});

describe.skipIf(process.platform === "win32")("gh", () => {
  it("gets the access in its own environment only, for the repository it is about", async () => {
    answers["me/api"] = { ...works(), token: "ghu_api" } as GithubHandOut;
    standing.onChange();
    const cases: [string[], string][] = [
      [["pr", "create", "--title", "a b", "--body", "see https://github.com/me/api/pull/1"], TOKEN], [["pr", "create", "-d", "-R", "me/api"], "ghu_api"],
      [["pr", "list", "--repo=github.com/ME/API"], "ghu_api"], [["pr", "list", "-Rhttps://github.com/me/api"], "ghu_api"],
      [["pr", "view", "https://github.com/me/api/pull/3"], "ghu_api"], [["pr", "comment", "3", "--body", "https://github.com/me/api"], TOKEN],
      [["repo", "view", "me/api"], "ghu_api"], [["repo", "view"], TOKEN], [["repo", "clone", "me/api", "--", "--depth", "1"], "ghu_api"],
      [["api", "-X", "POST", "repos/me/api/issues", "-f", "title=x"], "ghu_api"], [["api", "https://api.github.com/repos/me/api/pulls"], "ghu_api"], [["api", "/repos/{owner}/{repo}/pulls"], TOKEN], [["api", "graphql", "-f", "query=x"], TOKEN],
      [["run", "list"], TOKEN],
    ];
    for (const [args, token] of cases) expect({ args, ...await gh(args) }).toMatchObject({ args, code: 0, token });
    expect((await gh(["pr", "list"], { env: { GH_REPO: "me/api" } })).token).toBe("ghu_api");
    expect(JSON.stringify(session())).not.toMatch(/ghu_/);
  });

  it("hands on every argument and the exit code as they are", async () => {
    const body = "two\nlines with \"quotes\", $HOME and 'more'";
    const ran = await gh(["pr", "create", "--body", body, ""], { env: { GH_ENDS_WITH: "3" } });
    expect(ran.code).toBe(3);
    expect(ran.out).toBe(`token=${TOKEN}\narg=pr\narg=create\narg=--body\narg=${body}\narg=\n`);
  });

  it("uses this computer's own login for everything else", async () => {
    for (const args of [["pr", "list", "-R", "other/thing"], ["repo", "list"], ["repo", "clone", "thing"], ["search", "prs"], ["api", "user"], ["auth", "status"], ["auth", "status", "--show-token"],
      ["auth", "token"], ["auth", "login"], ["config", "list"], ["pr", "list", "--help"], ["--version"], ["api", "--hostname", "git.example.com", "repos/me/web"],
      ["api", "https://api.github.comrepos/me/web"], ["api", "https://api.github.com.example.com/repos/me/web"]])
      expect({ args, ...await gh(args) }).toMatchObject({ args, code: 0, token: args[1] === "token" ? undefined : "" });
    expect(standing.access).not.toHaveBeenCalled();
  });

  it("takes the checkout's access where nobody is signed in, and says so where there is none", async () => {
    signOut();
    expect(await gh(["api", "user"])).toMatchObject({ code: 0, token: TOKEN });
    expect(await gh(["auth", "status"])).toMatchObject({ code: 0, token: TOKEN });
    expect(await gh(["auth", "status", "-t"])).toMatchObject({ token: "" });
    expect(await gh(["pr", "list", "-R", "other/thing"])).toMatchObject({ code: 4, err: "zeros: GitHub isn't set up here for other/thing. Add it to this computer in Zeros, or sign in to GitHub on this computer.\n" });
    answers["me/web"] = { state: "refused", reason: "switched-off" };
    expect(await gh(["pr", "list"])).toMatchObject({ code: 4, token: "", err: "zeros: GitHub is off for your machines. Turn it on in Zeros under Settings, GitHub.\n" });
  });

  it("goes on with this computer's own login while Zeros is away, and says so where there is none", async () => {
    answers["me/web"] = { state: "refused", reason: "unavailable" };
    const both = async () => {
      expect(await gh(["pr", "list"])).toMatchObject({ code: 0, token: "", err: "" });
      signOut();
      expect(await gh(["pr", "list"])).toMatchObject({ code: 4, token: "", err: "zeros: Zeros can't get access to me/web right now. Try again in a minute.\n" });
    };
    await both();
    // The host knows it by now.
    writeFileSync(join(home, "signed-in"), "");
    answers = {};
    away = ["Me/web"];
    await both();
  });

  it("says why a long command ended when its access did", async () => {
    const watch = async (left: number, code: string) => {
      answers["me/web"] = { ...works(), expiresAt: Date.now() + left } as GithubHandOut;
      return (await gh(["run", "watch", "7"], { env: { GH_ENDS_WITH: code } })).err;
    };
    expect(await watch(-1, "1")).toBe("zeros: Zeros' access to me/web ended after ten minutes. Run the command again.\n");
    expect([await watch(60_000, "1"), await watch(-1, "0"), await watch(-1, "130")]).toEqual(["", "", ""]);
  });

  it("takes the remote that gh would take", async () => {
    answers["up/web"] = { ...works(), token: "ghu_up" } as GithubHandOut;
    await git("remote", "add", "upstream", "https://github.com/up/web");
    expect((await gh(["pr", "list"])).token).toBe("ghu_up");
    await git("config", "remote.origin.gh-resolved", "base");
    expect((await gh(["pr", "list"])).token).toBe(TOKEN);
  });

  it("says when gh isn't installed, and never starts itself", async () => {
    rmSync(join(tools, "gh"));
    const bin = join(folder(), "bin"), env = { PATH: [bin, `${bin}/`].join(delimiter) };
    expect(await start("gh", ["pr", "list"], { env })).toMatchObject({ code: 127, err: "zeros: GitHub's gh isn't installed on this computer.\n" });
  });

  describe("in the version that Zeros brings", () => {
    let place: string, bring: ReturnType<typeof vi.fn<() => Promise<InstallFailure | null>>>;
    const put = () => { mkdirSync(place, { recursive: true }); writeFileSync(join(place, "gh"), `#!/bin/sh\necho "ours token=$GH_TOKEN path=$GH_PATH quiet=$GH_NO_UPDATE_NOTIFIER reports=$GH_TELEMETRY $*"\n`, { mode: 0o755 }); };
    const ours = (more = "") => `ours token=${TOKEN} path=gh quiet=1 reports=false ${more}`;
    beforeEach(async () => {
      await commands.stop();
      bring = vi.fn(async () => { put(); return null; });
      commands = await HostGithubCommands.start(standing, undefined, folder => { place = folder; return { start: () => undefined, stop: async () => undefined, bring }; });
    });

    it("goes before the computer's own program, and not before a script that somebody put there", async () => {
      put();
      writeFileSync(join(tools, "gh"), '#!/bin/sh\necho "theirs token=$GH_TOKEN path=$GH_PATH quiet=$GH_NO_UPDATE_NOTIFIER reports=$GH_TELEMETRY"\n');
      expect((await gh(["pr", "list"])).out).toBe(`theirs token=${TOKEN} path= quiet= reports=\n`);
      rmSync(join(tools, "gh"));
      // Any program that isn't a script.
      symlinkSync(process.execPath, join(tools, "gh"));
      expect((await gh(["pr", "list"])).out).toBe(`${ours("pr list")}\n`);
      expect((await gh(["--version"])).out).toBe("ours token= path=gh quiet=1 reports=false --version\n");
      rmSync(place, { recursive: true });
      expect((await gh(["--version"])).out).toBe(`${process.version}\n`);
      // An installed one where nobody is signed in has Zeros' login as well.
      signOut();
      expect((await gh(["-p", "process.env.GH_TOKEN"])).out).toBe(`${TOKEN}\n`);
      expect(bring).not.toHaveBeenCalled();
    });

    it("is fetched for the first command where the computer has none, and that command goes on", async () => {
      rmSync(join(tools, "gh"));
      expect(await gh(["pr", "list"])).toMatchObject({ code: 0, out: `${ours("pr list")}\n`, err: "" });
      expect((await gh(["auth", "status"], { env: { GH_TELEMETRY: "log", GH_PATH: "/their/own" } })).out).toBe("ours token= path=gh quiet=1 reports=log auth status\n");
      expect(bring).toHaveBeenCalledOnce();
      // The folder that an agent's sandbox lets its commands read.
      expect(place).toBe(join(folder(), "own"));
    });

    it.each<[InstallFailure, string]>([
      ["no-space", " There isn't enough free space for it."],
      ["download-failed", " It couldn't be downloaded. Try again in a few minutes."],
      ["not-started", ""],
    ])("says why it isn't there: %s", async (failure, why) => {
      rmSync(join(tools, "gh"));
      bring.mockResolvedValue(failure);
      expect(await gh(["pr", "list"])).toMatchObject({ code: 127, out: "", err: `zeros: GitHub's gh isn't installed on this computer.${why}\n` });
    });

    it("says that it is on its way when that takes a while", async () => {
      rmSync(join(tools, "gh"));
      bring.mockImplementation(async () => { await new Promise(next => setTimeout(next, 1_500)); put(); return null; });
      expect(await gh(["pr", "list"])).toMatchObject({ code: 0, out: `${ours("pr list")}\n`, err: "zeros: Getting GitHub's gh for this computer…\n" });
    });
  });

  it("never starts the one of another Zeros on this account", async () => {
    const another = await HostGithubCommands.start(standing);
    try {
      const env = { PATH: [commands.bin, another.bin, tools, "/usr/bin", "/bin"].join(delimiter) };
      expect((await gh(["pr", "list"], { env })).token).toBe(TOKEN);
      expect(await start("gh", ["pr", "list"], { env: { PATH: [commands.bin, another.bin].join(delimiter) } })).toMatchObject({ code: 127 });
    } finally { await another.stop(); }
  });

  it("comes first in a login shell too, also when its files throw the PATH away", async () => {
    writeFileSync(join(home, ".bash_profile"), `export PATH=${tools}:/usr/bin:/bin\n`);
    writeFileSync(join(home, "mine"), "export MINE=yes\n");
    const env = session({ BASH_ENV: join(home, "mine") });
    const ran = await start("bash", ["-lc", "command -v gh; echo $MINE; echo $BASH_ENV; gh pr list"], { env });
    expect(ran.out).toBe(`${join(folder(), "bin", "gh")}\nyes\n${join(home, "mine")}\ntoken=${TOKEN}\narg=pr\narg=list\n`);
  });
});

describe.skipIf(process.platform === "win32")("a script of the repository", () => {
  it("finds Zeros' gh and Git's settings, whichever start files its shell reads", async () => {
    // Bash reads the first in a login shell, and the second when it takes itself for a remote login's.
    for (const file of [".bash_profile", ".bashrc"]) writeFileSync(join(home, file), `export PATH=$PATH:${tools}/more\n`);
    for (const [shell, how] of [["/bin/bash", "-lc"], ["/bin/bash", "-c"], ["/bin/sh", "-c"]] as const) {
      const ran = await start(shell, [how, "command -v gh; git config --get include.path"], { env: { BASH_ENV: "", GIT_CONFIG_COUNT: "0", ...commands.script(bare()) } });
      expect(ran.out, `${shell} ${how}`).toBe(`${join(folder(), "bin", "gh")}\n${join(folder(), "github.gitconfig")}\n`);
    }
  });
});

const shells = ["/bin/bash", existsSync("/bin/zsh") ? "/bin/zsh" : "/usr/bin/zsh"].filter(shell => process.platform !== "win32" && existsSync(shell));
describe.skipIf(!shells.length).each(shells)("behind the start file that a Mac's sessions have, in %s", shell => {
  it.each([["a command", "-c"], ["a login shell", "-lc"]])("comes first, and the person's files are read once: %s", async (_, how) => {
    // The system's files may set another PATH before these.
    for (const file of [".bash_profile", ".zprofile", ".zshenv", "mine"]) writeFileSync(join(home, file), `echo ${file}; PATH=${tools}:$PATH\n`);
    // Else bash reads .bashrc in place of BASH_ENV: with a socket as its input and no shell around it, it takes itself for a remote login's.
    const env = session({ BASH_ENV: join(home, "mine"), SHLVL: "1" }), marks = new SessionMarks(randomUUID(), join(root, "runtime"), { shells: true, look: async () => ({ processes: new Map(), marks: new Map(), shown: new Set() }) });
    const ran = await start(shell, [how, "command -v gh; gh pr list"], { env: { ...env, ...marks.variables(marks.create(), true, env) } });
    const read = shell.endsWith("zsh") ? [".zshenv", ...how === "-lc" ? [".zprofile"] : []] : [...how === "-lc" ? [".bash_profile"] : [], "mine"];
    expect(ran.out.trim().split("\n")).toEqual([...read, join(commands.bin, "gh"), `token=${TOKEN}`, "arg=pr", "arg=list"]);
  });
});

describe.skipIf(process.platform === "win32")("a full terminal", () => {
  /** What a person sees who types this. */
  const typed = (shell: string, args: string[], line: string, more: Record<string, string> = {}) => {
    const through = commands.terminal(shell, { ...bare(), TERM: "dumb", ...more });
    return start(shell, [...args, ...through.args], { input: `${line}\nexit\n`, env: { BASH_ENV: "", GIT_CONFIG_COUNT: "0", ...through.env } });
  };

  it("finds Zeros' gh first in a bash that somebody types in, whatever its files did with the PATH", async () => {
    writeFileSync(join(home, ".bash_profile"), `export PATH=${tools}:/usr/bin:/bin\nPS1=\n`);
    writeFileSync(join(home, ".bashrc"), "PS1=\n");
    for (const args of [["-l", "-i"], ["-i"]]) {
      const ran = await typed("/bin/bash", args, "command -v gh; gh pr list; echo \"asked=$ASKED\"", { PROMPT_COMMAND: "ASKED=yes" });
      expect(ran.out).toBe(`${join(folder(), "bin", "gh")}\ntoken=${TOKEN}\narg=pr\narg=list\nasked=yes\n`);
    }
  });

  it("is one, as the host opens it", async () => {
    writeFileSync(join(home, ".bash_profile"), `export PATH=${tools}:/usr/bin:/bin\nPS1=\n`);
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("PATH", bare().PATH);
    const shell = accountShell(commands)(repo, { cols: 300, rows: 40 }, () => true);
    let seen = "";
    shell.onData(data => { seen += data; });
    const ended = new Promise<void>(resolve => shell.onExit(() => resolve()));
    shell.write("command -v gh; gh pr list; printf 'url=https://github.com/me/web.git\\n\\n' | git credential fill; exit\r");
    await ended;
    for (const line of [join(folder(), "bin", "gh"), `token=${TOKEN}`, `password=${TOKEN}`]) expect(seen).toContain(`${line}\r\n`);
  }, 15_000);

  it("keeps a PATH that the person changes there", async () => {
    writeFileSync(join(home, ".bashrc"), "PS1=\n");
    expect((await typed("/bin/bash", ["-i"], `PATH=${tools}:$PATH\ncommand -v gh`)).out).toBe(`${join(tools, "gh")}\n`);
  });

  it("tells fish at its start, and no other shell", () => {
    expect(commands.terminal("/usr/bin/fish", bare()).args).toEqual(["--init-command", expect.stringContaining(`set -gx PATH '${commands.bin}'`)]);
    for (const shell of ["/bin/zsh", "/bin/bash", "/bin/sh"]) expect(commands.terminal(shell, bare()).args).toEqual([]);
    expect(commands.terminal("/bin/zsh", bare()).env.PATH).toBe([commands.bin, bare().PATH].join(delimiter));
  });
});

describe("its folder", () => {
  it("lies where an agent's sandbox lets commands read, holds no access, and is closed to other people", async () => {
    const own = folder();
    await fill("https://github.com/me/web.git");
    const denied = hostSandboxDenied(join(home, "profile"), {}, home);
    expect(denied.length).toBeGreaterThan(0);
    expect(denied.filter(entry => own.startsWith(entry))).toEqual([]);
    const files = readdirSync(own, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), "utf8"));
    expect(files.length).toBeGreaterThan(3);
    expect(files.join()).not.toContain(TOKEN);
    if (process.platform !== "win32") for (const each of [join(own, ".."), own, join(own, "s")]) expect(statSync(each).mode & 0o077).toBe(0);
  });

  it("goes with the host", async () => {
    const own = folder();
    await commands.stop();
    expect(existsSync(own)).toBe(false);
    expect(existsSync(join(own, ".."))).toBe(false);
  });
});
