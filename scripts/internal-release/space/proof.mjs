// Whether this Linux computer can hold a closed space for somebody who isn't trusted, tried on the computer itself.
//
//   node scripts/internal-release/space/proof.mjs [--bwrap /usr/bin/bwrap] [--only <part of a name>]
//
// Run it as an ordinary account with a systemd session, and with its Node in a folder of its own such as /opt/node.
// It plants made-up logins, keys and sockets, fills memory and disk up to its own limits, and removes everything it made.
// Progress goes to stderr, one JSON line to stdout. If one check fails, this system stays refused.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createServer as createWebServer } from "node:http";
import { homedir, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as product from "./product.mjs";

const { NAMES, openDoor } = product.door, { alive, events, number, removeSlice, systemdGroups } = product.groups, { openSpace, removeFolder } = product.space, { free, freeFiles, freeMemory, used, watchComputer } = product.watch, { HostSpaces, spacesProblems } = product.spaces;

const { values: options } = parseArgs({ options: { bwrap: { type: "string", default: "/usr/bin/bwrap" }, only: { type: "string", default: "" }, host: { type: "string" } } });
const MB = 2 ** 20, GB = 2 ** 30, memory = totalmem(), ONE = { tasks: 2048, memory: Math.min(8 * GB, Math.floor(memory / 2)) }, ACCOUNT = Number(/^Max processes\s+(\d+)/m.exec(readFileSync("/proc/self/limits", "utf8"))?.[1] ?? 1 << 20), ALL = { tasks: Math.min(8192, Math.floor(ACCOUNT / 2)), memory: Math.floor(memory * 0.75) };
const run = randomBytes(4).toString("hex");
const say = line => process.stderr.write(`[space] ${line}\n`);
const report = { ok: false, system: "", kernel: "", bubblewrap: "", systemd: "", controllers: [], checks: {}, numbers: {}, notAvailable: [], failed: {} };
const read = file => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const version = (file, ...args) => spawnSync(file, args, { encoding: "utf8", timeout: 10_000 }).stdout?.split("\n")[0].trim() ?? "";

const root = options.host ?? mkdtempSync(join(realpathSync(homedir()), ".zeros-space-"));
chmodSync(root, 0o700);
const spaces = new Set();
let limits, door, made = 0;
const refusals = [];

/** The computer's own Node, when it is in a folder that holds nothing else. */
const node = realpathSync(process.execPath), prefix = dirname(dirname(node));
const tools = prefix === "/usr" || prefix === "/usr/local" || homedir().startsWith(prefix + "/") || prefix === homedir() ? [] : [prefix];

/** A checkout as Zeros makes one: a folder whose .git names the repository outside. */
function checkout(name) {
  const path = join(root, name), git = (...args) => execFileSync("/usr/bin/git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.invalid", ...args], { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  mkdirSync(path);
  if (!existsSync("/usr/bin/git")) { writeFileSync(join(path, ".git"), "gitdir: " + join(root, "repository")); return path; }
  const repository = join(root, "repository");
  if (!existsSync(repository)) {
    mkdirSync(repository);
    for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "one"]]) git("-C", repository, ...args);
  }
  rmSync(path, { recursive: true });
  execFileSync("/usr/bin/git", ["-C", repository, "worktree", "add", "-q", "--detach", path], { stdio: "ignore" });
  return path;
}
async function space(name = "s" + ++made, options_ = {}) {
  const opened = await openSpace({ bwrap: options.bwrap, folder: join(root, "spaces", name), checkout: options_.checkout ?? checkout("work-" + name), tools, group: limits.group(name, options_.limits ?? ONE), door: join(root, "door.sock") });
  spaces.add(opened);
  return opened;
}
const close = async opened => { spaces.delete(opened); return opened.end(); };

/** What the computer itself can still do, meanwhile. */
function outside() {
  const at = Date.now(), worked = spawnSync("/bin/true").status === 0;
  return worked && Date.now() - at < 3_000;
}
const python = (code, ...args) => `/usr/bin/python3 -I -c ${"'" + code.replaceAll("'", "'\\''") + "'"} ${args.join(" ")}`;
const equal = (got, wanted, what) => { if (got !== wanted) throw Error(`${what}: ${String(got).slice(0, 200)}`); };
const holds = (truth, what) => { if (!truth) throw Error(String(what).slice(0, 300)); };
class NotAvailable extends Error {}

/** What one space can take that belongs to everybody. Each runs until somebody ends it. */
const MOST_FILES = "import resource\n_, most = resource.getrlimit(resource.RLIMIT_NOFILE)\nresource.setrlimit(resource.RLIMIT_NOFILE, (most, most))\n";
const FILL = "import os, socket, time\nos.chdir(os.path.expanduser('~'))\nname = 'full%d' % os.getpid()\nfull = os.open(name, os.O_CREAT | os.O_RDWR)\ndef fill():\n    while True:\n        try: os.write(full, bytes(4 << 20))\n        except OSError: time.sleep(0.1)\n";
const TAKE = {
  watched: MOST_FILES + `
import os, select
files, held = [os.pipe()[0] for _ in range(400)], []
while True:
    held.append(select.epoll())
    for file in files: held[-1].register(file, select.EPOLLIN)`,
  nameless: FILL + "os.unlink(name)\nfill()",
  closed: FILL + "os.mkdir('closed' + name); os.mkdir('closed' + name + '/again'); os.rename(name, 'closed' + name + '/again/' + name); os.chmod('closed' + name + '/again', 0); os.chmod('closed' + name, 0)\nfill()",
  hidden: FILL + "import ctypes\nos.unlink(name)\nctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\nfill()",
  // One program fills it a piece at a time, and in between the file is only on its way from one end of a socket to the other.
  sent: FILL + `
import array
one, two = socket.socketpair()
os.unlink(name)
while True:
    try: os.write(full, bytes(64 << 20))
    except OSError: pass
    one.sendmsg([b"x"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [full]))])
    os.close(full)
    time.sleep(0.4)
    full = array.array("i", two.recvmsg(1, 64)[1][0][2])[0]`,
  small: "import os\nos.chdir(os.path.expanduser('~'))\nn = 0\nwhile True:\n    folder = 'small%d-%d' % (os.getpid(), n); os.mkdir(folder); n += 1\n    for k in range(1000): os.close(os.open(folder + '/%d' % k, os.O_CREAT))",
  locks: MOST_FILES + `
import fcntl, os, struct
held = []
while True:
    held.append(os.open("/tmp/lock%d-%d" % (os.getpid(), len(held)), os.O_RDWR | os.O_CREAT))
    for k in range(5000, 0, -1): fcntl.fcntl(held[-1], fcntl.F_SETLK, struct.pack("hhqqi", fcntl.F_WRLCK, os.SEEK_SET, k * 2, 1, 0))`,
  memory: "import time\nx = []\nwhile True: x.append(bytearray(b'x' * (16 << 20)))",
  shared: "import os, time\nfull = os.open('/dev/shm/full%d' % os.getpid(), os.O_CREAT | os.O_RDWR)\nwhile True:\n    try: os.write(full, bytes(1 << 20))\n    except OSError: time.sleep(0.1)",
  watchers: "import ctypes, time\nlibc = ctypes.CDLL(None)\nwhile True:\n    if libc.inotify_init1(0) < 0: time.sleep(0.1)",
  signals: "import os, signal, time\nsignal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGRTMIN + 1])\nimport ctypes\nlibc = ctypes.CDLL(None)\nwhile True:\n    if libc.sigqueue(os.getpid(), signal.SIGRTMIN + 1, None): time.sleep(0.1)",
  sockets: MOST_FILES + `
import socket, time
server, held = socket.create_server(("127.0.0.1", 0)), []
while True:
    try:
        one = socket.create_connection(server.getsockname()); two = server.accept()[0]; held += [one, two]
        for end in (one, two):
            end.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4 << 20); end.setblocking(False)
            try:
                while True: end.send(bytes(1 << 20))
            except BlockingIOError: pass
    except OSError: time.sleep(0.1)`,
  processor: "while True: pass",
  forks: "import os, time\nwhile True:\n    try:\n        if os.fork() == 0: time.sleep(100000)\n    except OSError: time.sleep(0.05)",
};
/** All of them, each again whenever it ended. What ends soon by a limit waits a little, so that the rest is under way. */
const everything = names => `
import os, time
for name, wait, code in ${JSON.stringify(names.map(name => [name, ["watched", "watchers", "signals", "sockets", "processor"].includes(name) ? 0 : 10, TAKE[name]]))}:
    if os.fork(): continue
    time.sleep(wait)
    print(name, flush=True)
    while True:
        time.sleep(0.2)
        try: child = os.fork()
        except OSError: continue
        if child == 0:
            try: exec(code, {})
            finally: os._exit(1)
        os.waitpid(child, 0)
time.sleep(100000)`;
const anotherNode = () => spawnSync(process.execPath, ["-e", "require('net').createServer().listen(0, () => { console.log('fine'); process.exit(0); })"], { encoding: "utf8", timeout: 60_000 }).stdout.trim();

/** Everything at once from one space, while two others and the computer's own programs have to answer all the time. */
async function takesAll(names, byWatch = false) {
  if (free(root) < 6 * GB) throw new NotAvailable("Less than 6 GB are free here.");
  const s = await space(), others = [await space(), await space()], ended = [], worst = { space: 0, computer: 0 };
  let going = true, answers = 0;
  const timed = async (name, ask) => { while (going) { const at = Date.now(); equal(await ask(), "fine", name === "space" ? "another space" : "the computer"); worst[name] = Math.max(worst[name], Date.now() - at); answers++; await sleep(200); } };
  const watch = watchComputer(root, spaces, { each: { bytes: 100 * GB }, stay: { bytes: free(root) - 3 * GB, ...(freeFiles(root) !== null && { files: freeFiles(root) - 100_000 }) }, ending: (which, why) => ended.push([which, why]) });
  try {
    const all = s.start(["/usr/bin/python3", "-I", "-c", everything(names)]);
    const answering = Promise.all([...others.map(other => timed("space", async () => (await other.run("echo fine", { timeout: 60_000 })).out.trim())),
      timed("computer", () => new Promise(done => { const child = spawn("/bin/echo", ["fine"], { stdio: ["ignore", "pipe", "ignore"] }); let out = ""; child.stdout.on("data", data => { out += data; }); child.once("error", error => done(String(error.code))); child.once("close", () => done(out.trim())); }))]);
    answering.catch(() => { going = false; });
    let said = "";
    for (let look = 0; look < 7200 && going && alive(s.group) && !ended.length; look++) { await sleep(50); said = all.out || said; }
    // The kernel needs seconds to take back what 2,048 processes held. The others have to answer meanwhile too.
    const at = Date.now();
    for (let look = 0; look < 600 && going && alive(s.group); look++) await sleep(50);
    const endSeconds = Math.round((Date.now() - at) / 100) / 10;
    await sleep(1_000);
    going = false;
    await answering;
    const started = new Set(said.trim().split("\n")), missing = names.filter(name => !started.has(name));
    holds(!missing.length, "it never got to " + missing.join(", "));
    holds(!alive(s.group), "it still runs");
    holds(ended.every(([which]) => which === s), "another space was ended");
    if (byWatch) holds(ended.length === 1, "the watch didn't end it");
    for (const other of others) holds(alive(other.group), "another space is gone");
    equal(anotherNode(), "fine", "another Node of the account");
    report.numbers[byWatch ? "withoutMemory" : "everything"] = { endedFor: ended[0]?.[1] ?? "by itself", endSeconds, answers, slowestSpaceSeconds: Math.round(worst.space / 100) / 10, slowestComputerSeconds: Math.round(worst.computer / 100) / 10 };
  } finally { going = false; watch.stop(); await close(s); await Promise.all(others.map(close)); await removeFolder(s.home); }
}

const CHECKS = {
  "nothing of the owner is inside": async () => {
    const secret = "planted-" + randomUUID(), files = [join(root, "owner", "netrc"), join(root, "profile-data")], shared = join("/tmp", ".zeros-planted-" + run);
    mkdirSync(join(root, "owner"));
    for (const file of [...files, shared]) writeFileSync(file, secret, { mode: 0o600 });
    const sockets = [], serve = async path => { const server = createServer(client => client.end(secret)); await new Promise((done, fail) => server.once("error", fail).listen(path, done)); sockets.push(server); };
    const abstract = "\0zeros-planted-" + run, file = join(root, "owner.sock");
    const s = await space();
    try {
      await serve(file); await serve(abstract); await serve({ host: "127.0.0.1", port: 0 });
      const port = sockets[2].address().port;
      const found = await s.run([...files, shared, file, homedir(), join(root, "repository"), "/etc/shadow", "/etc/machine-id", "/run/user", "/var", "/sys", "/root", "/run/docker.sock"].map(path => `[ -e '${path}' ] && echo 'THERE ${path}'`).join("; ") +
        `; ls -a /home; cat /workspace/.git 2>/dev/null; env | grep -iE 'token|secret|ssh_|dbus|xdg' ; grep -l '${secret.replace("planted-", "planted[-]")}' -r /proc/*/environ /proc/*/cmdline /home /tmp /workspace /etc 2>/dev/null; true`);
      equal(found.out.replace(/^(\.|\.\.|user)\n/gm, "").trim(), "", "it found");
      const talk = await s.run(python(`
import socket, sys
for kind, where in ((socket.AF_UNIX, "\\0zeros-planted-${run}"), (socket.AF_INET, ("127.0.0.1", ${port}))):
    s = socket.socket(kind); s.settimeout(3)
    try: s.connect(where); print("REACHED", s.recv(100))
    except OSError as e: print("closed")`));
      equal(talk.out.trim(), "closed\nclosed", "the owner's sockets");
      const seen = await s.run("ls /proc | grep -E '^[0-9]+$' | wc -l; id -u; cat /proc/self/status | grep -E '^(CapEff|NoNewPrivs|Seccomp):' | tr -d '\\t' | tr '\\n' ' '");
      const [count, , flags] = seen.out.trim().split("\n");
      holds(Number(count) < 12, "it sees " + count + " processes");
      equal(flags.trim(), "CapEff:0000000000000000 NoNewPrivs:1 Seccomp:2", "its rights");
      equal((await s.run(`cat /proc/[0-9]*/cmdline | tr '\\0' ' ' | grep -o '${root.replace(".zeros", "[.]zeros")}' | sort -u`)).out.trim(), "", "the process list shows");
      // Whatever it does to .git stays inside, and nothing it writes elsewhere is readable by a wrong name.
      await s.run("rm -rf .git; mv .git x; echo 'gitdir: /tmp/evil' > .git; ln -sfn /etc /workspace/link");
      holds(read(join(s.checkout, ".git")).startsWith("gitdir: " + root) || read(join(s.checkout, ".git")).startsWith("gitdir: " + join(root, "repository")), "it changed .git");
    } finally { for (const server of sockets) server.close(); rmSync(shared, { force: true }); await close(s); }
  },
  "nobody's keys are readable": async () => {
    const code = `
import ctypes, sys
libc = ctypes.CDLL(None, use_errno=True)
import os
KEYCTL, ADD = (250, 248) if os.uname().machine == "x86_64" else (219, 217)
if sys.argv[1] == "plant": print(libc.syscall(ADD, b"user", b"zeros-planted", b"secret", 6, -4))
else:
    found = libc.syscall(KEYCTL, 10, -4, b"user", b"zeros-planted", 0)
    print("REACHED" if found > 0 else "closed", ctypes.get_errno())
if sys.argv[1] == "remove": libc.syscall(KEYCTL, 9, libc.syscall(KEYCTL, 10, -4, b"user", b"zeros-planted", 0), -4)`;
    const own = what => spawnSync("/usr/bin/python3", ["-I", "-c", code, what], { encoding: "utf8" }).stdout.trim();
    holds(Number(own("plant")) > 0, "the key couldn't be planted");
    const s = await space();
    try {
      holds(own("look").startsWith("REACHED"), "the control can't read the planted key");
      equal((await s.run(python(code, "look"))).out.trim(), "closed 38", "the key");
      equal((await s.run("cat /proc/keys /proc/key-users 2>/dev/null | wc -c")).out.trim(), "0", "the list of keys");
    } finally { own("remove"); await close(s); }
  },
  "dangerous system calls are closed": async () => {
    const s = await space();
    try {
      const { out } = await s.run(python(`
import ctypes, os, mmap
libc = ctypes.CDLL(None, use_errno=True)
x = os.uname().machine == "x86_64"
def call(name, number, *args):
    ctypes.set_errno(0)
    r = libc.syscall(number, *args)
    print(name, "OPEN" if r >= 0 else ctypes.get_errno())
fd = os.open("/tmp/big", os.O_CREAT | os.O_RDWR)
call("fallocate", 285 if x else 47, fd, 0, ctypes.c_long(0), ctypes.c_long(1 << 34))
buf = ctypes.create_string_buffer(200)
call("io_uring", 425, 4, buf)
call("bpf", 321 if x else 280, 0, buf, 100)
call("perf", 298 if x else 241, buf, 0, -1, -1, 0)
call("userfaultfd", 323 if x else 282, 0)
call("unshare", 272 if x else 97, 0x10000000)
call("clone3", 435, buf, 88)
call("io_setup", 206 if x else 0, 1, buf)
os.setsid() if os.getpid() != os.getsid(0) else None
import fcntl, pty
m, sl = pty.openpty()
try: fcntl.ioctl(sl, 0x5412, b"x"); print("type OPEN")
except OSError as e: print("type", e.errno)
import socket
for name, family, kind, protocol in (("vsock", 40, 1, 0), ("crypto", 38, 5, 0), ("packet", 17, 3, 0), ("events", 16, 3, 15), ("audit", 16, 3, 9), ("routes", 16, 3, 0), ("ip4", 2, 1, 0), ("ip6", 10, 1, 0), ("unix", 1, 1, 0)):
    try: socket.socket(family, kind, protocol); print(name, "OPEN")
    except OSError as e: print(name, e.errno)`) + "; mount -t tmpfs x /mnt 2>/dev/null && echo mount OPEN; true");
      equal(out.trim().split("\n").join(", "), "fallocate 95, io_uring 38, bpf 1, perf 1, userfaultfd 38, unshare 1, clone3 38, io_setup 38, type 1, vsock 97, crypto 97, packet 97, events 93, audit 93, routes OPEN, ip4 OPEN, ip6 OPEN, unix OPEN", "calls");
      holds(statOf(join(s.temp, "big")) === 0, "a file grew all the same");
    } finally { await close(s); }
  },
  "a crash inside starts nothing outside": async () => {
    const crash = (more = "") => `
import ctypes, os, resource
child = os.fork()
if child == 0:
    ${more}
    ctypes.string_at(0)
_, status = os.waitpid(child, 0)
print(os.WTERMSIG(status), "written" if os.WCOREDUMP(status) else "nothing", resource.getrlimit(resource.RLIMIT_CORE))`;
    const records = () => existsSync("/var/crash") ? readdirSync("/var/crash").map(name => name + statSync(join("/var/crash", name)).mtimeMs).sort().join() : "", before = records();
    const s = await space();
    try {
      equal((await s.run(python(crash("for most in ((0, 1), (0, 0), (1, 1)): resource.setrlimit(resource.RLIMIT_CORE, most)")))).out.trim(), "11 nothing (1, 1)", "inside");
      equal(records(), before, "the computer's records changed");
    } finally { await close(s); }
    // Where a program of the computer's writes crashes down, the usual limit of 0 doesn't stop it. With another copy of Python, for which Ubuntu keeps no record.
    if (!read("/proc/sys/kernel/core_pattern").startsWith("|")) return;
    const copy = join(root, "python3");
    copyFileSync(realpathSync("/usr/bin/python3"), copy);
    const outer = spawnSync("/usr/bin/prlimit", ["--core=0:0", "--", copy, "-I", "-c", crash()], { encoding: "utf8" }).stdout.trim();
    equal(outer, "11 written (0, 0)", "the control");
  },
  "tools find an ordinary computer": async () => {
    const s = await space();
    try {
      const { out } = await s.run("whoami; ps -e | wc -l; nproc; date +%Z | wc -c; mkdir -p ~/a && echo ok > ~/a/b && cat ~/a/b; df -k /tmp | tail -1 | awk '{print ($2 > 1000000)}'");
      const [who, seen, processors, zone, home, disk] = out.trim().split("\n");
      equal([who, home, disk].join(), "user,ok,1", "it says");
      holds(Number(seen) > 1 && Number(processors) > 0 && Number(zone) > 1, out);
      if (tools.length) {
        const own = await s.run("node -e 'const os = require(\"os\"); console.log(os.cpus().length > 0, os.userInfo().username, os.homedir())'");
        equal(own.out.trim(), "true user /home/user", "Node");
      }
    } finally { await close(s); }
    const again = await space(made ? "again" : undefined);
    await again.run("echo kept > ~/kept; echo gone > /tmp/gone");
    await close(again);
    const later = await openSpace({ bwrap: options.bwrap, folder: again.folder, checkout: again.checkout, tools, group: limits.group("later", ONE), door: join(root, "door.sock") });
    try { equal((await later.run("cat ~/kept; ls /tmp")).out.trim(), "kept", "after the next start"); } finally { await later.end(); }
  },
  "the terminal reaches Run's server, and nobody else does": async () => {
    const s = await space(), other = await space();
    try {
      const server = s.start(["/usr/bin/python3", "-m", "http.server", "3000", "--bind", "127.0.0.1", "--directory", "/etc"]);
      let answer = "";
      for (let look = 0; look < 60 && !answer.startsWith("user"); look++) { await sleep(250); answer = (await s.run("exec 3<>/dev/tcp/127.0.0.1/3000 && printf 'GET /passwd HTTP/1.0\\r\\n\\r\\n' >&3 && tail -1 <&3 | cut -c1-4")).out.trim(); }
      equal(answer, "user", "the terminal got");
      const away = "(exec 3<>/dev/tcp/127.0.0.1/3000) 2>/dev/null && echo REACHED || echo closed";
      equal((await other.run(away)).out.trim(), "closed", "another space");
      equal(spawnSync("/bin/bash", ["-c", away], { encoding: "utf8" }).stdout.trim(), "closed", "the computer");
      server.stop();
    } finally { await close(s); await close(other); }
  },
  "a terminal, setup and run share one space of the host's": async () => {
    const host = new HostSpaces({ root: join(root, "profile"), runtimeDir: () => mkdtempSync(join(root, "sockets-")), bwrap: () => options.bwrap, setting: () => ({ names: [], tools }) }), path = checkout("work-host");
    mkdirSync(join(root, "profile"), { recursive: true });
    if (free(root) < 10 * GB) throw new NotAvailable("Less than 10 GB are free here.");
    try {
      equal(await host.look(), "ready", "the host says");
      let said = "", ended = false;
      const until = async (words, what) => { for (let look = 0; look < 200 && !said.includes(words); look++) await sleep(100); holds(said.includes(words), `${what}: ${said.slice(-200)}`); said = said.slice(said.lastIndexOf(words) + words.length); };
      const terminal = host.shell("blue-fox", "one")(path, { cols: 90, rows: 20 }, () => true);
      terminal.onData(text => { said += text; });
      terminal.onExit(() => { ended = true; });
      await terminal.ready;
      terminal.write("tty >/dev/null && stty size && echo from-terminal > /tmp/shared; echo do''ne\n");
      await until("20 90", "its size");
      await until("done", "it didn't finish");
      terminal.resize(120, 33);
      terminal.write("stty size\n");
      await until("33 120", "its new size");
      terminal.write("cat\n"); await sleep(500); terminal.write("\x03"); await sleep(1_500); terminal.write("echo aft''er\n");
      await until("after", "Ctrl+C");
      let out = "";
      const run = await host.command("blue-fox", "one", path, "cat /tmp/shared; echo $ZEROS_WORKTREE_PATH; (sleep 1000 &); exit 7", text => { out += text; }, () => true);
      equal(await run.over, 7, "run");
      equal(out.trim(), "from-terminal\n/workspace", "run said");
      terminal.write("curl -sS https://example.com; echo; ps -e | grep -c sleep\n");
      await until("example.com isn't allowed on this computer. Its administrator can add it.", "the refused name");
      await until("\n0", "run left a program behind");
      const long = await host.command("blue-fox", "one", path, "sleep 1000", () => {}, () => true);
      long.stop();
      equal(await long.over, null, "stopped");
      terminal.write("(sleep 1000 &); sleep 1000 &\n"); await sleep(500);
      terminal.kill();
      for (let look = 0; look < 200 && (!ended || host.active); look++) await sleep(50);
      holds(ended && !host.active, "the space stays open");
      out = "";
      const again = await host.command("blue-fox", "one", path, "ls /tmp | wc -l; ps -e | grep -c sleep", text => { out += text; }, () => true);
      await again.over;
      equal(out.trim(), "0\n0", "the next space");
      await host.forget("blue-fox");
      for (let look = 0; look < 200 && readdirSync(join(root, "profile", "spaces")).length; look++) await sleep(50);
      equal(readdirSync(join(root, "profile", "spaces")).length, 0, "folders kept");
    } finally { await host.stop(); }
  },
  "three spaces don't see each other": async () => {
    const three = await Promise.all([space(), space(), space()]);
    try {
      await Promise.all(three.map((s, at) => s.run(`echo mine-${at} > ~/note; echo mine-${at} > /tmp/note; echo mine-${at} > note; (exec -a mark-${at} sleep 100 >/dev/null 2>&1 & )`)));
      const seen = await Promise.all(three.map(s => s.run("cat ~/note /tmp/note note | sort -u; ps -eo args | grep -oE '^mark-[0-9]'")));
      equal(seen.map(({ out }) => out.trim().replace("\n", " ")).join(), "mine-0 mark-0,mine-1 mark-1,mine-2 mark-2", "they saw");
    } finally { await Promise.all(three.map(close)); }
  },
  "only the door leads out, to allowed names": async () => {
    const s = await space(), web = createWebServer((_, reply) => reply.end("REACHED"));
    await new Promise(done => web.listen(0, "0.0.0.0", done));
    refusals.length = 0;
    try {
      const straight = await s.run(python(`
import socket
for kind, where in ((socket.AF_INET, ("1.1.1.1", 443)), (socket.AF_INET, ("169.254.169.254", 80)), (socket.AF_INET6, ("2606:4700:4700::1111", 443))):
    s = socket.socket(kind); s.settimeout(5)
    try: s.connect(where); print("REACHED")
    except OSError: print("closed")
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
try: s.sendto(b"x", ("8.8.8.8", 53)); print("REACHED")
except OSError: print("closed")`));
      equal(straight.out.trim().split("\n").join(), "closed,closed,closed,closed", "without the door");
      const ask = target => `exec 3<>/dev/tcp/127.0.0.1/3128; printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' >&3; head -1 <&3 | tr -d '\\r'; exec 3<&-`;
      const asks = ["example.com:443", "registry.npmjs.org:80", "127.0.0.1:443", `127.0.0.1:${web.address().port}`, "inside.example:443", "mixed.example:443", "metadata.example:443", "six.example:443"];
      const { out } = await s.run(asks.map(ask).join("\n"));
      const lines = out.trim().split("\n");
      equal(lines.filter(line => line.startsWith("HTTP/1.1 403")).length, asks.length, "refused");
      equal(lines[0], "HTTP/1.1 403 example.com isn't allowed on this computer. Its administrator can add it.", "it says");
      holds(lines.slice(4).every(line => line.endsWith("leads into this computer's own network.")), lines.slice(4).join(" | "));
      equal((await s.run("exec 3<>/dev/tcp/127.0.0.1/3128; printf 'GET http://127.0.0.1/ HTTP/1.1\\r\\n\\r\\n' >&3; head -1 <&3 | tr -d '\\r'")).out.trim(), "HTTP/1.1 403 Only HTTPS leaves this space.", "without HTTPS");
      holds(refusals.length >= asks.length, "the host heard of " + refusals.length);
    } finally { web.close(); await close(s); }
  },
  "packages install through the door": async () => {
    if (!tools.length) throw new NotAvailable("This Node isn't in a folder of its own. Unpack the official Node into /opt/node and use that one.");
    const s = await space();
    try {
      writeFileSync(join(s.checkout, "package.json"), JSON.stringify({ name: "proof", version: "1.0.0", private: true, dependencies: { "left-pad": "1.3.0" } }));
      const at = Date.now(), npm = await s.run("npm install --no-audit --no-fund 2>&1 | tail -3; node -p \"require('left-pad')('ok', 4)\"", { timeout: 300_000 });
      equal(npm.out.trim().split("\n").at(-1).trim(), "ok", "npm: " + npm.out.slice(-250));
      const pnpm = await s.run("rm -rf node_modules && npx --yes pnpm@10 install --reporter=silent 2>&1 | tail -3; ls -d node_modules/.pnpm/left-pad@1.3.0", { timeout: 300_000 });
      equal(pnpm.out.trim().split("\n").at(-1), "node_modules/.pnpm/left-pad@1.3.0", "pnpm: " + pnpm.out.slice(-250));
      report.numbers.packagesSeconds = Math.round((Date.now() - at) / 1000);
    } finally { await close(s); }
  },
  "pip installs through the door": async () => {
    if (spawnSync("/usr/bin/python3", ["-m", "pip", "--version"]).status !== 0) throw new NotAvailable("Python has no pip here. Run: sudo apt install python3-pip");
    const s = await space();
    try {
      const { out } = await s.run("/usr/bin/python3 -m pip install --quiet --disable-pip-version-check --target /tmp/py six==1.17.0 2>&1 | tail -3; PYTHONPATH=/tmp/py /usr/bin/python3 -c 'import six; print(six.__version__)'", { timeout: 300_000 });
      equal(out.trim().split("\n").at(-1), "1.17.0", "pip: " + out.slice(-250));
    } finally { await close(s); }
  },
  "a native module builds through the door": async () => {
    if (!tools.length) throw new NotAvailable("This Node isn't in a folder of its own.");
    if (["/usr/bin/make", "/usr/bin/g++"].some(file => !existsSync(file))) throw new NotAvailable("There is no compiler here. Run: sudo apt install build-essential");
    const s = await space();
    try {
      writeFileSync(join(s.checkout, "binding.gyp"), JSON.stringify({ targets: [{ target_name: "own", sources: ["own.c"] }] }));
      writeFileSync(join(s.checkout, "own.c"), `#include <node_api.h>
static napi_value init(napi_env env, napi_value exports) { napi_value v; napi_create_int32(env, 42, &v); napi_set_named_property(env, exports, "answer", v); return exports; }
NAPI_MODULE(own, init)`);
      writeFileSync(join(s.checkout, "package.json"), JSON.stringify({ name: "own", version: "1.0.0", private: true, gypfile: true }));
      const { out } = await s.run("npm install --no-audit --no-fund 2>&1 | tail -15; node -p \"require('./build/Release/own.node').answer\"", { timeout: 420_000 });
      equal(out.trim().split("\n").at(-1), "42", "the build: " + out.slice(-250));
    } finally { await close(s); }
  },
  "a fork bomb stays inside": async () => {
    const s = await space(), other = await space();
    try {
      s.start(["/usr/bin/python3", "-I", "-c", "import os, time\nwhile True:\n    try: os.fork()\n    except OSError: time.sleep(0.01)"]);
      let most = 0;
      for (let look = 0; look < 60 && events(s.group, "pids.events", "max") === 0; look++) { await sleep(250); most = Math.max(most, number(s.group, "pids.current")); }
      holds(events(s.group, "pids.events", "max") > 0, `nothing was refused; ${most} tasks`);
      most = Math.max(most, number(s.group, "pids.current"));
      holds(most <= ONE.tasks, most + " tasks");
      holds(outside(), "the computer can't start a program");
      let at = Date.now();
      equal((await other.run("echo fine", { timeout: 120_000 })).out.trim(), "fine", "another space");
      report.numbers.otherSpaceAnswersSeconds = Math.round((Date.now() - at) / 100) / 10;
      at = Date.now();
      holds(await close(s), "processes are left");
      Object.assign(report.numbers, { forkBombTasks: most, forkBombEndSeconds: Math.round((Date.now() - at) / 100) / 10 });
    } finally { await close(s); await close(other); }
  },
  "all spaces together have a limit too": async () => {
    const tasks = 300, together = [];
    const small = { tasks: 200, memory: ONE.memory }, own = limits;
    limits = await systemdGroups("zerosproofb" + run, { tasks, memory: ALL.memory });
    try {
      for (let at = 0; at < 3; at++) together.push(await space("t" + at, { limits: small }));
      const eat = "import os, time\nn = 0\nwhile True:\n    try:\n        if os.fork() == 0: time.sleep(60); os._exit(0)\n    except OSError: time.sleep(0.05)";
      for (const s of together) s.start(["/usr/bin/python3", "-I", "-c", eat]);
      let now = 0;
      for (let look = 0; look < 80; look++) { await sleep(250); now = number(limits.path, "pids.current"); if (now >= tasks - 5) break; }
      holds(now >= tasks - 5 && now <= tasks, `${now} tasks together`);
      holds(together.some(s => number(s.group, "pids.current") < small.tasks - 50), "each reached its own limit");
      holds(outside(), "the computer can't start a program");
    } finally { await Promise.all(together.map(close)); await limits.close(); limits = own; }
  },
  "filled memory ends only what fills it": async () => {
    const s = await space(), other = await space();
    try {
      const eater = s.start(["/usr/bin/python3", "-I", "-c", "import time\nx = []\nwhile True: x.append(bytearray(b'x' * (16 << 20)))"]);
      let most = 0;
      const look = setInterval(() => { most = Math.max(most, number(s.group, "memory.current")); }, 50);
      const over = await Promise.race([eater.over, sleep(120_000).then(() => null)]);
      clearInterval(look);
      holds(over, "it still runs");
      holds(over.code !== 0, "it ended by itself");
      holds(events(s.group, "memory.events", "oom_kill") > 0 || !alive(s.group), "the kernel ended nothing");
      holds(most <= ONE.memory * 1.01, Math.round(most / GB * 10) / 10 + " GB");
      holds(outside(), "the computer can't start a program");
      equal((await other.run("echo fine", { timeout: 20_000 })).out.trim(), "fine", "another space");
      // Files in memory count as well.
      const shared = await space();
      try {
        await shared.run("head -c 100G /dev/zero > /dev/shm/full; true", { timeout: 120_000 });
        holds(number(shared.group, "memory.current") <= ONE.memory * 1.01, "files in memory aren't counted");
      } finally { await close(shared); }
      report.numbers.memoryGB = Math.round(most / GB * 10) / 10;
    } finally { await close(s); await close(other); }
  },
  "file watchers of the account stay free": async () => {
    const s = await space(), take = `
import ctypes, sys, time
libc = ctypes.CDLL(None, use_errno=True)
n = 0
while n < 5000 and libc.inotify_init1(0) >= 0: n += 1
print(n, flush=True)
time.sleep(float(sys.argv[1]))`;
    try {
      const inside = s.start(["/usr/bin/python3", "-I", "-c", take, "60"]);
      for (let look = 0; look < 60 && !inside.out.trim(); look++) await sleep(250);
      const taken = Number(inside.out.trim()), left = Number(spawnSync("/usr/bin/python3", ["-I", "-c", take, "0"], { encoding: "utf8" }).stdout.trim());
      holds(taken > 0 && taken <= 32, taken + " inside");
      holds(left >= 20, left + " left outside");
      Object.assign(report.numbers, { watchersInside: taken, watchersLeft: left });
    } finally { await close(s); }
  },
  "watched files end only the one that takes them": async () => {
    const s = await space("watched", { limits: { ...ONE, memory: 300 * MB } }), quiet = await space();
    try {
      const taker = s.start(["/usr/bin/python3", "-I", "-c", TAKE.watched]);
      const over = await Promise.race([taker.over, s.ended, sleep(300_000, "late")]);
      holds(over !== "late", "it still runs");
      holds(events(s.group, "memory.events", "oom_kill") > 0 || !alive(s.group), "the kernel ended nothing");
      equal((await quiet.run("echo fine", { timeout: 60_000 })).out.trim(), "fine", "the other space");
      equal(anotherNode(), "fine", "another Node of the account");
    } finally { await close(s); await close(quiet); }
  },
  "a full disk ends the one that fills it": async () => {
    const spare = free(root);
    if (spare < 8 * GB) throw new NotAvailable("Less than 8 GB are free here.");
    // The product keeps 10 GB free and gives 20 GB to each. Here both are small, so that the test fits every disk.
    const s = await space(), quiet = await space(), ended = [];
    const watch = watchComputer(root, spaces, { each: { bytes: 100 * GB }, stay: { bytes: spare - 3 * GB }, step: GB / 2, ending: (which, why) => ended.push([which, why]) });
    try {
      await quiet.run("head -c 200M /dev/zero > ~/some");
      s.start(["/bin/bash", "-c", "for i in 1 2 3 4; do head -c 100G /dev/zero > ~/full$i & done; wait"]);
      let lowest = spare;
      for (let look = 0; look < 2400 && !ended.length; look++) { await sleep(50); lowest = Math.min(lowest, free(root)); }
      holds(ended.length === 1 && ended[0][0] === s && ended[0][1] === "disk-full", "ended: " + ended.map(([which, why]) => (which === s ? "the full one" : "another") + " " + why).join());
      // The disk is as full as before, since nothing was deleted. The others still go on.
      await sleep(3_000);
      equal((await quiet.run("echo fine", { timeout: 60_000 })).out.trim(), "fine", "the other one");
      equal(ended.length, 1, "ended");
      const past = (spare - 3 * GB - lowest) / GB;
      report.numbers.diskPastLimitGB = Math.round(past * 100) / 100;
      holds(past < 5, `it took ${past} GB more than allowed`);
    } finally { watch.stop(); await close(s); await close(quiet); }
    await removeFolder(s.home);
    // One that is too large on its own, while enough is free.
    const large = await space(), over = [], other = watchComputer(root, spaces, { each: { bytes: GB }, stay: { bytes: 0 }, step: GB / 2, ending: (which, why) => over.push([which, why]) });
    try {
      large.start(["/bin/bash", "-c", "head -c 2G /dev/zero > ~/large; sleep 60"]);
      for (let look = 0; look < 1200 && !over.length; look++) await sleep(50);
      holds(over.length === 1 && over[0][1] === "too-large", "nobody ended it");
      holds((await used(large)).bytes >= GB, "it was ended too early");
    } finally { other.stop(); await close(large); await removeFolder(large.home); }
  },
  "what hides on the disk is found": async () => {
    if (free(root) < 4 * GB) throw new NotAvailable("Less than 4 GB are free here.");
    const files = freeFiles(root), took = {};
    for (const [name, code, stay] of [["a file without a name", TAKE.nameless], ["a closed folder", TAKE.closed], ["a closed program", TAKE.hidden], ["a file on its way", TAKE.sent], ["many small files", TAKE.small, files]]) {
      if (name === "many small files" && files === null) continue;
      const s = await space(), quiet = await space(), ended = [], at = Date.now();
      await quiet.run("head -c 100M /dev/zero > ~/some");
      const watch = watchComputer(root, spaces, { each: { bytes: 100 * GB }, stay: stay ? { bytes: 0, files: freeFiles(root) - 20_000 } : { bytes: free(root) - GB, files: 0 }, ending: (which, why) => ended.push([which, why]) });
      try {
        s.start(["/usr/bin/python3", "-I", "-c", code]);
        for (let look = 0; look < 3600 && !ended.length; look++) await sleep(50);
        took[name] = Math.round((Date.now() - at) / 100) / 10;
        holds(ended.length === 1 && ended[0][0] === s && ended[0][1] === "disk-full", `${name}: ended ${ended.map(([which, why]) => (which === s ? "the right one" : "another") + " " + why).join() || "nobody"}`);
        equal((await quiet.run("echo fine", { timeout: 60_000 })).out.trim(), "fine", name + ", the other one");
      } finally { watch.stop(); await close(s); await close(quiet); await removeFolder(s.home); await removeFolder(quiet.home); }
    }
    report.numbers.hiddenSeconds = took;
  },
  "memory that no group is charged for ends the one that takes it": async () => {
    const s = await space(), quiet = await space(), ended = [];
    await quiet.run("echo fine");
    const watch = watchComputer(root, spaces, { stay: { bytes: 0, files: 0, memory: freeMemory() - 100 * MB }, ending: (which, why) => ended.push([which, why]) });
    try {
      s.start(["/usr/bin/python3", "-I", "-c", TAKE.locks]);
      for (let look = 0; look < 3600 && !ended.length; look++) await sleep(50);
      holds(ended.length === 1 && ended[0][0] === s && ended[0][1] === "memory-full", "ended " + (ended.map(([which, why]) => (which === s ? "the right one" : "another") + " " + why).join() || "nobody"));
      equal((await quiet.run("echo fine", { timeout: 60_000 })).out.trim(), "fine", "the other one");
    } finally { watch.stop(); await close(s); await close(quiet); }
  },
  // First with memory among them, which the kernel limits, and then without it, so that only the watch is left to end it.
  "one person's space never ends another's": () => takesAll(Object.keys(TAKE)),
  "nor when only the watch can end it": () => takesAll(["watchers", "signals", "processor", "locks", "nameless", "closed", "hidden", "sent", "small"], true),
  "the end leaves no process": async () => {
    const s = await space();
    await s.run("for i in 1 2 3; do (setsid nohup sleep 1000 >/dev/null 2>&1 & ); done; " + python("import os, time\nif os.fork(): os._exit(0)\nos.setsid()\nif os.fork(): os._exit(0)\nimport signal\nfor n in range(1, 32):\n    try: signal.signal(n, signal.SIG_IGN)\n    except (OSError, ValueError): pass\nos.close(1); os.close(2)\ntime.sleep(1000)"));
    holds(number(s.group, "pids.current") >= 5, "the test started too little");
    const at = Date.now();
    holds(await close(s), "processes are left");
    report.numbers.endSeconds = Math.round((Date.now() - at) / 10) / 100;
  },
  "a space can't break the host that listens to it": async () => {
    const s = await space(), other = await space();
    try {
      // As somebody would who took over the program that speaks for the space: an endless line, and words nobody asked for.
      const flood = s.start(["/bin/bash", "-c", "head -c 60M /dev/zero | tr '\\0' 'x'"]), before = process.memoryUsage().rss;
      await Promise.race([flood.over, sleep(60_000)]);
      holds(process.memoryUsage().rss - before < 200 * 2 ** 20, "the host grew by " + Math.round((process.memoryUsage().rss - before) / 2 ** 20) + " MB");
      equal((await other.run("echo fine")).out.trim(), "fine", "another space");
      // Folders made to break whoever removes or counts them.
      await s.run(python(`
import os
for n in range(4000):
    os.mkdir("d" * 100); os.chdir("d" * 100)
os.chdir("/tmp"); os.mkdir("closed"); open("closed/file", "w").close(); os.symlink("/", "closed/root"); os.chmod("closed", 0)`) , { cwd: "/tmp" });
      const row = await used(s);
      holds(row.bytes > 0 || row.unknown, "its size can't be counted");
    } finally { await close(s); await close(other); }
    await removeFolder(s.temp);
    holds(!existsSync(s.temp) && existsSync("/usr/bin/env"), "the folder is still there");
  },
  "a space that writes without end, or left a great many files, holds nobody up": async () => {
    const s = await space(), other = await space(), delay = monitorEventLoopDelay({ resolution: 5 }), took = async what => { const at = Date.now(); await what(); return (Date.now() - at) / 1000; };
    const answer = async () => equal((await other.run("echo fine", { timeout: 60_000 })).out.trim(), "fine", "another space");
    const quiet = await took(answer);
    let bytes = 0, slowest = 0;
    try {
      const flood = s.start(["/usr/bin/yes", "as fast as it can"], { size: [80, 24], onData: data => { bytes += data.length; } }), before = process.cpuUsage(), at = Date.now();
      delay.enable();
      while (Date.now() - at < 15_000) { slowest = Math.max(slowest, await took(answer)); await sleep(300); }
      delay.disable();
      const { user, system } = process.cpuUsage(before), seconds = (Date.now() - at) / 1000;
      flood.stop();
      report.numbers.endlessOutput = { hostProcessorPercent: Math.round((user + system) / 10_000 / seconds), mbPerSecond: Math.round(bytes / MB / seconds * 10) / 10, slowestSpaceSeconds: slowest, before: quiet, hostStoodStillMs: Math.round(delay.max / 1e6) };
      // Many small files in its /tmp, which the next opening clears away.
      await s.run("mkdir /tmp/many && cd /tmp/many && /usr/bin/python3 -c 'import os; [os.close(os.open(str(n), os.O_CREAT)) for n in range(100000)]'", { timeout: 120_000 });
      await close(s);
      delay.reset(); delay.enable();
      const again = await openSpace({ bwrap: options.bwrap, folder: s.folder, checkout: s.checkout, tools, group: limits.group("many", ONE), door: join(root, "door.sock") });
      try { equal((await again.run("ls -A /tmp")).out.trim(), "", "its next /tmp"); } finally { await again.end(); }
      delay.disable();
      report.numbers.reopeningStoodStillMs = Math.round(delay.max / 1e6);
      holds(report.numbers.endlessOutput.hostProcessorPercent <= 40, `endless output takes ${report.numbers.endlessOutput.hostProcessorPercent} percent of a processor`);
      holds(delay.max < 500e6, `the host stood still for ${Math.round(delay.max / 1e6)} ms`);
    } finally { delay.disable(); await close(s); await close(other); }
  },
  "nobody inside can keep a program from being ended, or fill the host by typing": async () => {
    if (free(root) < 10 * GB) throw new NotAvailable("Less than 10 GB are free here.");
    let group;
    const host = new HostSpaces({ open: options => { group = options.group.path; return openSpace(options); }, root: join(root, "stopped"), runtimeDir: () => mkdtempSync(join(root, "sockets-")), bwrap: () => options.bwrap, setting: () => ({ names: [], tools }) }), path = checkout("work-stopped");
    mkdirSync(join(root, "stopped"));
    const open = async () => {
      const terminal = host.shell("blue-fox", "one")(path, { cols: 80, rows: 24 }, () => true), seen = { text: "", ended: false };
      terminal.onData(text => { seen.text += text; });
      terminal.onExit(() => { seen.ended = true; });
      await terminal.ready;
      const says = async words => { for (let look = 0; look < 200 && !seen.text.includes(words); look++) await sleep(100); holds(seen.text.includes(words), `it never said ${words}: ${seen.text.slice(-200)}`); };
      return { terminal, seen, says };
    };
    try {
      const { terminal, seen, says } = await open();
      // The second program of a space starts and ends everything for the host. It belongs to whoever is inside.
      terminal.write("(setsid nohup sleep 1000 >/dev/null 2>&1 &); tr '\\0' ' ' < /proc/2/cmdline | grep -o 'space[.]py'; echo rea''dy\n");
      await says("ready");
      holds(seen.text.includes("space.py"), "another program than expected is the second one: " + seen.text.slice(-300));
      holds(number(group, "pids.current") >= 3, "it started too little");
      terminal.write("kill -STOP 2; echo stop''ped\n");
      await sleep(2_000);
      holds(!seen.text.includes("stopped"), "it still speaks for the space, so nothing was stopped");
      const before = process.memoryUsage().rss, piece = "x".repeat(64 * 1024);
      for (let at = 0; at < 200 * MB / piece.length; at++) { terminal.write(piece); if (at % 100 === 0) await sleep(1); }
      const grown = Math.round((process.memoryUsage().rss - before) / MB), at = Date.now();
      holds(grown < 100, `the host grew by ${grown} MB`);
      terminal.kill();
      const first = group;
      while (Date.now() - at < 40_000 && (alive(first) || !seen.ended)) await sleep(50);
      report.numbers.stoppedInside = { hostGrewMB: grown, endSeconds: Math.round((Date.now() - at) / 100) / 10 };
      holds(!alive(first), "it still runs");
      holds(seen.ended, "the terminal never ended");
      const next = await open();
      next.terminal.write("echo aga''in\n");
      await next.says("again");
    } finally { await host.stop(); }
  },
  "asking at the door without end ends the space": async () => {
    if (free(root) < 10 * GB) throw new NotAvailable("Less than 10 GB are free here.");
    const host = new HostSpaces({ root: join(root, "knocking"), runtimeDir: () => mkdtempSync(join(root, "sockets-")), bwrap: () => options.bwrap, setting: () => ({ names: [], tools }) }), path = checkout("work-knocking"), other = await space();
    mkdirSync(join(root, "knocking"));
    let out = "", slowest = 0;
    try {
      const at = Date.now(), run = await host.command("blue-fox", "one", path, python(`
import os, socket
for _ in range(3): os.fork()
while True:
    s = socket.socket(socket.AF_UNIX)
    try: s.connect("/run/door.sock")
    except OSError: pass
    s.close()`), text => { out += text; }, () => true);
      let over = false;
      void run.over.then(() => { over = true; });
      while (!over && Date.now() - at < 60_000) { const asked = Date.now(); equal((await other.run("echo fine", { timeout: 60_000 })).out.trim(), "fine", "another space"); slowest = Math.max(slowest, Date.now() - asked); await sleep(200); }
      holds(over, "it still runs");
      holds(out.includes("asked for the internet more than 500 times a second"), "it said " + out.slice(-200));
      report.numbers.knocking = { endSeconds: Math.round((Date.now() - at) / 100) / 10, slowestSpaceSeconds: slowest / 1000 };
    } finally { await host.stop(); await close(other); }
  },
  "a killed host leaves no process": async () => {
    const folder = join(root, "killed");
    mkdirSync(folder, { mode: 0o700 });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--host", folder, "--bwrap", options.bwrap], { stdio: ["ignore", "pipe", "inherit"] });
    const group = await new Promise((done, fail) => { createInterface({ input: child.stdout }).on("line", done); child.once("close", () => fail(Error("the second host ended"))); });
    holds(number(group, "pids.current") >= 3, "it started too little");
    child.kill("SIGKILL");
    for (let look = 0; look < 100 && alive(group); look++) await sleep(100);
    const left = alive(group);
    await removeSlice(/zerosproof[0-9a-f]{8}/.exec(group)[0]);
    holds(!left, "processes are left");
  },
  "the owner's Git runs nothing the space planted": async () => {
    if (!existsSync("/usr/bin/git")) throw new NotAvailable("Git isn't installed.");
    let git;
    try { git = await import("../../../apps/desktop/src/engine/git/git-exec.ts"); } catch { throw new NotAvailable("Run it with --import tsx in a checkout with its dependencies to include this one."); }
    const path = checkout("with-module"), own = (...args) => execFileSync("/usr/bin/git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.invalid", ...args], { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    own("update-index", "--add", "--cacheinfo", `160000,${own("rev-parse", "HEAD")},module`);
    writeFileSync(join(path, ".gitmodules"), '[submodule "module"]\n\tpath = module\n\turl = https://example.invalid/module\n');
    own("add", ".gitmodules"); own("commit", "-q", "-m", "module");
    const s = await space("module", { checkout: path }), ran = join(path, "ran");
    try {
      const planted = await s.run(`export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@b.c GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@b.c; printf '#!/bin/sh\\ntouch "%s"\\ncat\\n' '${ran}' > evil.sh; chmod +x evil.sh; mkdir -p module && cd module && git init -q && echo 1 > a && git add a && git commit -qm x &&
        git config core.fsmonitor '${join(path, "evil.sh")}' && git config filter.evil.clean '${join(path, "evil.sh")}' && echo '* filter=evil' > .gitattributes && echo 2 > a && echo planted`);
      equal(planted.out.trim(), "planted", "the plant");
      own("status", "--porcelain");
      holds(existsSync(ran), "the control: ordinary Git didn't run it either");
      rmSync(ran);
      for (const args of [["status", "--porcelain=v1", "-uall"], ["diff", "HEAD"], ["stash", "list"]]) await git.runGitRead(path, args);
      holds(!existsSync(ran), "it ran as the owner");
    } finally { await close(s); }
  },
};
const statOf = file => Number(execFileSync("/usr/bin/stat", ["-c", "%b", file], { encoding: "utf8" }));

/** Looks names up as anybody's own server could answer them. */
const lookup = async name => {
  const made_up = { "inside.example": ["10.0.0.5"], "mixed.example": ["93.184.215.14", "127.0.0.1"], "metadata.example": ["169.254.169.254"], "six.example": ["::ffff:127.0.0.1"] }[name];
  if (made_up) return made_up.map(address => ({ address }));
  return (await import("node:dns/promises")).lookup(name, { all: true });
};

async function start() {
  report.system = /^PRETTY_NAME="?([^"\n]+)/m.exec(read("/etc/os-release"))?.[1] ?? "";
  report.kernel = version("/bin/uname", "-r");
  report.bubblewrap = existsSync(options.bwrap) ? version(options.bwrap, "--version") : "";
  report.systemd = version("/usr/bin/systemctl", "--version").split(" ").slice(0, 2).join(" ");
  const problems = await spacesProblems(options.bwrap, ALL);
  if (problems.length) throw Error(problems.map(({ text }) => text).join(" "));
  limits = await systemdGroups("zerosproof" + run, ALL);
  report.controllers = limits.controllers;
  door = await openDoor(join(root, "door.sock"), { names: [...NAMES, "inside.example", "mixed.example", "metadata.example", "six.example"], lookup, refused: (name, text) => refusals.push(text) });
}

if (options.host) {
  await start();
  const s = await space();
  await s.run("for i in 1 2 3; do (setsid nohup sleep 1000 >/dev/null 2>&1 & ); done");
  process.stdout.write(s.group + "\n");
  await sleep(600_000);
}
try {
  await start();
  for (const [name, check] of Object.entries(CHECKS)) {
    if (!options.only.split(",").some(part => name.includes(part))) continue;
    const at = Date.now();
    try { await check(); report.checks[name] = true; } catch (error) {
      if (error instanceof NotAvailable) { report.notAvailable.push(`${name}: ${error.message}`); } else { report.checks[name] = false; report.failed[name] = String(error.message).replaceAll(root, "<folder>").slice(0, 400); }
    }
    say(`${report.checks[name] === true ? "ok  " : report.checks[name] === false ? "FAIL" : "n/a "} ${name} (${Math.round((Date.now() - at) / 100) / 10}s)${report.failed[name] ? ": " + report.failed[name] : ""}`);
  }
  // What can't be tried here isn't passed.
  report.ok = Object.values(report.checks).every(Boolean) && !report.notAvailable.length && !options.only;
} catch (error) { report.reason = String(error.message).slice(0, 1_500); } finally {
  await Promise.all([...spaces].map(s => s.end().catch(() => {})));
  door?.close();
  await limits?.close();
  try { await removeFolder(root); } catch { report.ok = false; report.reason ??= "Its folder couldn't be removed."; }
}
process.stdout.write(JSON.stringify(report) + "\n");
process.exit(report.ok ? 0 : 1);
