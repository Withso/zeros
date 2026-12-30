import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listensOnMac, PortListeners, portSystem, readOnMac, type PortSystem } from "../port-listeners";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const folder = () => { const made = realpathSync(mkdtempSync(join(tmpdir(), "zpl-"))); cleanups.push(() => rmSync(made, { recursive: true, force: true })); return made; };
const SERVER = "const s=require('net').createServer().listen({port:+process.env.AT||0,host:process.env.ON,reusePort:!!process.env.SHARED},()=>console.log(s.address().port))";

/** A server of its own, as somebody's `pnpm dev` is. */
async function serve(on: string, { program = process.execPath, args = ["-e", SERVER], at = 0, shared = false } = {}): Promise<{ port: number; pid: number; end(): Promise<void> }> {
  const child: ChildProcess = spawn(program, args, { env: { PATH: process.env.PATH, ON: on, AT: String(at), ...(shared && { SHARED: "1" }) }, stdio: ["ignore", "pipe", "inherit"] });
  const over = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const end = async () => { child.kill("SIGKILL"); await over; };
  cleanups.push(end);
  const port = await new Promise<number>((resolve, reject) => { child.stdout!.once("data", (line: Buffer) => resolve(Number(line))); child.once("error", reject); child.once("exit", () => reject(new Error("the server ended"))); });
  return { port, pid: child.pid!, end };
}

/** The longest that nothing else had a turn while something went on, in the time that this thread really worked: a busy computer doesn't count. */
async function holdsUp<T>(what: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const worked = () => { const { user, system } = (process as unknown as { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage(); return (user + system) / 1_000; };
  let longest = 0, last = worked(), over = false;
  const turn = () => { const now = worked(); longest = Math.max(longest, now - last); last = now; if (!over) setImmediate(turn); };
  setImmediate(turn);
  const result = await what();
  await new Promise(resolve => setImmediate(resolve));
  over = true;
  return { result, ms: longest };
}
/** A program of somebody's with many files open, or many ports, that also has a server. It says where, and how many it got. `hides`: shows nobody what it holds. */
async function crowded(cwd: string, { files = 0, ports = 0, first = false, hides = false, as = "/usr/bin/python3" }) {
  const child = spawn("/usr/bin/python3", ["-I", "-c", `
import ctypes, os, resource, socket, sys, time
if ${hides ? "True" : "False"}: ctypes.CDLL(None).prctl(4, 0)
hard = resource.getrlimit(resource.RLIMIT_NOFILE)[1]
resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
def serve():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(); return s
early = serve() if ${first ? "True" : "False"} else None
many = min(${files}, hard - 100)
for at in range(many): os.dup(0)
keep = []
for at in range(min(${ports}, hard - 100)):
    s = socket.socket()
    # Somebody may have one of them already.
    try: s.bind(("127.9.%d.1" % (at // 20000), 20000 + at % 20000)); s.listen(1); keep.append(s)
    except OSError: s.close()
server = early or serve()
print(server.getsockname()[1], many + len(keep), flush=True)
time.sleep(600)
`], { cwd, argv0: as, stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => child.kill("SIGKILL"));
  const [port, many] = (await new Promise<string>((resolve, reject) => { child.stdout.once("data", (line: Buffer) => resolve(String(line))); child.once("exit", () => reject(new Error("the program ended"))); })).split(" ").map(Number);
  return { port: port!, many: many! };
}

// A Windows computer offers no pages yet.
describe.runIf(process.platform === "linux" || process.platform === "darwin")("who listens on a port of this computer", () => {
  it("says on which loopback somebody's own server answers", async () => {
    const ports = new PortListeners(), owner = async (port: number) => [(await ports.look(port, 4))?.owner, (await ports.look(port, 6))?.owner];
    const [four, six, all, wild] = await Promise.all(["127.0.0.1", "::1", "::", "0.0.0.0"].map(on => serve(on)));
    expect(await owner(four!.port)).toEqual(["theirs", undefined]);
    expect(await owner(six!.port)).toEqual([undefined, "theirs"]);
    expect(await owner(all!.port)).toEqual(["theirs", "theirs"]);
    expect(await owner(wild!.port)).toEqual(["theirs", undefined]);
    await four!.end();
    expect(await owner(four!.port)).toEqual([undefined, undefined]);
  }, 30_000);

  it("knows a server again, and another one on the same port as another", async () => {
    const ports = new PortListeners(), first = await serve("127.0.0.1");
    const look = await ports.look(first.port, 4);
    expect(ports.known(first.port, 4)).toEqual(look);
    expect(await ports.look(first.port, 4)).toEqual(look);
    await first.end();
    await serve("127.0.0.1", { at: first.port });
    const next = await ports.look(first.port, 4);
    expect([next?.owner, next?.id === look?.id]).toEqual(["theirs", false]);
  }, 30_000);

  it("tells two programs apart that share a port on 127.0.0.1 and ::1", async () => {
    const ports = new PortListeners(), theirs = await serve("127.0.0.1"), own = createServer();
    cleanups.push(() => own.close());
    await new Promise<void>((resolve, reject) => own.once("error", reject).listen(theirs.port, "::1", resolve));
    expect([(await ports.look(theirs.port, 4))?.owner, (await ports.look(theirs.port, 6))?.owner]).toEqual(["theirs", "zeros"]);
  }, 30_000);

  it("knows Zeros in every form in which it runs", async () => {
    const dir = folder(), ports = new PortListeners();
    const own = createServer().listen(0, "127.0.0.1");
    cleanups.push(() => own.close());
    await vi.waitFor(() => expect(own.address()).toBeTruthy());
    expect((await ports.look((own.address() as AddressInfo).port, 4))?.owner).toBe("zeros");
    const script = join(dir, "build-7", "zeros.cjs");
    mkdirSync(dirname(script)); writeFileSync(script, SERVER);
    // Node reads the script behind the link, and shows the name it was started under.
    const app = join(dir, "Zeros Alpha.app", "Contents", "MacOS", "Zeros Alpha"), engine = join(dir, "zeros-engine-aarch64-apple-darwin");
    mkdirSync(dirname(app), { recursive: true }); symlinkSync(process.execPath, app); symlinkSync(process.execPath, engine);
    for (const how of [{ args: [script, "host", "run"] }, { program: app }, { program: engine }]) {
      const { port } = await serve("127.0.0.1", how);
      expect((await ports.look(port, 4))?.owner, JSON.stringify(how)).toBe("zeros");
    }
    // Somebody's own server that only has such a name in what it is given.
    const theirs = await serve("127.0.0.1", { args: ["-e", SERVER, join(dir, "Zeros.app", "Contents", "notes"), "zeros-engine"] });
    expect((await ports.look(theirs.port, 4))?.owner).toBe("theirs");
  }, 30_000);

  it("doesn't take somebody's own cli.ts for Zeros' own, which runs from its repository", async () => {
    const dir = folder(), ports = new PortListeners();
    for (const [script, owner] of [["shop/src/cli.ts", "theirs"], ["desktop/src/cli.ts", "theirs"], ["zeros/apps/desktop/src/cli.ts", "zeros"]] as const) {
      const at = join(dir, script);
      mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, SERVER);
      const { port } = await serve("127.0.0.1", { args: ["--no-warnings", "--experimental-strip-types", at, "serve", "--port", "3000"] });
      expect((await ports.look(port, 4))?.owner, script).toBe(owner);
    }
  }, 30_000);

  // A listener of another account takes a computer where a test may become one, as GitHub's Linux is.
  it.runIf(process.platform === "linux" && process.getuid!() !== 0 && spawnSync("sudo", ["-n", "true"]).status === 0)("opens another account's own server, also beside its Zeros", async () => {
    const dir = folder(), ports = new PortListeners(), script = join(dir, "zeros.cjs"), mine = `process.stdin.resume().on('end',()=>process.exit());${SERVER}`;
    writeFileSync(script, mine); chmodSync(dir, 0o755);
    /** Ends with its input, since nobody else may end it. */
    const other = async (args: string[], account: string[] = []) => {
      const child = spawn("sudo", ["-n", ...account, "env", "ON=127.0.0.1", process.execPath, ...args], { stdio: ["pipe", "pipe", "inherit"] }), over = new Promise<void>(resolve => child.once("exit", () => resolve()));
      cleanups.push(() => { child.stdin.end(); return over; });
      return { port: await new Promise<number>(resolve => child.stdout.once("data", (line: Buffer) => resolve(Number(line)))) };
    };
    const owner = async (port: number) => (await ports.look(port, 4))?.owner;
    const page = await other(["-e", mine]);
    expect(await owner(page.port)).toBe("theirs");
    // An account that runs nothing but Zeros: no guess.
    const alone = ["setpriv", "--reuid=54321", "--regid=54321", "--clear-groups"], zeros = await other([script, "host", "run"], alone);
    expect(await owner(zeros.port)).toBe("zeros");
    // A container's port is held by one of root's many programs, and Zeros may be another.
    await other([script, "host", "run"]);
    expect(await owner((await other(["-e", mine])).port)).toBe("theirs");
  }, 30_000);
});

/** In this folder, something ends while Node lists it, right before this name. Node looks at it again, which throws, and what else it had read with it is lost. */
function endsWhileListed(where: string, before: string) {
  const real = fs.opendirSync, GONE = "999999999";
  fs.opendirSync = ((path: string, options: { bufferSize: number }) => {
    if (path !== where) return real(path, options);
    const names = readdirSync(path);
    names.splice(names.indexOf(before), 0, GONE);
    let ready: string[] = [];
    return {
      readSync() {
        if (!ready.length) {
          const piece = names.splice(0, options.bufferSize), gone = piece.indexOf(GONE);
          ready = gone < 0 ? piece : piece.slice(0, gone);
          if (gone >= 0) throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT", syscall: "lstat", path: join(path, GONE) });
        }
        return ready.length ? { name: ready.shift()! } : null;
      },
      closeSync() {},
    };
  }) as unknown as typeof real;
  syncBuiltinESMExports();
  const over = () => { fs.opendirSync = real; syncBuiltinESMExports(); };
  cleanups.push(over);
  return over;
}

describe.runIf(process.platform === "linux")("a program that ends, or a file that closes, while they are listed", () => {
  it("doesn't hide whose a port is, nor what a workspace runs", async () => {
    const cwd = folder(), child = spawn(process.execPath, ["-e", SERVER], { cwd, env: { ON: "127.0.0.1" }, stdio: ["ignore", "pipe", "inherit"] }), pid = String(child.pid);
    cleanups.push(() => child.kill("SIGKILL"));
    const port = await new Promise<number>(resolve => child.stdout.once("data", (line: Buffer) => resolve(Number(line))));
    const own = createServer();
    cleanups.push(() => own.close());
    await new Promise<void>(resolve => own.listen(0, "127.0.0.1", resolve));
    for (const [where, before] of [["/proc", pid], [`/proc/${pid}/fd`, "0"], ["/proc", String(process.pid)], [`/proc/${process.pid}/fd`, "0"]] as const) {
      const over = endsWhileListed(where, before);
      expect([where, (await new PortListeners().look(port, 4))?.owner, (await new PortListeners().look((own.address() as AddressInfo).port, 4))?.owner, (await portSystem()!.inside(cwd)).map(row => row.port)]).toEqual([where, "theirs", "zeros", [port]]);
      over();
    }
  }, 30_000);

  it("still says no when a folder can't be listed at all", async () => {
    const { port } = await serve("127.0.0.1"), real = fs.opendirSync;
    cleanups.push(() => { fs.opendirSync = real; syncBuiltinESMExports(); });
    fs.opendirSync = (() => { throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE", syscall: "opendir" }); }) as unknown as typeof real;
    syncBuiltinESMExports();
    expect((await new PortListeners().look(port, 4))?.owner).toBe("unknown");
  }, 30_000);
});

/** What the system answers for some of what is read, until it's over. `listed`: the programs it shows, if not all. */
function answers(error: (what: string, path: string) => string | false | undefined, listed?: readonly number[]) {
  const { opendirSync, openSync, readSync, readFileSync, readlinkSync } = fs, real = { opendirSync, openSync, readSync, readFileSync, readlinkSync }, opened = new Map<number, string>(), asks = <T extends unknown[], R>(what: keyof typeof real, now: (...args: T) => R) => {
    (fs as unknown as Record<string, unknown>)[what] = (...args: T) => {
      const path = what === "readSync" ? opened.get(args[0] as number) ?? "" : String(args[0]), code = path.startsWith("/proc") && error(what, path);
      if (code) throw Object.assign(new Error(code), { code, syscall: what, path });
      return now(...args);
    };
  };
  asks("opendirSync", (path: string, options: { bufferSize: number }) => {
    if (path !== "/proc" || !listed) return real.opendirSync(path, options);
    const names = listed.map(String);
    return { readSync: () => { const name = names.shift(); return name ? { name } : null; }, closeSync() {} };
  });
  asks("openSync", (path: string, flags: string) => { const file = real.openSync(path, flags); opened.set(file, path); return file; });
  for (const what of ["readSync", "readFileSync", "readlinkSync"] as const) asks(what, real[what] as (...args: unknown[]) => unknown);
  syncBuiltinESMExports();
  const over = () => { Object.assign(fs, real); syncBuiltinESMExports(); };
  cleanups.push(over);
  return over;
}

describe.runIf(process.platform === "linux")("a look at which something goes wrong, as without a file handle left", () => {
  it("never takes Zeros for somebody else, and remembers nothing of it", async () => {
    const engine = join(folder(), "zeros-engine-linux-x64"), own = createServer();
    symlinkSync(process.execPath, engine);
    cleanups.push(() => own.close());
    await new Promise<void>(resolve => own.listen(0, "127.0.0.1", resolve));
    // Whoever hides would be the only one left who may hold the port.
    const stranger = await serve("127.0.0.1"), zeros = await serve("127.0.0.1", { program: engine });
    const beside = await serve("0.0.0.0", { shared: true }), wide = await serve("::", { program: engine, at: beside.port, shared: true });
    const hides = (what: string, path: string) => path.startsWith(`/proc/${stranger.pid}/`) && /^(?:opendir|readlink)Sync$/.test(what) && "EACCES";
    const port = (own.address() as AddressInfo).port, me = `/proc/${process.pid}`, engines = `/proc/${zeros.pid}`;
    for (const [at, no, fails] of [
      [port, "unknown", [`opendirSync ${me}/fd`, `readFileSync ${me}/status`]], [port, "unknown", [`readlinkSync ${me}/fd/`]], [port, "unknown", [`readlinkSync ${me}/ns/net`, `readFileSync ${me}/status`]],
      [zeros.port, "unknown", [`opendirSync ${engines}/fd`, `readFileSync ${engines}/status`]], [zeros.port, "unknown", [`readlinkSync ${engines}/fd/`]], [zeros.port, "unknown", [`readFileSync ${engines}/cmdline`]],
      [wide.port, "failed", ["openSync /proc/self/net/tcp6"]], [wide.port, "failed", ["readSync /proc/self/net/tcp6"]],
    ] as const) for (const code of ["EMFILE", "ENFILE", "ENOMEM"]) {
      const ports = new PortListeners(), owner = () => ports.look(at, 4).then(look => look?.owner, () => "failed");
      const over = answers((what, path) => fails.some(one => `${what} ${path}`.startsWith(one)) ? code : hides(what, path));
      expect.soft([fails, code, await owner(), ports.known(at, 4)?.owner === "theirs"]).toEqual([fails, code, no, false]);
      over();
      expect.soft([fails, code, await owner()]).toEqual([fails, code, "zeros"]);
    }
  }, 60_000);

  it("doesn't list a workspace as if its servers weren't there", async () => {
    const cwd = folder(), child = spawn(process.execPath, ["-e", SERVER], { cwd, env: { ON: "127.0.0.1" }, stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => child.kill("SIGKILL"));
    const port = await new Promise<number>(resolve => child.stdout.once("data", (line: Buffer) => resolve(Number(line))));
    const over = answers((what, path) => what === "opendirSync" && path === `/proc/${child.pid}/fd` && "EMFILE");
    await expect(portSystem()!.inside(cwd)).rejects.toThrow("EMFILE");
    over();
    expect((await portSystem()!.inside(cwd)).map(row => row.port)).toEqual([port]);
  }, 30_000);

  it("takes only a program that refuses for one that hides, not one that has ended", async () => {
    const own = createServer(), { pid } = await serve("127.0.0.1"), owner = async (code: string) => {
      const over = answers((what, path) => path.startsWith(`/proc/${pid}/ns`) ? code : what === "readlinkSync" && path.startsWith(`/proc/${process.pid}/fd/`) && "ENOENT", [process.pid, pid]);
      try { return (await new PortListeners().look((own.address() as AddressInfo).port, 4))?.owner; } finally { over(); }
    };
    cleanups.push(() => own.close());
    await new Promise<void>(resolve => own.listen(0, "127.0.0.1", resolve));
    // Its parent hasn't heard of its end yet, so it is still listed, with its account.
    expect([await owner("EACCES"), await owner("ENOENT")]).toEqual(["theirs", "unknown"]);
  }, 30_000);

  it("isn't stopped by a path that is longer than the system says, nor by what ends beside it", async () => {
    const { port, pid } = await serve("127.0.0.1"), said: Record<string, string> = { cwd: "ENAMETOOLONG", "fd/0": "ENAMETOOLONG", "fd/1": "ESRCH", "fd/2": "ENOENT" };
    answers((what, path) => what === "readlinkSync" && said[path.replace(`/proc/${pid}/`, "")]);
    expect((await new PortListeners().look(port, 4))?.owner).toBe("theirs");
    expect(await portSystem()!.inside(folder())).toEqual([]);
  }, 30_000);
});

describe.runIf(process.platform === "linux" && existsSync("/usr/bin/python3"))("a computer with very many open files and ports", () => {
  it("lets everything else through while it looks, however many there are", async () => {
    const dir = folder(), ports = new PortListeners(), { port, many } = await crowded(dir, { files: 500_000 });
    // Whose limit is lower can't have as many.
    expect(many).toBeGreaterThan(50_000);
    const theirs = await serve("127.0.0.1"), owner = await holdsUp(() => ports.look(theirs.port, 4)), list = await holdsUp(() => portSystem()!.inside(dir).catch(() => []));
    expect([owner.result?.owner, list.result.some(row => row.port === port)]).toEqual(["theirs", false]);
    expect(owner.ms).toBeLessThan(50);
    expect(list.ms).toBeLessThan(50);
    // Its own server is where no look comes to in time.
    expect((await ports.look(port, 4))?.owner).toBe("unknown");
  }, 60_000);

  it("finds the server of a program that opened its many files later", async () => {
    const dir = folder(), { port } = await crowded(dir, { files: 100_000, first: true });
    expect((await new PortListeners().look(port, 4))?.owner).toBe("theirs");
    expect((await portSystem()!.inside(dir)).map(row => row.port)).toEqual([port]);
  }, 60_000);

  it("tells nobody to go on while Zeros, or whoever it didn't look at to the end, may hold the port", async () => {
    const dir = folder(), files = 10_100, owner = async (port: number) => (await new PortListeners().look(port, 4))?.owner;
    // It would be taken for the one that has the port, as nobody else shows that he has.
    await crowded(dir, { hides: true });
    const own = await serve("127.0.0.1"), late = await crowded(dir, { files });
    expect([await owner(own.port), await owner(late.port)]).toEqual(["theirs", "unknown"]);
    // It may hold any of them too, as programs can share one.
    const zeros = await crowded(dir, { files, as: "/opt/zeros/zeros-engine" });
    expect([await owner(zeros.port), await owner(own.port)]).toEqual(["unknown", "unknown"]);
  }, 60_000);

  it("lets everything else through while it reads very many ports", async () => {
    const dir = folder(), ports = new PortListeners(), { port, many } = await crowded(dir, { ports: 49_000, first: true });
    expect(many).toBeGreaterThan(20_000);
    const owner = await holdsUp(() => ports.look(port, 4)), list = await holdsUp(() => portSystem()!.inside(dir));
    expect([owner.result?.owner, list.result.some(row => row.port === port)]).toEqual(["theirs", true]);
    expect(owner.ms).toBeLessThan(50);
    expect(list.ms).toBeLessThan(50);
  }, 60_000);
});

it("lets everything else through while it reads what a Mac says of very many ports", async () => {
  const said = `p100\ncnode\n${Array.from({ length: 49_000 }, (_, at) => `f${at}\ntIPv4\nd0x${at}\nn127.0.0.1:${at + 1_024}\n`).join("")}`, { result, ms } = await holdsUp(() => readOnMac(said));
  expect(result).toEqual(listensOnMac(said));
  expect(ms).toBeLessThan(50);
});

it("looks once for everybody who asks before it begins, and never answers with an earlier look", async () => {
  let looks = 0, listening = [{ id: "a", port: 5173, families: [4 as const] }];
  const system: PortSystem = { inside: async () => [], look: async () => { looks++; const now = listening; await new Promise(resolve => setTimeout(resolve, 20)); return now; }, owner: async () => "theirs" };
  const ports = new PortListeners(system);
  const first = ports.look(5173, 4), same = ports.look(3000, 4);
  await new Promise(resolve => setTimeout(resolve, 5));
  // The first look has begun, so this one can't say what listens from now on.
  listening = [{ id: "b", port: 5173, families: [4] }];
  const later = ports.look(5173, 4);
  expect([(await first)?.id, await same, (await later)?.id, looks]).toEqual(["a", null, "b", 2]);
});

it("takes several at one port for the worst of them, and asks again about one it couldn't tell", async () => {
  const owners: Record<string, "theirs" | "zeros" | "unknown"> = { a: "theirs", b: "unknown", c: "zeros" };
  let listening = [{ id: "a", port: 1, families: [4 as const] }, { id: "b", port: 1, families: [4 as const] }];
  const ports = new PortListeners({ inside: async () => [], look: async () => listening, owner: async ({ id }) => owners[id]! });
  expect((await ports.look(1, 4))?.owner).toBe("unknown");
  owners.b = "theirs";
  expect((await ports.look(1, 4))?.owner).toBe("theirs");
  listening = [...listening, { id: "c", port: 1, families: [4] }];
  expect((await ports.look(1, 4))?.owner).toBe("zeros");
});

it("says which of several takes a connection: one with that address before one with every address", async () => {
  let listening = listensOnMac(["p100", "f3", "tIPv6", "d1", "n*:3000", "p200", "f3", "tIPv4", "d2", "n*:3000", "p300", "f3", "tIPv4", "d3", "n127.0.0.1:3000", ""].join("\n"));
  const ports = new PortListeners({ inside: async () => [], look: async () => listening, owner: async () => "theirs" }), takers = async (family: 4 | 6) => (await ports.look(3000, family))?.takers;
  expect([await takers(4), await takers(6), ports.known(3000, 4)?.takers]).toEqual([["300:3:3"], ["100:3:1"], ["300:3:3"]]);
  listening = listening.slice(0, 2);
  expect([await takers(4), await takers(6)]).toEqual([["200:3:2"], ["100:3:1"]]);
  listening = [...listening.slice(1), { ...listening[1]!, id: "other" }];
  expect([await takers(4), await takers(6)]).toEqual([["200:3:2", "other"], undefined]);
});

// Linux gives all of them to whichever began first.
it.runIf(process.platform === "linux")("names both of `::` and `::ffff:0.0.0.0` as taking a connection to 127.0.0.1", async () => {
  for (const [first, second] of [["::", "::ffff:0.0.0.0"], ["::ffff:0.0.0.0", "::"]] as const) {
    const { port, end } = await serve(first, { shared: true });
    await serve(second, { shared: true, at: port });
    expect([(await new PortListeners().look(port, 4))?.takers.length, (await new PortListeners().look(port, 6))?.takers.length], first).toEqual([2, 1]);
    await end();
    expect((await new PortListeners().look(port, 4))?.takers.length, `without ${first}`).toBe(1);
  }
}, 30_000);

it("lets nobody wait for a guess it made before", async () => {
  let asked = 0, owner: "guess" | "zeros" = "guess";
  const ports = new PortListeners({ look: async () => [{ id: "a", port: 1, families: [4] }], owner: async () => { asked++; return owner; }, inside: async () => [] });
  expect((await Promise.all([ports.look(1, 4), ports.look(1, 4)])).map(look => look?.owner)).toEqual(["theirs", "theirs"]);
  expect([asked, ports.known(1, 4)]).toEqual([1, null]);
  owner = "zeros";
  expect((await ports.look(1, 4))?.owner).toBe("zeros");
});

it("reads what a Mac says of its listeners", () => {
  const said = ["p412", "cnode", "f23", "tIPv4", "d0x1a2b", "n127.0.0.1:5173", "f24", "tIPv6", "d0x1a2c", "n[::1]:5173", "p500", "f9", "tIPv6", "d0x9", "n*:3000", "f10", "tIPv4", "d0xa", "n192.168.1.4:3001",
    "f11", "tIPv4", "d0xb", "n*:8080", "f12", "tIPv6", "d0xc", "n[fe80::1]:9000", ""].join("\n");
  expect(listensOnMac(said)).toEqual([
    { id: "412:23:0x1a2b", pid: 412, program: "node", port: 5173, families: [4] },
    { id: "412:24:0x1a2c", pid: 412, program: "node", port: 5173, families: [6] },
    { id: "500:9:0x9", pid: 500, port: 3000, families: [4, 6], wide: 2 },
    { id: "500:11:0xb", pid: 500, port: 8080, families: [4], wide: 1 },
  ]);
});
