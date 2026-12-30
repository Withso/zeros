import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortListeners, portSystem } from "../port-listeners";
import { HostPreviews } from "../previews";
import { openDoor } from "../space/door";
import { INSIDE } from "../space/inside";
import { openPages, type Called, type Pages } from "../space/pages";
import { openSpace, PORT, spaceProblems } from "../space/space";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const clean of cleanups.splice(0).reverse()) await clean(); });
const folder = () => { const made = realpathSync(mkdtempSync(join(tmpdir(), "zsp-"))); cleanups.push(() => rmSync(made, { recursive: true, force: true })); return made; };
const listen = (server: Server, port = 0, host = "127.0.0.1") => new Promise<number>((done, fail) => { server.once("error", fail).listen(port, host, () => done((server.address() as AddressInfo).port)); cleanups.push(() => server.close()); });
const posix = process.platform !== "win32", token = (letter: string) => letter.repeat(32);
/** What it says until its end, and its end. */
const hear = (socket: Called) => new Promise<string>((done, fail) => { if (typeof socket === "string") return fail(new Error(socket)); let text = ""; socket.on("data", data => { text += String(data); }).on("end", () => done(text)).on("close", () => done(`${text} cut`)); });

describe.runIf(posix)("the way into a closed space, on the host's side", () => {
  async function world() {
    const path = join(folder(), "a.in"), pages = await openPages(path);
    cleanups.push(() => pages.close());
    /** As the program inside calls, or anybody else in there. */
    const caller = (...says: string[]) => {
      const socket = connect({ path, allowHalfOpen: true }), over = new Promise<string>(done => { let text = ""; socket.on("data", data => { text += String(data); }).on("error", () => {}).on("end", () => done(text)).on("close", () => done(text)); });
      cleanups.push(() => socket.destroy());
      void (async () => { for (const text of says) { socket.write(text); await sleep(5); } })();
      return { socket, over };
    };
    return { path, pages, caller };
  }

  it("takes the call it asked for, once, and no other", async () => {
    const { pages, caller } = await world();
    let asked = "";
    const called = pages.call(name => { asked = name; }, 5_000);
    expect(asked).toMatch(/^[0-9a-f]{32}$/);
    const wrong = caller(`${token("f")}+hello`), short = caller("abc");
    short.socket.end();
    expect([await wrong.over, await short.over]).toEqual(["", ""]);
    // However it arrives. What the server said at once isn't lost.
    const right = caller(asked.slice(0, 7), asked.slice(7), "+hel"), socket = await called as Socket;
    right.socket.write("lo");
    right.socket.end();
    expect(await hear(socket)).toBe("hello");
    socket.end("and back");
    expect(await right.over).toBe("and back");
    // Whoever saw it can't use it again.
    expect(await caller(`${asked}+again`).over).toBe("");
  });

  it.each([["-", "closed"], ["?", "failed"], ["x", "failed"]])("hears %s from inside as: %s", async (said, word) => {
    const { pages, caller } = await world();
    let over!: Promise<string>;
    expect(await pages.call(name => { ({ over } = caller(name + said)); }, 5_000)).toBe(word);
    expect(await over).toBe("");
  });

  it("waits for no call longer than it was told, and takes none that comes later", async () => {
    const { pages, caller } = await world();
    let asked = "";
    expect(await pages.call(name => { asked = name; }, 30)).toBe("failed");
    expect(await caller(`${asked}+late`).over).toBe("");
  });

  it("keeps few callers that don't say whose they are, and none for long", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(() => vi.useRealTimers());
    const { pages, caller } = await world(), silent = Array.from({ length: 64 }, () => caller());
    await Promise.all(silent.map(({ socket }) => new Promise(done => socket.once("connect", done))));
    expect(await caller().over).toBe("");
    vi.advanceTimersByTime(5_000);
    await Promise.all(silent.map(({ over }) => over));
    let right!: ReturnType<typeof caller>;
    const socket = await pages.call(name => { right = caller(); right.socket.write(`${name}+`); }, 5_000) as Socket;
    vi.advanceTimersByTime(60_000);
    right.socket.end("still here");
    expect(await hear(socket)).toBe("still here");
  });

  it("closes to whoever calls unasked without end, and leaves what is open alone", async () => {
    const { pages, path, caller } = await world();
    let at = 1_000, right!: ReturnType<typeof caller>;
    const socket = await pages.call(name => { right = caller(`${name}+`); }, 5_000) as Socket;
    vi.spyOn(performance, "now").mockImplementation(() => at);
    for (let second = 0; second < 5; second++, at += 1_000)
      for (let left = 600; left > 0; left -= 50) await Promise.all(Array.from({ length: 50 }, () => new Promise<void>(done => { const client = connect(path, () => client.end("x")); client.on("close", () => done()).on("error", () => {}).resume(); })));
    expect(await pages.call(() => { throw new Error("asked"); }, 5_000)).toBe("failed");
    right.socket.end("goes on");
    expect(await hear(socket)).toBe("goes on");
  });

  it("ends with its space, for whoever waits as well", async () => {
    const { pages, path } = await world(), called = pages.call(() => {}, 60_000);
    pages.close();
    expect([await called, existsSync(path)]).toEqual(["failed", false]);
  });
});

/** The program inside, run on this computer as it is, with its own control socket. It needs no closed space for this. */
describe.runIf(posix && existsSync("/usr/bin/python3"))("the program inside a space", () => {
  async function world() {
    const at = folder(), pages: Pages = await openPages(join(at, "a.in")), port = await listen(createServer());
    cleanups.push(() => pages.close());
    await cleanups.splice(-2, 1)[0]!();
    const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", INSIDE.replace("/run/pages.sock", pages.path), "3", String(port)], { stdio: ["ignore", "inherit", "inherit", "pipe"] });
    cleanups.push(() => child.kill("SIGKILL"));
    const control = child.stdio[3] as Socket;
    await new Promise<void>(done => control.on("data", data => { if (String(data).includes("ready")) done(); }));
    const tell = (what: object) => control.write(`${JSON.stringify(what)}\n`);
    // It may still have a file more open now than when it has come to rest.
    return { child, tell, pages, dial: (to: number, six = false) => pages.call(name => tell({ page: name, port: to, six }), 8_000) };
  }

  /**
   * Until a number stays as it is for as long as fifty words of another connection take, which go the same way. So a busy
   * computer only makes this wait longer.
   */
  async function settled(dial: (port: number) => Promise<Called>, number: () => number): Promise<void> {
    const echo = await dial(await listen(createServer(socket => { socket.on("error", () => {}).pipe(socket); }))) as Socket;
    for (let words = 0, last = NaN; words < 50; words = number() === last ? words + 1 : 0, last = number())
      await new Promise(done => { echo.once("data", done); echo.write("a word"); });
    const over = new Promise(done => echo.once("close", done));
    echo.destroy();
    await over;
  }

  it("leads to a port of its own, both ways, and lets either side finish first", async () => {
    const { dial } = await world();
    const last = await listen(createServer({ allowHalfOpen: true }, socket => { let text = ""; socket.on("data", data => { text += String(data); }).on("end", () => socket.end(`<${text}>`)); }));
    const asks = await dial(last) as Socket;
    asks.end("a question");
    expect(await hear(asks)).toBe("<a question>");
    let heard = "";
    const first = await listen(createServer({ allowHalfOpen: true }, socket => { socket.end("goodbye"); socket.on("data", data => { heard += String(data); }); }));
    const told = await dial(first) as Socket;
    expect(await hear(told)).toBe("goodbye");
    told.end("one more");
    await vi.waitFor(() => expect(heard).toBe("one more"));
  });

  it("carries as much as anybody sends, and holds back who isn't heard", async () => {
    const { dial } = await world(), size = 24 * 2 ** 20;
    let written = 0;
    const port = await listen(createServer(socket => { const more = () => { while (written < size) { written += 65_536; if (!socket.write(Buffer.alloc(65_536, 7))) return void socket.once("drain", more); } socket.end(); }; more(); socket.on("error", () => {}); }));
    const socket = await dial(port) as Socket;
    await settled(dial, () => written);
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(size);
    let read = 0;
    for await (const bytes of socket) { read += (bytes as Buffer).length; expect((bytes as Buffer).every(byte => byte === 7)).toBe(true); }
    expect(read).toBe(size);
  }, 30_000);

  it("ends the server's side as soon as the host gives one up, and the host's when the server is gone", async () => {
    const { dial } = await world(), open = new Set<Socket>();
    const port = await listen(createServer({ allowHalfOpen: true }, socket => { open.add(socket); socket.on("error", () => {}).on("close", () => open.delete(socket)).on("end", () => socket.end()).resume(); }));
    const given = await dial(port) as Socket;
    await vi.waitFor(() => expect(open.size).toBe(1));
    given.destroy();
    await vi.waitFor(() => expect(open.size).toBe(0));
    const cut = await dial(port) as Socket;
    await vi.waitFor(() => expect(open.size).toBe(1));
    for (const socket of open) socket.resetAndDestroy();
    expect(await hear(cut)).toBe("");
  });

  it.runIf(process.platform === "linux")("keeps nothing of one that was given up, though its server never notices", async () => {
    const { child, dial } = await world(), files = () => readdirSync(`/proc/${child.pid}/fd`).length;
    const port = await listen(createServer({ allowHalfOpen: true }, socket => { socket.on("error", () => {}).resume(); cleanups.push(() => socket.destroy()); }));
    const before = files(), given = await dial(port) as Socket;
    expect(files()).toBeGreaterThan(before);
    given.destroy();
    await vi.waitFor(() => expect(files()).toBeLessThanOrEqual(before));
  });

  it.runIf(process.platform === "linux")("keeps nothing of an upload that was given up, though its server never reads", async () => {
    const { child, dial } = await world(), files = () => readdirSync(`/proc/${child.pid}/fd`).length, threads = () => readdirSync(`/proc/${child.pid}/task`).length;
    const port = await listen(createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => { socket.on("error", () => {}); cleanups.push(() => socket.destroy()); }));
    const before = [files(), threads()], uploads = await Promise.all(Array.from({ length: 5 }, () => dial(port))) as Socket[];
    let written = 0;
    for (const socket of uploads) { const more = () => { do written++; while (socket.write(Buffer.alloc(65_536))); socket.once("drain", more); }; more(); }
    await settled(dial, () => written);
    expect(threads()).toBeGreaterThanOrEqual(before[1]! + 10);
    for (const socket of uploads) socket.destroy();
    await vi.waitFor(() => { expect(files()).toBeLessThanOrEqual(before[0]!); expect(threads()).toBeLessThanOrEqual(before[1]!); }, { timeout: 5_000 });
  }, 20_000);

  it("still brings a server that reads slowly everything that was said before both sides ended", async () => {
    const { dial } = await world(), size = 6 * 2 ** 20;
    let heard = 0;
    // It has said all it has to say, and takes its time to read.
    const port = await listen(createServer({ allowHalfOpen: true }, socket => { socket.end("goodbye"); socket.on("data", data => { heard += data.length; socket.pause(); setTimeout(() => socket.resume(), 5); }); }));
    const upload = await dial(port) as Socket;
    expect(await hear(upload)).toBe("goodbye");
    upload.end(Buffer.alloc(size));
    await vi.waitFor(() => expect(heard).toBe(size), { timeout: 15_000 });
  }, 20_000);

  /** What a server's own computer still holds of what it said, as there was no room on the way. A server that breaks off takes it back. */
  const unsent = ({ localPort, remotePort, writableLength }: Socket) => {
    const ends = [localPort, remotePort].map(port => `0100007F:${port!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
    return writableLength + parseInt(readFileSync("/proc/net/tcp", "utf8").split(`${ends} 01 `)[1]!, 16);
  };

  it.runIf(process.platform === "linux")("brings everything that a server said before it broke off, also when it takes no more of an upload", async () => {
    const { child, dial } = await world(), answer = Buffer.alloc(300_000, 7);
    let said = 0;
    // More than what waits on the way to a host that doesn't read yet.
    const port = await listen(createServer(socket => { socket.on("error", () => {}).once("data", () => { socket.pause(); socket.write(answer); setTimeout(() => { said = answer.length - unsent(socket); socket.resetAndDestroy(); }, 150); }); }));
    const upload = await dial(port) as Socket;
    upload.pause().write("an upload");
    await sleep(300);
    upload.write("more of it");
    await sleep(100);
    let heard = 0;
    upload.on("data", data => { heard += data.length; });
    await new Promise(done => upload.once("end", done).resume());
    expect(said).toBeGreaterThan(0);
    expect(heard).toBe(said);
    expect(child.exitCode).toBeNull();
  });

  it.runIf(process.platform === "linux")("stops one that still connects as soon as it is given up", async () => {
    const { child, tell, pages } = await world(), files = () => readdirSync(`/proc/${child.pid}/fd`).length;
    // Stopped, as at a breakpoint: whoever comes once its queue is full hangs while they connect.
    const hung = spawn(process.execPath, ["-e", "const s=require('net').createServer(()=>{}).listen({port:0,host:'127.0.0.1',backlog:2},()=>console.log(s.address().port))"], { stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => { hung.kill("SIGCONT"); hung.kill("SIGKILL"); });
    const port = await new Promise<number>(done => hung.stdout.once("data", line => done(Number(line))));
    hung.kill("SIGSTOP");
    const before = files(), names: string[] = [], calls = Array.from({ length: 30 }, () => pages.call(name => { names.push(name); tell({ page: name, port, six: false }); }, 8_000));
    await vi.waitFor(() => expect(files() - before).toBeGreaterThan(20));
    const from = performance.now();
    // One may be given up before it began, and one that never was.
    calls.push(pages.call(name => { tell({ page: name, port, six: false }); tell({ leave: name }); }, 8_000));
    for (const name of [...names, "0".repeat(32)]) tell({ leave: name });
    const came = await Promise.all(calls);
    expect(performance.now() - from).toBeLessThan(1_500);
    expect(came.filter(call => call === "failed").length).toBeGreaterThan(20);
    for (const call of came) if (typeof call !== "string") call.destroy();
    await vi.waitFor(() => expect(files()).toBeLessThanOrEqual(before));
  });

  it("says that nobody listens there, on either loopback", async () => {
    const { dial } = await world(), taken = createServer(), port = await listen(taken);
    await new Promise(done => taken.close(done));
    expect([await dial(port), await dial(port, true)]).toEqual(["closed", "closed"]);
  });
});

/**
 * A real closed space. GitHub's Linux runs lift what forbids one for the length of the suite. Its limits need a systemd session,
 * which isn't what this is about, so it has none here.
 */
const problems = process.platform === "linux" ? await spaceProblems("/usr/bin/bwrap") : [{ state: "not-linux" }];
describe.runIf(!problems.length || (process.platform === "linux" && process.env.GITHUB_ACTIONS === "true"))("a real closed space", () => {
  async function world() {
    expect(problems).toEqual([]);
    const at = folder(), checkout = join(at, "checkout"), group = join(at, "group");
    for (const path of [join(checkout, "docs"), group]) mkdirSync(path, { recursive: true });
    chmodSync(checkout, 0o755);
    writeFileSync(join(checkout, "serve.py"), `
import http.server, sys
class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.end_headers()
        self.wfile.write(b"<title>Inside</title>")
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), Page).serve_forever()
`);
    const door = await openDoor(join(at, "a.door")), pages = await openPages(join(at, "a.in"));
    cleanups.push(() => door.close(), () => pages.close());
    const space = await openSpace({ bwrap: "/usr/bin/bwrap", folder: join(at, "space"), checkout, group: { path: group, prefix: ["/usr/bin/env"] }, door: join(at, "a.door"), pages });
    cleanups.push(() => space.end());
    const previews = new HostPreviews(null, new PortListeners(), undefined, portSystem()!), person = { native: "blue-fox", account: "one" };
    cleanups.push(() => previews.close());
    previews.spaces = { openFor: (native, account) => native === person.native && account === person.account ? space : null };
    const serve = (port: number) => space.start(["/usr/bin/python3", "-I", "../serve.py", String(port)], { cwd: "/workspace/docs" });
    return { checkout, space, previews, person, serve };
  }

  it("makes nobody else wait with everything that somebody opens in it", async () => {
    const { checkout, space, previews, person, serve } = await world(), port = await listen(createServer());
    serve(port);
    await expect.poll(() => previews.servers(checkout, person), { timeout: 20_000 }).toHaveLength(1);
    writeFileSync(join(checkout, "crowd.py"), `
import os, resource, time
resource.setrlimit(resource.RLIMIT_NOFILE, (10_200, resource.getrlimit(resource.RLIMIT_NOFILE)[1]))
for at in range(10_100): os.dup(0)
for at in range(24):
    if os.fork() == 0: break
else: print("there", flush=True)
time.sleep(600)
`);
    await new Promise<void>(done => { space.start(["/usr/bin/python3", "-I", "crowd.py"], { onData: () => done() }); });
    // More than one look takes, in programs that began before this one.
    const theirs = spawn(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port))"], { stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => theirs.kill("SIGKILL"));
    const outside = await new Promise<number>(done => theirs.stdout.once("data", line => done(Number(line))));
    // Not the list from before. It is still under way when somebody else asks.
    await sleep(1_050);
    const list = previews.servers(checkout, person).then(servers => servers.map(server => server.port), (error: Error) => error.message);
    expect((await previews.ports.look(outside, 4))?.owner).toBe("theirs");
    // Nor does it hide what else runs in there. Only that person's own list has a limit in time, which such a crowd can use
    // up on a slow computer: it says then that it couldn't look, and never that nothing runs.
    expect((await portSystem()!.inside("/workspace", space.pid!)).map(server => server.port)).toContain(port);
    expect([[port], "too slow to look"]).toContainEqual(await list);
  }, 60_000);

  it("says that it couldn't look when all it found is Zeros' own way out of there", async () => {
    const { checkout, space, previews, person } = await world();
    expect(await previews.servers(checkout, person)).toEqual([]);
    writeFileSync(join(checkout, "late.py"), `
import os, resource, socket, time
resource.setrlimit(resource.RLIMIT_NOFILE, (10_200, resource.getrlimit(resource.RLIMIT_NOFILE)[1]))
for at in range(10_100): os.dup(0)
server = socket.create_server(("127.0.0.1", 0))
print("there", flush=True)
time.sleep(600)
`);
    await new Promise<void>(done => { space.start(["/usr/bin/python3", "-I", "late.py"], { onData: () => done() }); });
    // Not the list from before.
    await sleep(1_050);
    await expect(previews.servers(checkout, person)).rejects.toThrow("too many open files");
  }, 60_000);

  it("opens and lists what runs in it, and never what listens on the same port outside", async () => {
    const outside: string[] = [];
    const other = createServer(socket => { outside.push("called"); socket.end("HTTP/1.1 200 OK\r\ncontent-length: 7\r\n\r\noutside"); });
    const port = await listen(other), only = await listen(createServer(socket => { outside.push("called"); socket.destroy(); }));
    const { checkout, space, previews, person, serve } = await world(), server = serve(port);
    await expect.poll(() => previews.servers(checkout, person), { timeout: 20_000 }).toEqual([{ port, title: "Inside", folder: "docs", program: expect.stringMatching(/^python3/) }]);
    const reach = (to: number, who = person) => previews.reach(to, [6, 4], { over: false }, 5_000, who);
    const there = await reach(port);
    if (typeof there === "string") throw new Error(there);
    there.socket.write("GET / HTTP/1.0\r\n\r\n");
    expect(await hear(there.socket)).toContain("<title>Inside</title>");
    expect([await reach(only), await reach(PORT), await reach(port, { ...person, account: "two" })]).toEqual(["closed", "not-allowed", "closed"]);
    expect([outside, await previews.servers(checkout, { ...person, account: "two" })]).toEqual([[], []]);
    const last = await reach(port);
    if (typeof last === "string") throw new Error(last);
    const cut = hear(last.socket);
    await space.end();
    expect(await cut).toBe("");
    expect(await reach(port)).toBe("failed");
    expect(server.out).toBe("");
  }, 60_000);
});
