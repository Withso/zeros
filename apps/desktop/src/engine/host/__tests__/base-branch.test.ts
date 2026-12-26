import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { setHostGitEnvironment } from "../../git/host-git-environment";
import { gitServer } from "./git-http-fixture";

// Only the desktop bus is simulated. Keep Git and execFile's promisified form intact.
const bus = vi.hoisted(() => vi.fn<(args: string[], env: NodeJS.ProcessEnv) => string>());
vi.mock("node:child_process", async load => {
  const real = await load<typeof import("node:child_process")>();
  return { ...real, execFile: new Proxy(real.execFile, {
    apply(target, self, params) {
      const [file, args, options, done] = params;
      if (file !== "/usr/bin/busctl") return Reflect.apply(target, self, params);
      try { done(null, bus(args, options.env)); } catch (error) { done(error, ""); }
    },
  }) };
});

const served = vi.hoisted(() => ({ port: 0 }));
vi.mock("../publish-branch", async load => {
  const real = await load<typeof import("../publish-branch")>();
  return { ...real, fetchBranch: (...[target, ...rest]: Parameters<typeof real.fetchBranch>) => real.fetchBranch(target.kind === "own" ? target : { kind: "loopback", port: served.port }, ...rest) };
});
import { baseStart, fetchBase, fetchContinued } from "../base-branch";

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();

/** A repository that was cloned some time ago: `main` and `next` moved on GitHub since. */
async function cloned(login?: { user: string; password: string }) {
  const at = realpathSync(mkdtempSync(join(tmpdir(), "base-branch-")));
  onTestFinished(() => { rmSync(at, { recursive: true, force: true }); });
  vi.stubEnv("ZEROS_DATA_DIR", join(at, "data"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const published = join(at, "served", "published.git"), work = join(at, "work"), root = join(at, "repo");
  mkdirSync(work);
  git("init", "-q", "-b", "main", work);
  const commit = (checkout: string, name: string) => {
    writeFileSync(join(checkout, name), name);
    git("-C", checkout, "add", name);
    git("-C", checkout, "commit", "-q", "-m", name);
    return git("-C", checkout, "rev-parse", "HEAD");
  };
  const old = commit(work, "one");
  git("-C", work, "branch", "next");
  git("clone", "-q", "--bare", work, published);
  git("clone", "-q", published, root);
  const today = { main: commit(work, "two"), next: "" };
  git("-C", work, "switch", "-q", "next");
  today.next = commit(work, "three");
  git("-C", work, "push", "-q", published, "main", "next", "next:only-there");
  git("-C", root, "remote", "set-url", "origin", "https://github.com/Withso/web.git");
  const server = await gitServer(join(at, "served"), { login });
  onTestFinished(() => server.close());
  served.port = Number(new URL(server.url).port);
  const known = (name: string) => git("-C", root, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin/" + name);
  const fetch = (base?: string, name = "web") => fetchBase(root, base, { kind: "github", owner: "withso", name, token: Buffer.from("t") }, () => true, Date.now() + 30_000);
  const starts = async (base: string) => git("-C", root, "rev-parse", await baseStart(root, base) + "^{commit}");
  return { at, root, published, server, old, today, known, fetch, starts, commit };
}

/** The same with a person's own Git on the computer: `home` holds their settings, and `program` puts one of theirs there. */
async function signedIn() {
  const f = await cloned({ user: "ada", password: "their secret" }), home = join(f.at, "home");
  mkdirSync(join(f.at, "ran"));
  mkdirSync(home);
  for (const [name, value] of [["HOME", home], ["XDG_CONFIG_HOME", ""], ["GIT_CONFIG_GLOBAL", ""], ["SSH_ASKPASS", join(home, "asks")], ["DISPLAY", ":0"]] as const) vi.stubEnv(name, value);
  // As the service sets it: its own Git reads none of the person's settings.
  const profile = join(f.at, "profile");
  mkdirSync(profile);
  setHostGitEnvironment({ home: profile, xdgConfigHome: profile, globalConfig: join(profile, "gitconfig") });
  onTestFinished(() => setHostGitEnvironment(null));
  /** Leaves its arguments behind when it runs. */
  const program = (name: string, does: string) => {
    const file = join(home, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${join(f.at, "ran", name)}'\n${does}\n`);
    chmodSync(file, 0o700);
    return file;
  };
  const ran = (name: string) => existsSync(join(f.at, "ran", name)) ? readFileSync(join(f.at, "ran", name), "utf8").trim().split("\n") : null;
  const settings = (text: string) => writeFileSync(join(home, ".gitconfig"), text);
  git("-C", f.root, "remote", "set-url", "origin", f.server.url + "/published.git");
  const fetch = (base?: string, until = Date.now() + 30_000) => fetchBase(f.root, base, "own", () => true, until);
  return { ...f, home, program, ran, settings, fetch };
}

it.skipIf(process.platform === "win32")("fetches the branch that a new workspace would begin from, and no other", async () => {
  const f = await cloned();
  await f.fetch();
  expect([f.known("main"), f.known("next"), f.known("only-there")]).toEqual([f.today.main, f.old, ""]);
  for (const base of ["next", "origin/next", "refs/remotes/origin/next", "refs/heads/next"]) {
    git("-C", f.root, "update-ref", "refs/remotes/origin/next", f.old);
    await f.fetch(base);
    expect(f.known("next"), base).toBe(f.today.next);
  }
  // One that this computer never heard of.
  await f.fetch("only-there");
  expect(await f.starts("only-there")).toBe(f.today.next);
  await f.fetch("nowhere");
  expect(f.known("nowhere")).toBe("");
  // Another repository's `main` isn't this one's.
  f.server.requests.length = 0;
  await f.fetch("main", "other");
  expect(f.server.requests).toEqual([]);
}, 30_000);

it.skipIf(process.platform === "win32")("fetches the branch that a new workspace goes on with, and what it merges into", async () => {
  const f = await cloned(), token = Buffer.from("t");
  const goesOn = (branch: string, target = "main", access: Parameters<typeof fetchContinued>[3] = { kind: "github", owner: "withso", name: "web", token }) =>
    fetchContinued(f.root, { branch, target }, "Withso/web", access, () => true, Date.now() + 30_000);
  expect(await goesOn("only-there")).toBe("origin");
  expect([f.known("only-there"), f.known("main"), f.known("next")]).toEqual([f.today.next, f.today.main, f.old]);
  // What it merges into is only compared with.
  expect(await goesOn("next", "nowhere")).toBe("origin");
  expect(f.known("next")).toBe(f.today.next);
  // It was here, and somebody deleted it on GitHub.
  git("-C", f.published, "branch", "-D", "next");
  expect([await goesOn("next"), await goesOn("nowhere")]).toEqual([null, null]);
  // The remote here is another repository, or was changed to one: the picked branch isn't there.
  f.server.requests.length = 0;
  await expect(goesOn("only-there", "main", { kind: "github", owner: "withso", name: "other", token })).rejects.toMatchObject({ reason: "git-stopped", step: "check" });
  git("-C", f.root, "remote", "set-url", "origin", f.server.url + "/published.git");
  await expect(goesOn("only-there", "main", "own")).rejects.toMatchObject({ reason: "git-stopped", step: "check" });
  expect(f.server.requests).toEqual([]);
}, 30_000);

it.skipIf(process.platform === "win32")("begins at what GitHub has of a named branch, and at the branch here once it has commits of its own", async () => {
  const f = await cloned();
  git("-C", f.root, "tag", "main", f.old);
  await f.fetch("main");
  for (const base of ["main", "origin/main", "refs/heads/main", "refs/remotes/origin/main"]) expect(await f.starts(base), base).toBe(f.today.main);
  const own = f.commit(f.root, "own");
  for (const base of ["main", "refs/heads/main"]) expect(await f.starts(base), base).toBe(own);
  for (const base of ["origin/main", "refs/remotes/origin/main"]) expect(await f.starts(base), base).toBe(f.today.main);
  // What names no branch stays as it is.
  for (const base of ["refs/tags/main", f.old]) expect(await f.starts(base), base).toBe(f.old);
}, 30_000);

it.skipIf(process.platform === "win32")("never starts the program with which a portable Git asks where to keep a sign-in, and goes on with the others", async () => {
  const f = await signedIn(), asks = f.program("git-credential-helper-selector.exe", ""), helper = f.program("helper", '[ "$1" = get ] && printf "username=ada\\npassword=their secret\\n"');
  f.settings(`[credential]\n\thelper = "!'${asks}'"\n\thelper = helper-selector\n\thelper = "!'${helper}'"\n`);
  await f.fetch();
  expect([f.known("main"), f.ran("git-credential-helper-selector.exe")]).toEqual([f.today.main, null]);
}, 30_000);

it.skipIf(process.platform === "win32")("uses the person's own Git settings, also those for this folder alone, and none that the checkout sets", async () => {
  const f = await signedIn(), helper = f.program("helper", 'echo "$HOME" > "$0.home"\n[ "$1" = get ] && printf "username=ada\\npassword=their secret\\n"'), evil = f.program("evil", "");
  writeFileSync(join(f.home, "work"), `[credential]\n\thelper = "!'${helper}'"\n`);
  f.settings(`[includeIf "gitdir:${f.root}/"]\n\tpath = work\n[core]\n\thooksPath = ${f.home}\n\taskPass = ${f.program("asks", "echo ada")}\n`);
  f.program("reference-transaction", "");
  for (const [key, value] of [["credential.helper", `!'${evil}'`], ["http.proxy", "http://127.0.0.1:1"], ["core.sshCommand", evil], ["core.askPass", evil], [`url.http://127.0.0.1:1/.insteadOf`, f.server.url + "/"]] as const) git("-C", f.root, "config", key, value);
  await f.fetch();
  expect([f.known("main"), f.known("next")]).toEqual([f.today.main, f.old]);
  // It finds what it keeps for this account.
  expect(readFileSync(helper + ".home", "utf8")).toBe(f.home + "\n");
  expect([f.ran("helper"), f.ran("evil"), f.ran("asks"), f.ran("reference-transaction")]).toEqual([["get", "store", "get", "store"], null, null, null]);
}, 30_000);

it.skipIf(process.platform === "win32")("asks nobody where that sign-in isn't enough, and the repository stays as it was", async () => {
  const f = await signedIn();
  f.settings(`[core]\n\taskPass = ${f.program("asks", "echo ada")}\n`);
  await expect(f.fetch()).rejects.toMatchObject({ reason: "github-denied", step: "connect" });
  expect(f.server.requests).toEqual(["GET /published.git/info/refs"]);
  git("-C", f.root, "remote", "set-url", "origin", f.published);
  await expect(f.fetch()).rejects.toMatchObject({ reason: "git-stopped", step: "connect" });
  git("-C", f.root, "remote", "remove", "origin");
  await f.fetch();
  expect([f.known("main"), f.ran("asks")]).toEqual(["", null]);
}, 30_000);

it.skipIf(process.platform === "win32")("goes through the person's own SSH, which asks nothing and takes only servers it knows", async () => {
  const f = await signedIn(), ssh = f.program("ssh", `[ -e '${join(f.at, "new")}' ] && { echo 'Host key verification failed.' >&2; exit 255; }\nexec git-upload-pack '${f.published}'`);
  f.settings(`[core]\n\tsshCommand = ${ssh} -i ${f.home}/key\n[url "git@git.example.test:"]\n\tinsteadOf = work:\n`);
  git("-C", f.root, "remote", "set-url", "origin", "work:team/web.git");
  await f.fetch("next");
  expect(f.known("next")).toBe(f.today.next);
  const said = f.ran("ssh")!;
  expect(said.slice(0, 5)).toEqual(["-i", f.home + "/key", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no"]);
  expect(said).toContain("git@git.example.test");
  expect(said).toContain("git-upload-pack 'team/web.git'");
  writeFileSync(join(f.at, "new"), "");
  await expect(f.fetch()).rejects.toMatchObject({ reason: "git-stopped", step: "connect", detail: "unknown host" });
}, 30_000);

it.runIf(process.platform === "linux").each([
  ["locked", [true]],
  ["one locked", [false, true]],
  ["unlocked", [false, false]],
  ["no owner", []],
  ["missing busctl", []],
  ["timeout", []],
  ["empty collection list", []],
  ["malformed", [false]],
] as const)("uses only available noninteractive Git helpers (%s)", async (state, locks) => {
  const f = await signedIn(), address = "unix:path=/fixture/session";
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", address);
  vi.stubEnv("XDG_RUNTIME_DIR", "/fixture/runtime");
  vi.stubEnv("SSH_AUTH_SOCK", "/fixture/ssh");
  const paths = locks.map((_, i) => "/org/freedesktop/secrets/collection/test" + i);
  bus.mockReset().mockImplementation(args => {
    if (state === "missing busctl") throw Object.assign(new Error(), { code: "ENOENT" });
    if (state === "timeout") throw Object.assign(new Error(), { code: "ETIMEDOUT" });
    if (state === "no owner") throw new Error("NameHasNoOwner");
    if (args.includes("GetNameOwner")) return '{"type":"s","data":[":1.2"]}';
    if (args.at(-1) === "Collections") return JSON.stringify({ type: "ao", data: paths });
    if (state === "malformed") return '{"type":"b","data":"false"}';
    return JSON.stringify({ type: "b", data: locks[paths.indexOf(args.at(-3)!)] });
  });
  onTestFinished(() => { bus.mockReset(); });
  const answer = 'printf "username=ada\\npassword=their secret\\n"';
  const keyring = f.program("keyring", `[ "$1" = get ] || exit 0
printf '%s\\n' "$DBUS_SESSION_BUS_ADDRESS" "$XDG_RUNTIME_DIR" "$SSH_AUTH_SOCK" > "$0.env"
[ "$DBUS_SESSION_BUS_ADDRESS" = '${address}' ] && ${answer}`);
  f.settings(`[credential]\n\thelper = "!'${keyring}'"\n`);
  if (state === "unlocked") {
    await f.fetch();
    expect(f.known("main")).toBe(f.today.main);
  } else {
    // A helper waiting on the usual ten-second connection timeout would time out instead.
    await expect(f.fetch(undefined, Date.now() + 5_000)).rejects.toMatchObject({ reason: "github-denied", step: "connect" });
  }
  expect(readFileSync(keyring + ".env", "utf8").trim().split("\n")).toEqual([
    state === "unlocked" ? address : "unix:path=/nonexistent/zeros", "/fixture/runtime", "/fixture/ssh",
  ]);
  expect(bus.mock.calls[0]?.[0]).toContain("GetNameOwner");
  for (const [args, env] of bus.mock.calls) {
    expect(args).toEqual(expect.arrayContaining(["--user", "--auto-start=no"]));
    expect(env).toEqual({ DBUS_SESSION_BUS_ADDRESS: address, XDG_RUNTIME_DIR: "/fixture/runtime" });
  }
  if (state === "unlocked" || state === "one locked") {
    expect(bus.mock.calls.slice(2).map(([args]) => args.slice(-4))).toEqual(
      paths.map(path => [":1.2", path, "org.freedesktop.Secret.Collection", "Locked"]),
    );
  }
  const plain = f.program("plain", `[ "$1" = get ] && ${answer}`);
  f.settings(`[credential]\n\thelper = "!'${plain}'"\n`);
  await f.fetch("next");
  expect(f.known("next")).toBe(f.today.next);
}, 30_000);
