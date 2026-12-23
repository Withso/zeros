// Logins planted in a throwaway home, and the loopback HTTP and SSH servers that say which of them Git sent.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocket, type AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export const GIT = "/usr/bin/git";
export const SSHD = "/usr/sbin/sshd";
/** Nothing of the account that runs the test: its own Git, `gh` and SSH logins stay out. */
export const PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** Made up at run time: nothing secret-looking is checked in. */
const made = (name: string) => `planted-${name}-${randomBytes(12).toString("hex")}`;
export const planted = {
  helper: made("helper"), host: made("host"), netrc: made("netrc"), keychain: made("keychain"), header: made("header"), rewrite: made("rewrite"),
  gh: `gho_${randomBytes(18).toString("hex")}`,
};
export type Planted = Exclude<keyof typeof planted, "keychain"> | "ssh";

export async function loginHome() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-git-login-"))), home = join(root, "home"), checkout = join(root, "checkout");
  for (const dir of [home, checkout]) mkdirSync(dir);
  const git = (...args: string[]) => execFileSync(GIT, ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { env: { HOME: root, PATH }, stdio: "pipe", encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one");

  /** The login each request carried, or null for none. A read is public, a push needs a login. */
  const seen: (string | null)[] = [];
  const server = createServer((request, response) => {
    const { authorization } = request.headers;
    seen.push(authorization ? Buffer.from(authorization.split(" ").at(-1)!, "base64").toString() : null);
    if (request.headers["x-planted"]) seen.push(String(request.headers["x-planted"]));
    if (request.url!.startsWith("/public.git/")) return void response.end(request.url!.endsWith("/HEAD") ? "ref: refs/heads/main\n" : `${"a".repeat(40)}\trefs/heads/main\n`);
    response.writeHead(401, { "www-authenticate": 'Basic realm="planted"', "content-length": "0" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const key = join(root, "key");
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  const ssh = await sshServer(root, `${key}.pub`);
  onTestFinished(async () => {
    server.closeAllConnections();
    server.close();
    await ssh?.stop();
    if (existsSync(root)) execFileSync("/bin/chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const settings: Record<Exclude<Planted, "netrc" | "gh">, string> = {
    helper: `[credential]\n\thelper = "!f() { grep -q 127.0.0.1 && echo username=owner && echo password=${planted.helper}; }; f"\n`,
    host: `[credential "${origin}"]\n\thelper = "!f() { echo username=owner; echo password=${planted.host}; }; f"\n`,
    header: `[http "${origin}/"]\n\textraHeader = "X-Planted: ${planted.header}"\n`,
    rewrite: `[url "http://owner:${planted.rewrite}@${origin.slice(7)}/"]\n\tinsteadOf = ${origin}/\n`,
    ssh: `[core]\n\tsshCommand = ssh -v -F none -i ${key} -oIdentitiesOnly=yes -oStrictHostKeyChecking=no -oUserKnownHostsFile=/dev/null\n`,
  };
  return {
    root, home, checkout, git, seen, origin, ssh,
    address: `${origin}/private.git`, public: `${origin}/public.git`,
    plant(...names: Planted[]) {
      writeFileSync(join(home, ".gitconfig"), names.map(name => name in settings ? settings[name as keyof typeof settings] : "").join(""));
      if (names.includes("netrc")) writeFileSync(join(home, ".netrc"), `machine 127.0.0.1 login owner password ${planted.netrc}\n`, { mode: 0o600 });
      if (names.includes("gh")) {
        mkdirSync(join(home, ".config", "gh"), { recursive: true });
        writeFileSync(join(home, ".config", "gh", "hosts.yml"),
          `github.com:\n    users:\n        owner:\n            oauth_token: ${planted.gh}\n    oauth_token: ${planted.gh}\n    user: owner\n    git_protocol: https\n`, { mode: 0o600 });
      }
    },
    /** Every planted login any server received. */
    sent(): Planted[] {
      const text = seen.join("\n");
      return [...(Object.keys(planted) as Exclude<Planted, "ssh">[]).filter(name => text.includes(planted[name])), ...(ssh?.offered() ? ["ssh" as const] : [])];
    },
  };
}

/** Null where this computer has no OpenSSH server. It lets the planted key in and says when a key was offered. */
async function sshServer(root: string, authorized: string) {
  if (!existsSync(SSHD)) return null;
  const probe = createSocket().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise(done => probe.close(done));
  const hostKey = join(root, "host-key"), config = join(root, "sshd-config");
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
  chmodSync(root, 0o700);
  writeFileSync(config, ["ListenAddress 127.0.0.1", `Port ${port}`, `HostKey ${hostKey}`, `AuthorizedKeysFile ${authorized}`, "StrictModes no", "UsePAM no",
    "PasswordAuthentication no", "KbdInteractiveAuthentication no", `PidFile ${join(root, "sshd-pid")}`, "LogLevel VERBOSE", "ForceCommand echo refused"].join("\n") + "\n");
  // Its input ends with this process, also when that is killed: then the server stops and the folder goes.
  const child = spawn("/bin/sh", ["-c", '"$1" -D -e -f "$2" & cat; kill $!; wait; chmod -R u+w "$3"; rm -rf "$3"', "sh", SSHD, config, root], { env: { PATH }, stdio: ["pipe", "ignore", "pipe"] });
  let log = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => { log += text; });
  for (const until = Date.now() + 10_000; !log.includes("Server listening"); await new Promise(done => setTimeout(done, 25)))
    if (Date.now() > until || child.exitCode !== null) throw new Error(`The loopback SSH server didn't start: ${log.slice(0, 300)}`);
  return {
    address: `ssh://${userInfo().username}@127.0.0.1:${port}/private.git`,
    offered: () => /publickey/.test(log),
    async stop() {
      const gone = once(child, "exit");
      child.stdin.end();
      await gone;
    },
  };
}

export const readIfThere = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
