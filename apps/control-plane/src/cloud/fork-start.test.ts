import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { timedCommand } from "./command-time.js";
import { FORK_FOLDER_READY, forkBasesCommand, forkFetchCommand, forkFirstCommand, forkTokenFile, readForkBases, readForkFetches } from "./fork-start.js";
import { readyCopyCheckoutsCommand } from "./ready-copies.js";
import { installRuntimeCommand } from "./runtime.js";

const FOLDER = "/tmp/zeros-command-input-00000000-0000-4000-8000-000000000000", FILE = `${FOLDER}/tokens`;
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await vi.waitFor(() => expect(spawnSync("pgrep", ["-f", root], { encoding: "utf8" }).stdout).toBe(""), { timeout: 10_000 });
    rmSync(root, { recursive: true, force: true });
  }
});

/** A forked machine: real bash and real git, each repository with its own remote. `git` notes what each fetch was given
 * and can be held or fail; `sleep` ends at once, so the folder's own clean-up can be seen. */
function machine(names: string[]) {
  const root = mkdtempSync(join(tmpdir(), "zeros-fork-start-")), at = (name: string) => join(root, name);
  roots.push(root);
  for (const dir of ["bin", "home", "seen", "tmp"]) mkdirSync(at(dir));
  const env = { ...process.env, HOME: at("home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { encoding: "utf8", env });
    if (result.status) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const commit = (dir: string, text: string) => git("-C", dir, "-c", "user.name=F", "-c", "user.email=f@example.test", "commit", "-q", "--allow-empty", "-m", text);
  const heads: Record<string, string> = {};
  for (const name of names) {
    git("init", "-q", "-b", "main", at(`remote-${name}`)); commit(at(`remote-${name}`), "copy");
    git("-C", at(`remote-${name}`), "branch", "release");
    git("clone", "-q", at(`remote-${name}`), at(`home/${name}`));
    heads[name] = git("-C", at(`home/${name}`), "rev-parse", "HEAD");
  }
  // A person's profile that exports everything a shell sets must not hand one token to another repository's fetch.
  writeFileSync(at("home/.bash_profile"), `export PATH="${at("bin")}:$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null\nset -a\n`);
  writeFileSync(at("bin/git"), ["#!/bin/bash", 'case "$*" in *" fetch "*)', `  name=$(basename "$2")`,
    `  env > ${at("seen")}/$name; printf %s "$ZEROS_GITHUB_AUTH_HEADER" > ${at("seen")}/$name.header; [ ! -e ${at("tmp")}/zeros-command-input-*/tokens ] || touch ${at("seen")}/$name-file-there`,
    `  echo + >> ${at("running")}; ls ${at("seen")} >/dev/null`,
    `  touch ${at("seen")}/$name.now; ls ${at("seen")} | grep -c '\\.now$' >> ${at("most")}`,
    `  while [ -e ${at("hold")}-$name ]; do /bin/sleep 0.02; done; rm -f ${at("seen")}/$name.now`,
    `  if [ -e ${at("fail")}-$name ]; then echo "fatal: unable to access '$(cat ${at("fail")}-$name)': 403 $ZEROS_GITHUB_AUTH_HEADER"; echo "$ZEROS_GITHUB_AUTH_HEADER" >&2; exit 128; fi ;;`,
    "esac", `exec ${spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim()} "$@"`, ""].join("\n"), { mode: 0o755 });
  writeFileSync(at("bin/sleep"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const local = (command: string) => command.replaceAll("/tmp/zeros-", at("tmp/zeros-")).replaceAll("/home/user", at("home"));
  const exec = (command: string, shell = "bash") => new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(shell, ["-c", local(command)], { stdio: ["ignore", "pipe", "pipe"], env: { ...env, PATH: `${at("bin")}:${process.env.PATH}` } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); }); child.stderr.on("data", chunk => { stderr += String(chunk); });
    child.once("error", reject); child.once("close", exitCode => resolve({ exitCode, stdout, stderr }));
  });
  const m = {
    at, exec, git, heads, has: (name: string) => existsSync(at(name)), folder: at(FOLDER.slice(1)), file: at(FILE.slice(1)),
    /** What the first command and Boat's file endpoint leave behind. */
    prepare: (tokens: string[]) => { mkdirSync(m.folder, { mode: 0o700 }); writeFileSync(m.file, forkTokenFile(tokens), { mode: 0o600 }); },
    move: (name: string, branch = "main") => { git("-C", at(`remote-${name}`), "checkout", "-q", branch); commit(at(`remote-${name}`), "newer"); return git("-C", at(`remote-${name}`), "rev-parse", "HEAD"); },
    base: (name: string, branch = "main") => git("-C", at(`home/${name}`), "rev-parse", `origin/${branch}`),
    seen: (name: string) => readFileSync(at(`seen/${name}`), "utf8"),
    hold: (name: string) => writeFileSync(at(`hold-${name}`), ""), letGo: (name: string) => rmSync(at(`hold-${name}`)),
    fail: (name: string, address = "https://github.com/acme/web.git/") => writeFileSync(at(`fail-${name}`), address),
    most: () => Math.max(...readFileSync(at("most"), "utf8").trim().split("\n").map(Number)),
  };
  return m;
}
const dir = (name: string) => `/home/user/${name}`;
const look = (names: string[]) => readyCopyCheckoutsCommand(names.map(dir), false);
const main = (names: string[]) => names.map(name => ({ dir: dir(name), branch: "main" }));
const header = (token: string) => `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

describe("the first command on a fork", () => {
  const WARMUP = `cd -- '${dir("app")}' && { setsid nohup sh -c 'touch warmed' >/dev/null 2>&1 </dev/null & } ; echo started`;

  it.each(["bash", "sh"])("installs, warms the files up and makes a private folder that removes itself (%s)", async shell => {
    const m = machine(["app"]);
    const result = await m.exec(forkFirstCommand("bash -c 'echo runtime-changed; exit 0'", FOLDER, WARMUP), shell);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")).toEqual(expect.arrayContaining(["runtime-changed", FORK_FOLDER_READY]));
    await vi.waitFor(() => expect(m.has("home/app/warmed")).toBe(true));
    await vi.waitFor(() => expect(m.has(FOLDER.slice(1))).toBe(false));
  });

  it("tells how long it ran, around the real install command", async () => {
    const m = machine(["app"]), install = installRuntimeCommand({ sha256: "b".repeat(64), url: "https://r2.example.test/runtime.tar.gz?sig=1" }, { restart: false, watchdog: "later" });
    for (const shell of ["bash", "sh"]) expect(spawnSync(shell, ["-n", "-c", timedCommand(forkFirstCommand(install, FOLDER, WARMUP))])).toMatchObject({ status: 0 });
    for (const [code, folder] of [[0, true], [5, false]] as const) {
      const result = await m.exec(timedCommand(forkFirstCommand(`bash -c 'set -eu; exit ${code}'`, FOLDER, WARMUP)));
      expect(result.exitCode).toBe(code); expect(result.stdout).toMatch(/^zeros-ran-\d+$/m); expect(result.stdout.includes(FORK_FOLDER_READY)).toBe(folder);
    }
  });

  it("tells each base as the machine has it, then every checkout, behind the install and before the end", async () => {
    const m = machine(["app", "web", "docs"]), release = m.move("web", "release");
    m.git("-C", m.at("home/web"), "fetch", "-q"); m.move("app"); rmSync(m.at("home/docs"), { recursive: true });
    const bases = [{ dir: dir("app"), branch: "main" }, { dir: dir("web"), branch: "release" }, { dir: dir("web"), branch: "gone" }, { dir: dir("docs"), branch: "main" }];
    const result = await m.exec(forkFirstCommand("bash -c 'echo runtime-changed; exit 0'", FOLDER, WARMUP, forkBasesCommand(bases, look(["app", "web", "docs"]))));
    expect(result.exitCode).toBe(0); expect(result.stderr).not.toContain("fatal");
    // The copy's own commit, although the remote has moved on; a branch or a checkout that is not there has none.
    expect(readForkBases(result.stdout, 4)).toEqual([m.heads.app, release, null, null]);
    expect(result.stdout.trim().split("\n").slice(-4)).toEqual([`zeros-checkout 0 ${m.heads.app}`, `zeros-checkout 1 ${m.heads.web}`, "zeros-checkout 2 missing", "zeros-checkouts-read"]);
    expect(result.stdout).toContain(FORK_FOLDER_READY); expect(result.stdout).toContain("runtime-changed");
    expect(readdirSync(m.at("seen"))).toEqual([]);
  });

  it("does not look when the install failed, and lets no look fail the install", async () => {
    const m = machine(["app"]), bases = forkBasesCommand([{ dir: dir("app"), branch: "main" }], look(["app"]));
    const failed = await m.exec(forkFirstCommand("bash -c 'exit 7'", FOLDER, null, bases));
    expect(failed.exitCode).toBe(7); expect(readForkBases(failed.stdout, 1)).toBeNull();
    const broken = await m.exec(forkFirstCommand(":", FOLDER, null, "bash -c 'exit 9'"));
    expect(broken.exitCode).toBe(0); expect(broken.stdout).toContain(FORK_FOLDER_READY); expect(readForkBases(broken.stdout, 1)).toBeNull();
  });

  it("makes a folder nobody else can open, whatever the user's own setting, and takes the one of its own first try", async () => {
    const m = machine(["app"]);
    writeFileSync(m.at("bin/sleep"), "#!/bin/bash\nexec /bin/sleep 0.4\n");
    const command = forkFirstCommand(":", FOLDER, null);
    for (const _try of [1, 2]) expect((await m.exec(command)).stdout.trim()).toBe(FORK_FOLDER_READY);
    expect(statSync(m.folder).mode & 0o777).toBe(0o700);
  });

  it.each([["fails", "bash -c 'exit 7'", 7], ["ends by itself", "bash -c 'set -eu; exit 0'", 0]])("keeps the exit code of an install that %s", async (_name, install, code) => {
    const m = machine(["app"]);
    const result = await m.exec(forkFirstCommand(install, FOLDER, WARMUP));
    expect(result.exitCode).toBe(code);
    expect(result.stdout.includes(FORK_FOLDER_READY)).toBe(code === 0);
    if (code) expect(m.has("home/app/warmed")).toBe(false);
  });

  it("says nothing about a folder it could not make, or that is a link, and still counts as installed", async () => {
    for (const block of ["file", "link"]) {
      const m = machine(["app"]);
      if (block === "file") writeFileSync(m.folder, ""); else spawnSync("ln", ["-s", m.at("home"), m.folder]);
      const result = await m.exec(forkFirstCommand(":", FOLDER, null));
      expect(result.exitCode).toBe(0); expect(result.stdout).not.toContain(FORK_FOLDER_READY);
      expect(m.has("home/app")).toBe(true);
    }
  });
});

describe("the fetches of a fork in one command", () => {
  it("brings every repository to its own base with its own token, and reads all checkouts back", async () => {
    const names = ["app", "web", "docs"], m = machine(names), newer = { app: m.move("app"), web: m.move("web", "release"), docs: m.move("docs") };
    m.prepare(["one", "two", "three"].map(name => `synthetic-${name}`));
    const command = forkFetchCommand(FOLDER, [{ dir: dir("app"), branch: "main" }, { dir: dir("web"), branch: "release" }, { dir: dir("docs"), branch: "main" }], look(names));
    const result = await m.exec(command);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(readForkFetches(result.stdout, 3)).toEqual(["done", "done", "done"]);
    expect([m.base("app"), m.base("web", "release"), m.base("docs")]).toEqual([newer.app, newer.web, newer.docs]);
    expect(names.map((name, index) => result.stdout.includes(`zeros-checkout ${index} ${m.heads[name]}\n`))).toEqual([true, true, true]);
    // Each fetch sees only its own token, and none of them the file.
    for (const [index, name] of names.entries()) {
      const tokens = ["one", "two", "three"].map(word => m.seen(name).includes(header(`synthetic-${word}`)));
      expect(tokens).toEqual([0, 1, 2].map(at => at === index));
      expect(m.seen(`${name}.header`)).toBe(header(`synthetic-${["one", "two", "three"][index]}`));
      expect(m.has(`seen/${name}-file-there`)).toBe(false);
    }
    expect(m.has(FOLDER.slice(1))).toBe(false);
  });

  it("goes on when one fetch fails, and shows nothing git printed", async () => {
    const m = machine(["app", "web"]), newer = m.move("web");
    m.fail("app"); m.prepare(["synthetic-one", "synthetic-two"]);
    const result = await m.exec(forkFetchCommand(FOLDER, main(["app", "web"]), look(["app", "web"])));
    expect(result.exitCode).toBe(0);
    expect(readForkFetches(result.stdout, 2)).toEqual(["failed", "done"]);
    expect(m.base("web")).toBe(newer); expect(m.base("app")).toBe(m.heads.app);
    for (const output of [result.stdout, result.stderr]) for (const secret of ["Authorization", "Basic", "synthetic", "github.com", Buffer.from("synthetic").toString("base64").slice(0, 8)]) expect(output).not.toContain(secret);
    expect(m.has(FOLDER.slice(1))).toBe(false);
  });

  it("ends a fetch at its own time limit, without holding up the others, and starts none after the time for all", async () => {
    const m = machine(["app", "web", "docs"]), newer = m.move("web");
    m.hold("app"); m.prepare(["one", "two"]);
    const result = await m.exec(forkFetchCommand(FOLDER, main(["app", "web"]), look(["app"]), { each: 1, together: 30 }));
    expect(readForkFetches(result.stdout, 2)).toEqual(["late", "done"]);
    expect(m.base("web")).toBe(newer); expect(m.has(FOLDER.slice(1))).toBe(false);
    m.prepare(["one"]);
    const over = await m.exec(forkFetchCommand(FOLDER, main(["docs"]), look(["docs"]), { each: 1, together: 0 }));
    expect(readForkFetches(over.stdout, 1)).toEqual(["late"]);
    expect(m.has("seen/docs")).toBe(false); expect(over.stdout).toContain(`zeros-checkout 0 ${m.heads.docs}`); expect(m.has(FOLDER.slice(1))).toBe(false);
  });

  it("runs four fetches at once and no more, and takes the next as soon as one ends", async () => {
    const names = ["a", "b", "c", "d", "e", "f"], m = machine(names);
    for (const name of ["a", "b", "c"]) m.hold(name);
    m.prepare(names.map(name => `synthetic-${name}`));
    const running = m.exec(forkFetchCommand(FOLDER, main(names), look([])));
    // Three are held; the fourth place serves all the others.
    await vi.waitFor(() => { for (const name of ["d", "e", "f"]) expect(m.has(`seen/${name}`)).toBe(true); }, { timeout: 5_000 });
    for (const name of ["a", "b", "c"]) m.letGo(name);
    const { stdout } = await running;
    expect(readForkFetches(stdout, 6)).toEqual(Array(6).fill("done"));
    // The checkouts are looked at behind the last fetch.
    expect(stdout.trim().split("\n").at(-1)).toBe("zeros-checkouts-read");
    expect(m.most()).toBe(4);
  });

  it.each(["cannot be deleted", "is not there", "holds another number of tokens"])("runs no git when the file %s", async what => {
    const m = machine(["app"]);
    m.prepare(what === "holds another number of tokens" ? ["one", "two"] : ["one"]);
    if (what === "is not there") rmSync(m.file);
    // `rm` that says it worked and did not is the hardest case.
    if (what === "cannot be deleted") writeFileSync(m.at("bin/rm"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    const result = await m.exec(forkFetchCommand(FOLDER, main(["app"]), look(["app"])));
    expect(result.exitCode).not.toBe(0);
    expect(readForkFetches(result.stdout, 1)).toBeNull();
    expect(readdirSync(m.at("seen"))).toEqual([]);
    if (what !== "cannot be deleted") expect(m.has(FOLDER.slice(1))).toBe(false);
  });

  it("stops before git when deleting fails", async () => {
    const m = machine(["app"]);
    m.prepare(["one"]);
    writeFileSync(m.at("bin/rm"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
    expect((await m.exec(forkFetchCommand(FOLDER, main(["app"]), look(["app"])))).exitCode).not.toBe(0);
    expect(readdirSync(m.at("seen"))).toEqual([]);
  });

  it("only reads the checkouts back when there is nothing to fetch, and tells one that is missing", async () => {
    const m = machine(["app", "web"]);
    rmSync(m.at("home/web"), { recursive: true });
    // Nothing is written that a stop could lose, so nobody waits for the disk.
    writeFileSync(m.at("bin/sync"), `#!/bin/bash\ntouch ${m.at("synced")}\n`, { mode: 0o755 });
    const result = await m.exec(forkFetchCommand(FOLDER, [], look(["app", "web"])));
    expect(result.exitCode).toBe(0);
    expect(readForkFetches(result.stdout, 0)).toEqual([]);
    expect(result.stdout).toContain(`zeros-checkout 0 ${m.heads.app}\nzeros-checkout 1 missing\nzeros-checkouts-read\n`);
    expect(m.has("synced")).toBe(false);
  });

  it("fails a base that is gone at the remote and a checkout that is not there", async () => {
    const m = machine(["app", "web"]);
    rmSync(m.at("home/web"), { recursive: true });
    m.prepare(["one", "two"]);
    const result = await m.exec(forkFetchCommand(FOLDER, [{ dir: dir("app"), branch: "gone" }, { dir: dir("web"), branch: "main" }], look(["web"])));
    expect(readForkFetches(result.stdout, 2)).toEqual(["failed", "failed"]);
    expect(result.stdout).toContain("zeros-checkout 0 missing");
  });
});

describe("what goes into and comes out of a fork's commands", () => {
  it("holds no token in any command", () => {
    const command = forkFetchCommand(FOLDER, main(["app"]), look(["app"]));
    for (const secret of ["Basic", "x-access-token"]) expect(command).not.toContain(secret);
    expect(forkTokenFile(["a", "b"])).toBe(`${header("a")}\n${header("b")}\n`);
  });

  it("refuses a folder, a branch or a token that could change the command or the file", () => {
    for (const folder of ["/tmp/x", `${FOLDER}/..`, `${FOLDER}'`, "/home/user/zeros-command-input-00000000-0000-4000-8000-000000000000"]) {
      expect(() => forkFirstCommand(":", folder, null)).toThrow(); expect(() => forkFetchCommand(folder, [], [])).toThrow();
    }
    for (const branch of ["-x", "a b", "a;b", "", "a:b"]) {
      expect(() => forkFetchCommand(FOLDER, [{ dir: dir("app"), branch }], [])).toThrow(); expect(() => forkBasesCommand([{ dir: dir("app"), branch }], [])).toThrow();
    }
    for (const token of ["", "a\nb", "a b"]) expect(() => forkTokenFile([token])).toThrow();
  });

  it("reads a base only from its own whole line", () => {
    const a = "a".repeat(40), b = "b".repeat(64);
    expect(readForkBases(`zeros-base-at 0 ${a}\r\nzeros-base-at 1 ${b}\r\nzeros-checkouts-read\r\n`, 2)).toEqual([a, b]);
    expect(readForkBases(`zeros-base-at 0 none\nzeros-base-at 1 ${a.slice(1)}\nzeros-base-at 2 ${a}x\nzeros-checkouts-read\n`, 4)).toEqual([null, null, null, null]);
    expect(readForkBases(`zeros-base-at 0 ${a}\n`, 1)).toBeNull();
  });

  it("knows nothing without the last line, a line for each repository or a number it can read", () => {
    const whole = "zeros-base 0 0\nzeros-base 1 124\nzeros-checkouts-read\n";
    expect(readForkFetches(whole, 2)).toEqual(["done", "late"]);
    expect(readForkFetches(whole.replaceAll("\n", "\r\n"), 2)).toEqual(["done", "late"]);
    expect(readForkFetches("zeros-base 0 137\nzeros-base 1 1\nzeros-checkouts-read\n", 2)).toEqual(["late", "failed"]);
    expect(readForkFetches(whole.replace("zeros-checkouts-read\n", ""), 2)).toBeNull();
    expect(readForkFetches(whole, 3)).toBeNull();
    expect(readForkFetches(whole.replace("1 124", "1 "), 2)).toBeNull();
    expect(readForkFetches("", 0)).toBeNull();
  });
});
