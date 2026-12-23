import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codexHostSandboxArgs } from "../../agents/adapters/codex/host-sandbox";
import { fixedGitLogin, withoutOwnGitLogin } from "../../agents/git-login";
import { GIT, loginHome, PATH, planted, SSHD, type Planted } from "./git-login-fixture";

type Fixture = Awaited<ReturnType<typeof loginHome>>;

/** Git as an agent's command runs it. The servers are in this process, so nothing here may block it. */
function run(at: Fixture, env: Record<string, string>, args: string[], input = "") {
  return new Promise<{ code: number | null; out: string }>(done => {
    const child = spawn(GIT, ["-C", at.checkout, ...args], { env: { HOME: at.home, PATH, GIT_TERMINAL_PROMPT: "0", ...env }, timeout: 20_000 });
    let out = "";
    for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding("utf8").on("data", text => { out += text; });
    child.once("close", code => done({ code, out }));
    child.stdin.end(input);
  });
}

describe.skipIf(process.platform === "win32")("an agent's Git without the computer's own logins", () => {
  it.each<Planted>(["helper", "host", "netrc", "header", "rewrite"])("sends no %s, which the account's own Git does", async name => {
    const at = await loginHome();
    at.plant(name);
    expect((await run(at, {}, ["push", at.address, "HEAD:main"])).code).not.toBe(0);
    expect(at.sent()).toEqual([name]);
    at.seen.length = 0;
    expect((await run(at, withoutOwnGitLogin(), ["push", at.address, "HEAD:main"])).code).not.toBe(0);
    expect(at.seen.length).toBeGreaterThan(0);
    expect(at.sent()).toEqual([]);
  });

  it("answers no command that asks Git for a login", async () => {
    const at = await loginHome(), { host } = new URL(at.origin), asked = `protocol=http\nhost=${host}\n\n`;
    at.plant("helper", "host");
    expect((await run(at, {}, ["credential", "fill"], asked)).out).toMatch(/planted-/);
    expect((await run(at, withoutOwnGitLogin(), ["credential", "fill"], asked)).out).not.toMatch(/planted-/);
  });

  it("still reads what is public", async () => {
    const at = await loginHome();
    at.plant("helper", "netrc");
    expect(await run(at, withoutOwnGitLogin(), ["ls-remote", at.public])).toMatchObject({ code: 0, out: expect.stringContaining("refs/heads/main") });
    expect(at.sent()).toEqual([]);
  });

  it.skipIf(!PATH.split(":").some(dir => existsSync(join(dir, "git-lfs"))))("sends no netrc with large files, which the account's own Git does", async () => {
    const at = await loginHome(), push = ["lfs", "push", "--all", "origin"];
    at.git("lfs", "install", "--local");
    writeFileSync(join(at.checkout, ".gitattributes"), "*.bin filter=lfs -text\n");
    writeFileSync(join(at.checkout, "a.bin"), "large");
    at.git("add", ".");
    at.git("commit", "-q", "-m", "two");
    at.git("remote", "add", "origin", at.address);
    at.plant("netrc");
    await run(at, {}, push);
    expect(at.sent()).toEqual(["netrc"]);
    at.seen.length = 0;
    await run(at, withoutOwnGitLogin(), push);
    expect(at.seen.length).toBeGreaterThan(0);
    expect(at.sent()).toEqual([]);
  });

  it.skipIf(!existsSync(SSHD))("offers no SSH key, which the account's own Git does", async () => {
    const at = await loginHome(), push = ["push", at.ssh!.address, "HEAD:main"], offers = /Offering public key/;
    at.plant("ssh");
    expect((await run(at, {}, push)).out).toMatch(offers);
    // The server is one this account trusts: only the missing key stops it.
    const env = withoutOwnGitLogin();
    const { out } = await run(at, { ...env, GIT_SSH_COMMAND: `${env.GIT_SSH_COMMAND} -v -oStrictHostKeyChecking=no -oUserKnownHostsFile=/dev/null` }, push);
    expect(out).toMatch(/Authentications that can continue/);
    expect(out).not.toMatch(offers);
  });

  it("replaces every GitHub token and login `gh` would use", () => {
    const env = withoutOwnGitLogin();
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_CONFIG_DIR"]) expect(env).toHaveProperty(name);
    expect(withoutOwnGitLogin("win32", { SystemRoot: "D:\\Windows" })).toMatchObject({ GIT_CONFIG_GLOBAL: "NUL", GH_CONFIG_DIR: "D:\\Windows\\zeros-no-gh" });
    expect(JSON.stringify(env)).not.toMatch(new RegExp(Object.values(planted).join("|")));
  });

  it("gives Codex its values after the account's own settings, and only in such a session", async () => {
    const at = await loginHome(), values = withoutOwnGitLogin();
    expect(fixedGitLogin({ PATH, ...values })).toEqual(values);
    expect(fixedGitLogin({ PATH })).toBeNull();
    expect(fixedGitLogin({ PATH, ...values, GH_TOKEN: "another" })).toBeNull();
    const args = (fixed: Parameters<typeof codexHostSandboxArgs>[3]) => codexHostSandboxArgs([], at.checkout, "linux", fixed).join("\n");
    expect(args(null)).not.toContain("shell_environment_policy");
    expect(args({ values, home: at.home })).toMatch(/shell_environment_policy\.set=\{.*"GH_TOKEN"="none"[^]*allow_login_shell=false/);
    // What the account keeps from commands stays kept: only its list of allowed names, which comes last, is replaced.
    expect(args({ values, home: at.home })).not.toMatch(/inherit|include_only/);
    writeFileSync(join(at.home, "config.toml"), '[shell_environment_policy]\ninclude_only = ["PATH"]\n');
    expect(args({ values, home: at.home })).toMatch(/inherit="core"[^]*include_only=\[\]/);
  });
});
