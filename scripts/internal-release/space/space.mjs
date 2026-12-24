// One closed space on Linux, for one person and one workspace: their checkout, a home folder of its own, and one door out.
// Its terminal, setup and run are programs in the same space, so that they see each other's servers.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spaceFilter } from "./filter.mjs";
import { alive, kill } from "./groups.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), PORT = 3128;
/** The longest word a space may say at once. Whoever sends more has taken over the program that speaks for it. */
const LONGEST = 256 * 1024;
const FROM_ETC = ["alternatives", "ssl", "ca-certificates", "ld.so.cache", "localtime"];

/** Joins the space's own user namespace before anything runs in it, as only its maker may, and lowers what may be opened there. */
const LOWER = `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
fd = os.open("/proc/%s/ns/user" % sys.argv[1], os.O_RDONLY)
if libc.setns(fd, 0x10000000): sys.exit(1)
for name, value in (("max_inotify_instances", "32"), ("max_inotify_watches", "131072"), ("max_fanotify_groups", "32")):
    if name == "max_fanotify_groups" and not os.path.exists("/proc/sys/user/" + name): continue
    with open("/proc/sys/user/" + name, "w") as f: f.write(value)
`;

const offered = (bwrap, option) => new RegExp(`^\\s+${option}\\b`, "m").test(execFileSync(bwrap, ["--help"], { encoding: "utf8", timeout: 5_000, env: { PATH: "/usr/bin:/bin" } }));

/** What stops this computer from having a space, in words its administrator can follow. Null when it has one. */
export function spaceProblem(bwrap) {
  if (process.platform !== "linux" || !spaceFilter()) return "Closed spaces need Linux on x64 or arm64.";
  if (process.getuid() === 0) return "The host runs as root. Run it as an ordinary account.";
  if (!existsSync(bwrap)) return "Bubblewrap isn't installed. Run: sudo apt install bubblewrap";
  for (const file of ["/usr/bin/python3", "/bin/bash"]) if (!existsSync(file)) return `${file} is missing. An administrator runs: sudo apt install ${file.split("/").at(-1)}`;
  try {
    execFileSync(bwrap, ["--unshare-user", "--unshare-net", "--ro-bind", "/", "/", "/bin/true"], { timeout: 10_000, stdio: ["ignore", "ignore", "pipe"], env: { PATH: "/usr/bin:/bin" } });
    return null;
  } catch (error) {
    const said = String(error.stderr ?? "").split("\n")[0].slice(0, 200);
    let restricted = false;
    try { restricted = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1"; } catch { /* no such switch */ }
    if (restricted) return `AppArmor doesn't let Bubblewrap make a space here. An administrator runs: ` +
      `"sudo apt install apparmor-profiles" and "sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/ && sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict".`;
    return `Bubblewrap couldn't make a space (${said || "without a word"}). This account must be allowed to create user namespaces.`;
  }
}

/** Removes what somebody in a space made, however deep it is and whatever rights it has. */
export function removeFolder(path) {
  if (!existsSync(path)) return;
  spawnSync("/bin/chmod", ["-R", "u+rwX", "--", path], { stdio: "ignore", timeout: 120_000 });
  spawnSync("/bin/rm", ["-rf", "--one-file-system", "--", path], { stdio: "ignore", timeout: 300_000 });
  if (existsSync(path)) throw Error("A space's folder couldn't be removed.");
}

/**
 * `folder`: private to this person and workspace, on the disk whose use is counted. `tools`: folders the administrator named, read-only.
 * `group`: where its processes are counted and ended. `door`: the socket of its one way out.
 */
export async function openSpace({ bwrap, folder, checkout, tools = [], group, door, onOutput = () => {} }) {
  const home = join(folder, "home"), temp = join(folder, "tmp"), made = join(folder, "made");
  removeFolder(temp);
  for (const path of [home, temp, made]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const uid = process.getuid(), gid = process.getgid();
  const file = (name, text) => { const path = join(made, name); writeFileSync(path, text, { mode: 0o600 }); return ["--ro-bind", path, "/etc/" + name]; };
  const proxy = `http://127.0.0.1:${PORT}`, env = {
    PATH: [...tools.map(path => join(path, "bin")), "/usr/local/bin", "/usr/bin", "/bin"].join(":"), HOME: "/home/user", USER: "user", LOGNAME: "user", SHELL: "/bin/bash", LANG: "C.UTF-8", TERM: "xterm-256color",
    HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1", NODE_USE_ENV_PROXY: "1",
  };
  const args = ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--unshare-cgroup-try", "--hostname", "space",
    "--cap-drop", "ALL", "--seccomp", "3", ...(offered(bwrap, "--disable-userns") ? ["--disable-userns"] : []), "--block-fd", "4", "--info-fd", "5",
    "--die-with-parent", "--new-session", "--clearenv", ...Object.entries(env).flatMap(([name, value]) => ["--setenv", name, value]),
    "--ro-bind", "/usr", "/usr", ...["bin", "sbin", "lib", "lib64"].flatMap(name => existsSync("/usr/" + name) ? ["--symlink", "usr/" + name, "/" + name] : []),
    "--proc", "/proc",
    // They name the keys of the account.
    ...["/proc/keys", "/proc/key-users"].flatMap(path => existsSync(path) ? ["--ro-bind", "/dev/null", path] : []), "--dev", "/dev", "--dir", "/etc", ...FROM_ETC.flatMap(name => ["--ro-bind-try", "/etc/" + name, "/etc/" + name]),
    ...file("passwd", `root:x:0:0:root:/root:/usr/sbin/nologin\nuser:x:${uid}:${gid}:user:/home/user:/bin/bash\n`), ...file("group", `root:x:0:\nuser:x:${gid}:\n`),
    ...file("hosts", "127.0.0.1 localhost space\n::1 localhost\n"), ...file("nsswitch.conf", "passwd: files\ngroup: files\nhosts: files\n"),
    "--bind", home, "/home/user", "--bind", temp, "/tmp", "--bind", checkout, "/workspace",
    // Whatever Git knows of this workspace lies outside, and nothing can take its place.
    ...(existsSync(join(checkout, ".git")) ? ["--ro-bind", "/dev/null", "/workspace/.git"] : []),
    ...tools.flatMap(path => ["--ro-bind", path, path]), "--ro-bind", door, "/run/door.sock", "--ro-bind", join(HERE, "inside.py"), "/run/inside.py", "--chdir", "/workspace"];
  const [program, ...prefix] = group.prefix;
  // What waits to be told to the account's programs is counted for all of them together, so a space gets a small part.
  // With 1, and only then, the kernel starts no program for a crash, which would run outside.
  // Its settings travel in a pipe: the process list would show this computer's folders to whoever is inside.
  const child = spawn(program, [...prefix, "/usr/bin/prlimit", "--sigpending=2048:2048", "--core=1:1", "--", bwrap, "--args", "7", "/usr/bin/python3", "-I", "-S", "/run/inside.py", "6", String(PORT)], {
    cwd: folder, env: { PATH: "/usr/bin:/bin", ...(process.env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "" }) },
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"] });
  let said = "", next = 0, ready;
  const [, , errors, filter, block, info, control, settings] = child.stdio, waiting = new Map();
  for (const stream of [filter, block, info, control, settings]) stream.on("error", () => {});
  settings.end(args.join("\0") + "\0");
  errors.on("data", data => { said = (said + data).slice(-2_000); });
  const ended = new Promise(done => child.once("close", code => { for (const wait of waiting.values()) wait.done({ code: null, out: wait.out }); waiting.clear(); done(code); }));
  const started = new Promise((done, fail) => { ready = done; void ended.then(() => fail(Error("The space ended before it was ready: " + said.trim().slice(0, 300)))); child.once("error", fail); });
  started.catch(() => {});
  filter.end(spaceFilter());
  const hear = line => {
    let word;
    try { word = JSON.parse(line); } catch { return; }
    if (!word || typeof word !== "object") return;
    if (word.ready) return ready();
    const wait = waiting.get(word.id);
    if (!wait) return;
    if (typeof word.out === "string") { const text = Buffer.from(word.out, "base64").toString(); wait.out = (wait.out + text).slice(-200_000); onOutput(text); }
    if (Number.isInteger(word.exit)) { waiting.delete(word.id); wait.done({ code: word.exit, out: wait.out }); }
  };
  let rest = Buffer.alloc(0);
  control.on("data", data => {
    let at = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, at)) {
      hear(Buffer.concat([rest, data.subarray(at, end)]).toString());
      rest = Buffer.alloc(0);
      at = end + 1;
    }
    rest = Buffer.concat([rest, data.subarray(at)]);
    if (rest.length > LONGEST) { control.destroy(); kill(group.path); }
  });
  const pid = await Promise.race([started.then(() => null), new Promise(done => { let text = ""; info.on("data", data => { text += data; const found = /"child-pid": (\d+)/.exec(text); if (found) done(Number(found[1])); }); })]);
  execFileSync("/usr/bin/python3", ["-I", "-S", "-c", LOWER, String(pid)], { timeout: 10_000 });
  block.end("1");
  await started;
  const space = {
    folder, checkout, home, temp, group: group.path, pid, ended,
    /** Runs a program to its end. `stop` ends it earlier. */
    start(argv, { cwd, env } = {}) {
      const id = String(++next);
      let done;
      const over = new Promise(resolve => { done = resolve; });
      waiting.set(id, { out: "", done });
      control.write(JSON.stringify({ id, argv, cwd, env }) + "\n");
      return { over, get out() { return waiting.get(id)?.out ?? ""; }, stop: () => control.write(JSON.stringify({ stop: id }) + "\n") };
    },
    async run(script, { timeout = 60_000, ...options } = {}) {
      const job = space.start(["/bin/bash", "-c", script], options), late = setTimeout(() => job.stop(), timeout);
      try { return await job.over; } finally { clearTimeout(late); }
    },
    /** Every process of it at once, however it was started. The kernel can need seconds to take back what one of them held. */
    async end() {
      kill(space.group);
      child.kill("SIGKILL");
      await ended;
      for (let look = 0; alive(space.group) && look < 600; look++) await new Promise(done => setTimeout(done, 50));
      return !alive(space.group);
    },
  };
  return space;
}

