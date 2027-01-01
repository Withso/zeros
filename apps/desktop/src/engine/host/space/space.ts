// One closed space on Linux, for one person and one workspace: their checkout, a home folder of its own, and one door out.
// Its terminal, setup and run are programs in the same space, so that they see each other's servers.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Readable, Writable } from "node:stream";
import { spaceFilter } from "./filter";
import { alive, kill, type SpaceGroup } from "./groups";
import { INSIDE } from "./inside";
import type { Called, Pages } from "./pages";

/** Where its programs find the door. */
export const PORT = 3128;
/** The longest word a space may say at once. Whoever sends more has taken over the program that speaks for it. */
const LONGEST = 256 * 1024;
/** How long, of every so many milliseconds, the host listens to one space. What it says beyond waits, and with it whoever says it. */
const LISTEN = 10, OF = 100;
/** What somebody types waits in the host until the space takes it. More than this is lost. */
const TYPED = 8 * 2 ** 20;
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

/** The host serves everybody else meanwhile, so nothing here waits for a program in its own turn. */
const run = promisify(execFile);
const offered = async (bwrap: string, option: string) => new RegExp(`^\\s+${option}\\b`, "m").test((await run(bwrap, ["--help"], { timeout: 5_000, env: { PATH: "/usr/bin:/bin" } })).stdout);

/** `state`: one fixed word, for an app. `text`: for the administrator, with what to run. */
export interface SpaceProblem { state: string; text: string }

const PROFILE = "bwrap-userns-restrict";
const read = (file: string) => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };

/** Everything that stops this computer from having a space, so that an administrator comes only once. */
export async function spaceProblems(bwrap: string): Promise<SpaceProblem[]> {
  if (process.platform !== "linux" || !spaceFilter()) return [{ state: "not-linux", text: "Only Linux computers with an x64 or arm64 processor can hold a closed space." }];
  if (process.getuid!() === 0) return [{ state: "runs-as-root", text: "The host runs as root. Run it as an ordinary account." }];
  const found: SpaceProblem[] = [], installed = existsSync(bwrap);
  const apparmor = { state: "apparmor", text: "AppArmor doesn't let Bubblewrap make a space here. An administrator runs: " +
    `sudo apt install apparmor-profiles && sudo ln -s /usr/share/apparmor/extra-profiles/${PROFILE} /etc/apparmor.d/ && sudo apparmor_parser -r /etc/apparmor.d/${PROFILE}` };
  const restricted = read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1";
  if (!installed) found.push({ state: "bubblewrap-missing", text: "Bubblewrap isn't installed. An administrator runs: sudo apt install bubblewrap" });
  if (!existsSync("/usr/bin/python3")) found.push({ state: "python-missing", text: "Python 3 is missing. An administrator runs: sudo apt install python3" });
  if (!installed) return restricted && !existsSync("/etc/apparmor.d/" + PROFILE) ? [...found, apparmor] : found;
  try {
    await run(bwrap, ["--unshare-user", "--unshare-net", "--ro-bind", "/", "/", "/bin/true"], { timeout: 10_000, env: { PATH: "/usr/bin:/bin" } });
  } catch (error) {
    const said = String((error as { stderr?: string }).stderr ?? "").split("\n")[0]!.slice(0, 200);
    found.push(restricted ? apparmor : { state: "no-user-namespaces", text: `Bubblewrap couldn't make a space (${said || "without a word"}). This account must be allowed to create user namespaces.` });
  }
  return found;
}

const IDLE = ["-n", "19", "/usr/bin/ionice", "-c", "3"], HOURS = 3 * 60 * 60_000;

/** Removes what somebody in a space made, however deep it is, however much and whatever rights it has. It lets everything else go first. */
export async function removeFolder(path: string): Promise<void> {
  if (!existsSync(path)) return;
  await run("/usr/bin/nice", [...IDLE, "/bin/chmod", "-R", "u+rwX", "--", path], { timeout: HOURS }).catch(() => {});
  await run("/usr/bin/nice", [...IDLE, "/bin/rm", "-rf", "--one-file-system", "--", path], { timeout: HOURS }).catch(() => {});
  if (existsSync(path)) throw Error("A space's folder couldn't be removed.");
}

/** Out of the way at once, and gone some time later. What a host that ends meanwhile leaves of it, the next one finds beside it. */
export function discard(path: string, beside = dirname(path)): Promise<void> {
  const gone = join(beside, GONE + randomUUID());
  renameSync(path, gone);
  return removeFolder(gone);
}
export const GONE = ".gone-";

export interface SpaceOptions {
  bwrap: string;
  /** Private to this person and workspace, on the disk whose use is counted. */
  folder: string;
  checkout: string;
  /** Folders the administrator named, read-only. */
  tools?: readonly string[];
  /** Where its processes are counted and ended. */
  group: SpaceGroup;
  /** The socket of its one way out. */
  door: string;
  /** The way in for its pages. */
  pages?: Pages;
}
export interface JobOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Runs it in a terminal of this size. */
  size?: [cols: number, rows: number];
  /** What it leaves running ends with it. */
  whole?: boolean;
  onData?: (data: Buffer) => void;
  /** A terminal may hold back its next chunk until its reader catches up. */
  readNext?: (resume: () => void) => void;
}
export interface Job {
  over: Promise<{ code: number | null; out: string }>;
  readonly out: string;
  stop(): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
}
export type Space = Awaited<ReturnType<typeof openSpace>>;

export async function openSpace({ bwrap, folder, checkout, tools = [], group, door, pages }: SpaceOptions) {
  const home = join(folder, "home"), temp = join(folder, "tmp"), made = join(folder, "made");
  // Of the last space, and what a host that ended had no time for.
  if (existsSync(temp)) discard(temp).catch(() => {});
  if (existsSync(folder)) for (const name of readdirSync(folder)) if (name.startsWith(GONE)) removeFolder(join(folder, name)).catch(() => {});
  for (const path of [home, temp, made]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const uid = process.getuid!(), gid = process.getgid!();
  const file = (name: string, text: string) => { const path = join(made, name); writeFileSync(path, text, { mode: 0o600 }); return ["--ro-bind", path, "/etc/" + name]; };
  const proxy = `http://127.0.0.1:${PORT}`, env = {
    PATH: [...tools.map(path => join(path, "bin")), "/usr/local/bin", "/usr/bin", "/bin"].join(":"), HOME: "/home/user", USER: "user", LOGNAME: "user", SHELL: "/bin/bash", LANG: "C.UTF-8", TERM: "xterm-256color",
    HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1", NODE_USE_ENV_PROXY: "1",
  };
  const args = ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--unshare-cgroup-try", "--hostname", "space",
    "--cap-drop", "ALL", "--seccomp", "3", ...(await offered(bwrap, "--disable-userns") ? ["--disable-userns"] : []), "--block-fd", "4", "--info-fd", "5",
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
    ...tools.flatMap(path => ["--ro-bind", path, path]), "--ro-bind", door, "/run/door.sock", ...(pages ? ["--ro-bind", pages.path, "/run/pages.sock"] : []), ...file("space.py", INSIDE), "--chdir", "/workspace"];
  const [program = "", ...prefix] = group.prefix;
  // What waits to be told to the account's programs is counted for all of them together, so a space gets a small part.
  // With 1, and only then, the kernel starts no program for a crash, which would run outside.
  // Its settings travel in a pipe: the process list would show this computer's folders to whoever is inside.
  const child = spawn(program, [...prefix, "/usr/bin/prlimit", "--sigpending=2048:2048", "--core=1:1", "--", bwrap, "--args", "7", "/usr/bin/python3", "-I", "-S", "/etc/space.py", "6", String(PORT)], {
    cwd: folder, env: { PATH: "/usr/bin:/bin", ...(process.env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "" }) },
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"] });
  let said = "", next = 0, ready!: () => void;
  const [, , errors, filter, block, info, control, settings] = child.stdio as unknown as [null, null, Readable, Writable, Writable, Readable, Readable & Writable, Writable];
  const waiting = new Map<string, { out: string; onData?: (data: Buffer) => void; more?(): void; done(end: { code: number | null; out: string }): void }>();
  for (const stream of [filter, block, info, control, settings]) stream.on("error", () => {});
  settings.end(args.join("\0") + "\0");
  errors.on("data", data => { said = (said + data).slice(-2_000); });
  let over = false;
  const ended = new Promise<number | null>(done => child.once("close", code => { over = true; for (const wait of waiting.values()) wait.done({ code: null, out: wait.out }); waiting.clear(); done(code); }));
  const started = new Promise<void>((done, fail) => { ready = done; void ended.then(() => fail(Error("The space ended before it was ready: " + said.trim().slice(0, 300)))); child.once("error", fail); });
  started.catch(() => {});
  filter.end(spaceFilter()!);
  const hear = (line: string) => {
    let word: { ready?: unknown; id?: unknown; out?: unknown; exit?: unknown } | null;
    try { word = JSON.parse(line); } catch { return; }
    if (!word || typeof word !== "object") return;
    if (word.ready) return ready();
    const id = String(word.id), wait = waiting.get(id);
    if (!wait) return;
    if (typeof word.out === "string") {
      const data = Buffer.from(word.out, "base64");
      wait.out += data.toString();
      if (wait.out.length > 400_000) wait.out = wait.out.slice(-200_000);
      wait.onData?.(data);
      wait.more?.();
    }
    if (Number.isInteger(word.exit)) { waiting.delete(id); wait.done({ code: word.exit as number, out: wait.out }); }
  };
  let rest: Buffer = Buffer.alloc(0);
  let from = 0, listened = 0;
  control.on("data", (data: Buffer) => {
    const now = performance.now();
    if (now - from >= OF) { from = now; listened = 0; }
    let at = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, at)) {
      hear(Buffer.concat([rest, data.subarray(at, end)]).toString());
      rest = Buffer.alloc(0);
      at = end + 1;
    }
    rest = Buffer.concat([rest, data.subarray(at)]);
    if (rest.length > LONGEST) { control.destroy(); kill(group.path); return; }
    listened += performance.now() - now;
    if (listened >= LISTEN) { control.pause(); setTimeout(() => control.resume(), Math.max(1, from + OF - performance.now())); }
  });
  /** Every process of it at once, however it was started. The kernel can need seconds to take back what one of them held. */
  const end = async () => {
    kill(group.path);
    child.kill("SIGKILL");
    await ended;
    for (let look = 0; alive(group.path) && look < 2_400; look++) await new Promise(wait => setTimeout(wait, 50));
    return !alive(group.path);
  };
  let pid: number | null;
  try {
    pid = await Promise.race([started.then(() => null), new Promise<number>(done => { let text = ""; info.on("data", data => { text += data; const found = /"child-pid": (\d+)/.exec(text); if (found) done(Number(found[1])); }); })]);
    await run("/usr/bin/python3", ["-I", "-S", "-c", LOWER, String(pid)], { timeout: 10_000 });
    block.end("1");
    await started;
  } catch (error) {
    // What waits there would keep the name that the next one needs.
    if (child.pid) await end();
    throw said.trim() ? Error("The space ended before it was ready: " + said.trim().slice(0, 300)) : error;
  }
  const tell = (what: object) => { control.write(JSON.stringify(what) + "\n"); };
  const space = {
    folder, checkout, home, temp, group: group.path, pid, ended,
    /** A connection to one of its own ports. `asked` gets what stops the attempt, which then still ends by itself. */
    async connect(port: number, family: 4 | 6, waitMs: number, asked: (attempt: { destroy(): void }) => void = () => {}): Promise<Called> {
      if (over || !pages || control.writableLength >= TYPED) return "failed";
      return pages.call(token => {
        asked({ destroy: () => { if (!over) tell({ leave: token }); } });
        tell({ page: token, port, six: family === 6 });
      }, waitMs);
    },
    start(argv: readonly string[], { onData, readNext, ...options }: JobOptions = {}): Job {
      const id = String(++next);
      let done!: (end: { code: number | null; out: string }) => void;
      const finished = new Promise<{ code: number | null; out: string }>(resolve => { done = resolve; });
      let draining = false;
      const resume = () => {
        if (draining || !waiting.has(id)) return;
        if (control.writableLength < TYPED) return tell({ to: id, read: true });
        draining = true;
        control.once("drain", () => { draining = false; resume(); });
      };
      const more = options.size ? () => { if (readNext) readNext(resume); else resume(); } : undefined;
      if (over) done({ code: null, out: "" }); else waiting.set(id, { out: "", onData, more, done });
      tell({ id, argv, ...options });
      return {
        over: finished, get out() { return waiting.get(id)?.out ?? ""; }, stop: () => tell({ stop: id }),
        write: data => { if (control.writableLength < TYPED) tell({ to: id, typed: Buffer.from(data).toString("base64") }); },
        resize: (cols, rows) => { if (control.writableLength < TYPED) tell({ to: id, size: [cols, rows] }); },
      };
    },
    async run(script: string, { timeout = 60_000, ...options }: JobOptions & { timeout?: number } = {}) {
      const job = space.start(["/bin/bash", "-c", script], options), late = setTimeout(() => job.stop(), timeout);
      try { return await job.over; } finally { clearTimeout(late); }
    },
    end,
  };
  return space;
}

