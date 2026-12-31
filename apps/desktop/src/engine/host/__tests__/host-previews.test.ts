import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PreviewHostFrameSchema, type PreviewAppPart, type PreviewHostPart } from "@zeros/protocol/remote-previews";
import { HostCredentialTripwire } from "../credential-sources";
import { RealHostEnginePort } from "../engine-port";
import { hostOperationCatalog } from "../operation-catalog";
import type { Space } from "../space/space";
import { HostTerminals } from "../terminals";
import { peopleOnOneHost } from "./people-fixtures";
import { notedSpaces } from "./space-fixture";

// How full this computer is, is not what these tests are about.
vi.mock("../space/watch", async original => ({ ...await original<typeof import("../space/watch")>(), free: () => 50 * 2 ** 30 }));
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const ECHO = "const s=require('net').createServer(c=>{c.on('error',()=>{});c.on('data',b=>c.write(`<${b}>`))}).listen(0,'127.0.0.1',()=>console.log(s.address().port))";

const PAGE = "const s=require('http').createServer((q,r)=>{r.setHeader('content-type','text/html');r.end('<title>Storefront</title>')}).listen(0,'127.0.0.1',()=>console.log(s.address().port))";

/** Somebody's own server, a program apart from the host. */
async function serve(script = ECHO, cwd?: string) {
  const child = spawn(process.execPath, ["-e", script], { cwd, stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => child.kill("SIGKILL"));
  return new Promise<number>((resolve, reject) => { child.stdout.once("data", (line: Buffer) => resolve(Number(line))); child.once("error", reject); });
}

type Name = "arun" | "priya" | "sam";
async function world({ personal = false, createPort }: { personal?: boolean; createPort?: NonNullable<Parameters<typeof peopleOnOneHost>[3]>["createPort"] } = {}) {
  const refresh = vi.spyOn(HostCredentialTripwire.prototype, "refresh").mockImplementation(() => {});
  cleanups.push(() => refresh.mockRestore());
  const w = await peopleOnOneHost(["arun", "priya", "sam"] as const, clean => cleanups.push(clean), personal, { createPort });
  const id = await w.workspace("arun"), port = await serve();
  if (!personal) await w.share("arun", id, "project");
  const publish = async (change: Partial<Record<Name, Parameters<typeof w.member>[1]>> = {}) => {
    w.plane.publish({ members: (["arun", "priya", "sam"] as const).map(name => w.member(name, { fullTerminal: true, ...change[name] })) });
    await w.heard();
  };
  const accept = (...names: Name[]) => { for (const name of names) w.db.prepare("INSERT INTO host_device_consents VALUES (?, 'full-terminal', 1, 0)").run(w.principals[name].controllerId); };
  /** An app of theirs, with its own connection. */
  const app = async (name: Name, { asks = true, live = true } = {}) => {
    const client = await w.connect(name), principal = w.principals[name], home = { kind: "host", hostId: w.hostId };
    if (live) await client.call("resume", {});
    const ask = (params: object = { version: 1 }, destination: object = home) => client.call("read", { request: { principal, operation: "previews.open", destination, params } }) as Promise<{ ok: boolean; reason?: string }>;
    if (asks) expect(await ask()).toEqual({ ok: true, result: { version: 1 } });
    let last = 0;
    const said = () => client.frames.filter(frame => frame.type === "preview").flatMap(frame => PreviewHostFrameSchema.parse(frame).parts as PreviewHostPart[]);
    const take = (...parts: PreviewAppPart[]) => client.send({ type: "preview", parts });
    const say = (at: number, text: string) => take({ kind: "data", id: at, bytes: Buffer.from(text).toString("base64") });
    const heard = (at: number) => said().filter(part => part.id === at);
    const text = (at: number) => heard(at).map(part => part.kind === "data" ? (part.packed ? inflateRawSync(Buffer.from(part.bytes, "base64")) : Buffer.from(part.bytes, "base64")).toString() : "").join("");
    /** A connection there, and what became of it: what the server answered, or the word that says no. */
    const reach = async (to = port, workspaceId = id) => {
      const at = ++last;
      take({ kind: "open", id: at, workspaceId, port: to }, { kind: "data", id: at, bytes: Buffer.from("hi").toString("base64") });
      return vi.waitFor(() => {
        const part = heard(at).find(({ kind }) => kind === "refused" || kind === "data" || kind === "cut");
        expect(part).toBeTruthy();
        return part!.kind === "data" ? text(at) : (part as { reason: string }).reason;
      }, { timeout: 10_000, interval: 20 });
    };
    const ended = (at = last) => vi.waitFor(() => { const part = heard(at).at(-1)!; expect(part.kind).toBe("cut"); return (part as { reason: string }).reason; }, { timeout: 10_000, interval: 20 });
    return { client, ask, take, say, heard, text, reach, ended, said, last: () => last };
  };
  return { ...w, id, port, publish, accept, app };
}

// A Windows computer offers no pages yet, and says so.
describe.runIf(process.platform === "linux" || process.platform === "darwin")("pages of a computer that people share", () => {
  it("opens them for exactly those who may press Run there, and says no with Run's own word", async () => {
    const w = await world(), run = async (name: Name) => { const reply = await w.operate(name, "workspace.startRun", w.id, { actionId: "absent" }); return "reason" in reply && reply.reason !== "failed" ? reply.reason : "may"; };
    const both = async (name: Name) => [await (await w.app(name)).reach(), await run(name)];
    // The administrator's word alone, then the computer's own as well.
    expect(await both("priya")).toEqual(["full-terminal-required", "full-terminal-required"]);
    await w.publish();
    expect(await both("priya")).toEqual(["full-terminal-required", "full-terminal-required"]);
    w.accept("priya", "sam");
    expect(await both("priya")).toEqual(["<hi>", "may"]);
    await w.publish({ priya: { projects: [{ projectId: w.projectId, revision: 1, capabilities: ["read", "edit"], otherWorkspaces: true, workspaceLimit: null }] } });
    expect(await both("priya")).toEqual(["capability-not-granted", "capability-not-granted"]);
    // Somebody nobody trusts can change files there now, so nobody runs anything of it on the computer itself.
    await w.publish({ sam: { trusted: false, fullTerminal: false } });
    expect(await both("priya")).toEqual(["isolation-unavailable", "isolation-unavailable"]);
    await w.publish();
    await w.share("arun", w.id, "private");
    expect(await both("priya")).toEqual(["no-workspace", "unknown-workspace"]);
  }, 60_000);

  it("ends what is open when the right goes, whichever way it does", async () => {
    const w = await world(), limited = { projects: [{ projectId: w.projectId, revision: 1, capabilities: ["read" as const], otherWorkspaces: true, workspaceLimit: null }] };
    await w.publish();
    w.accept("arun", "priya", "sam");
    const owner = await w.app("arun"), priya = await w.app("priya"), sam = await w.app("sam");
    const stands = async () => { for (const app of [owner, priya, sam]) expect(await app.reach()).toBe("<hi>"); };
    await stands();
    await w.publish({ priya: { fullTerminal: false } });
    expect(await priya.ended()).toBe("full-terminal-required");
    await w.publish({ priya: limited });
    expect(await priya.reach()).toBe("capability-not-granted");
    // The others' pages go on.
    sam.say(sam.last(), "still");
    await vi.waitFor(() => expect(sam.text(sam.last())).toBe("<hi><still>"));
    await w.publish();
    await stands();
    // The computer's own word for one device.
    w.db.prepare("DELETE FROM host_device_consents WHERE controller_id = ?").run(w.principals.priya.controllerId);
    expect(await priya.ended()).toBe("full-terminal-required");
    await w.share("arun", w.id, "private");
    expect(await sam.ended()).toBe("no-workspace");
    expect(owner.heard(owner.last()).at(-1)!.kind).toBe("data");
    // Archived, for everybody.
    await w.must(w.operate("arun", "workspace.archive", w.id, {}));
    expect(await owner.ended()).toBe("no-workspace");
    expect(await owner.reach()).toBe("no-workspace");
  }, 90_000);

  it("names the servers of a workspace to exactly those who may press Run there", async () => {
    const w = await world(), servers = async (name: Name, workspaceId = w.id) => (await w.app(name)).client.call("read", { request: { principal: w.principals[name], operation: "previews.servers", destination: { kind: "workspace", hostId: w.hostId, workspaceId }, params: {} } }) as Promise<{ ok: boolean; reason?: string; result?: { servers: unknown[] } }>;
    const shop = await serve(PAGE, w.checkout(w.id));
    expect(await servers("priya")).toEqual({ ok: false, reason: "full-terminal-required" });
    await w.publish();
    w.accept("arun", "priya", "sam");
    // What runs elsewhere on the computer is nobody's business here.
    expect(await servers("priya")).toEqual({ ok: true, result: { servers: [{ port: shop, title: "Storefront", program: "node" }] } });
    await w.publish({ priya: { fullTerminal: false } });
    expect(await servers("priya")).toEqual({ ok: false, reason: "full-terminal-required" });
    await w.publish({ sam: { trusted: false, fullTerminal: false } });
    expect(await servers("arun")).toEqual({ ok: false, reason: "isolation-unavailable" });
    await w.publish();
    // The right goes while the computer still looks.
    const previews = w.services.adapter["deps"].previews!, look = previews.servers.bind(previews);
    const slow = vi.spyOn(previews, "servers").mockImplementationOnce(async folder => { const found = await look(folder); await w.publish({ priya: { fullTerminal: false } }); return found; });
    expect(await servers("priya")).toEqual({ ok: false, reason: "full-terminal-required" });
    expect(slow).toHaveBeenCalledOnce();
    await w.publish();
    await w.share("arun", w.id, "private");
    expect(await servers("priya")).toEqual({ ok: false, reason: "unknown-workspace" });
    expect(await servers("arun")).toMatchObject({ ok: true, result: { servers: [{ port: shop }] } });
    await w.must(w.operate("arun", "workspace.archive", w.id, {}));
    expect(await servers("arun")).toMatchObject({ ok: false });
  }, 90_000);

  it("closes everything with a device that is removed, and with a line that ends", async () => {
    const w = await world();
    await w.publish();
    w.accept("arun", "priya", "sam");
    const priya = await w.app("priya"), sam = await w.app("sam"), open = () => w.services.adapter["deps"].previews!.connections.size;
    expect([await priya.reach(), await sam.reach(), open()]).toEqual(["<hi>", "<hi>", 2]);
    w.services.controllers.revoke(w.principals.priya.controllerId);
    await vi.waitFor(() => expect(open()).toBe(1), { timeout: 5_000 });
    await sam.client.close();
    await vi.waitFor(() => expect(open()).toBe(0), { timeout: 5_000 });
  }, 60_000);

  it("reaches no port of Zeros itself, and only a workspace that this person has", async () => {
    const w = await world({ personal: true }), arun = await w.app("arun");
    expect(await arun.reach()).toBe("full-terminal-required");
    w.accept("arun");
    expect(await arun.reach()).toBe("<hi>");
    const own = createServer(socket => socket.end("Zeros")).listen(0, "127.0.0.1");
    cleanups.push(() => own.close());
    await vi.waitFor(() => expect(own.address()).toBeTruthy());
    expect([await arun.reach((own.address() as AddressInfo).port), await arun.reach(w.port, randomUUID())]).toEqual(["not-allowed", "no-workspace"]);
  }, 60_000);

  it("lists it, and speaks of pages only to an app that asked", async () => {
    const w = await world();
    await w.publish();
    w.accept("arun");
    expect(w.services.adapter.operationCatalog().operations.find(row => row.operation === "previews.open")).toEqual({ operation: "previews.open", revision: 1, state: "available" });
    const asked = await w.app("arun"), older = await w.app("arun", { asks: false }), early = await w.app("arun", { asks: false, live: false });
    expect(await early.ask()).toMatchObject({ ok: false, reason: "not-available" });
    expect([(await older.ask({ version: 2 })).reason, (await asked.ask({ version: 1 }, { kind: "host", hostId: randomUUID() })).reason]).toEqual(["invalid-params", "invalid-request"]);
    expect(await asked.reach()).toBe("<hi>");
    expect(early.said()).toEqual([]);
    // One that never asked is outside the protocol, as with any frame that a host doesn't know.
    early.take({ kind: "open", id: 1, workspaceId: w.id, port: w.port });
    await vi.waitFor(() => expect(early.client.closed).toBe(true));
    // A word of a later version costs that connection, and never the line with the chats on it.
    const lost = asked.last();
    asked.client.send({ type: "preview", parts: [{ kind: "pause", id: lost, until: 5 }, { kind: "greeting" }] });
    expect(await asked.ended()).toBe("failed");
    expect([await asked.reach(), asked.client.closed]).toEqual(["<hi>", false]);
    // Bytes of pages take no request's place, however many there are.
    const at = asked.last();
    for (let sent = 0; sent < 100; sent++) asked.say(at, ".");
    await vi.waitFor(() => expect(asked.text(at).replace(/[<>]/g, "")).toBe(`hi${".".repeat(100)}`));
    expect(await asked.ask()).toMatchObject({ ok: true });
  }, 60_000);
});

it.runIf(process.platform === "linux" || process.platform === "darwin")("counts the Relay's day across a restart, and pauses no page that doesn't go over it", async () => {
  const w = await world({ personal: true });
  w.accept("arun");
  const arun = await w.app("arun"), file = join(w.running.profile.layout.root, "relay-day.json");
  expect(await arun.reach()).toBe("<hi>");
  w.services.adapter.relaySlow(true);
  w.services.adapter.relayed(70_000);
  arun.say(arun.last(), "on");
  await vi.waitFor(() => expect(arun.text(arun.last())).toBe("<hi><on>"));
  await w.running.stop();
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pages: { messages: 0, bytes: 0 }, everything: { messages: 1, bytes: 70_000 } });
  expect(statSync(file).mode & 0o777).toBe(0o600);
}, 60_000);

it("isn't offered where the computer can't say who listens on a port", () => {
  expect(hostOperationCatalog(new Set()).operations.find(row => row.operation === "previews.open")).toMatchObject({ state: "unavailable", reason: "not-in-this-version" });
});

/** A space that is only noted down. Its network has other servers than this computer, on ports of the same number. */
describe.runIf(process.platform === "linux")("pages of somebody whose terminal is closed off", () => {
  async function closed() {
    let noted!: ReturnType<typeof notedSpaces>;
    const network = new Map<number, number>(), dialed: number[] = [];
    const w = await world({ createPort: (repositories, emit) => {
      noted = notedSpaces(repositories.profileRoot!, "");
      const { open } = noted.host["deps"];
      noted.host["deps"].open = async options => Object.assign(await open!(options), { pid: process.pid, connect: async (port: number, family: 4 | 6) => {
        dialed.push(port);
        const to = network.get(port);
        if (!to || family === 6) return "closed" as const;
        const socket = connect({ port: to, host: "127.0.0.1", allowHalfOpen: true });
        void live().ended.then(() => socket.destroy());
        return new Promise(resolve => socket.on("error", () => {}).once("connect", () => resolve(socket)));
      } });
      const outside = new HostTerminals(() => { let exit = () => {}; return { write() {}, resize() {}, kill: () => exit(), onData() {}, onExit: done => { exit = done; } }; });
      return new RealHostEnginePort(repositories, emit, Date.now, null, outside, undefined, undefined, undefined, undefined, undefined, noted.host);
    } });
    const live = (): Space => noted.live.at(-1)!;
    const isolated = { trusted: false, fullTerminal: false };
    await w.publish({ priya: isolated });
    w.accept("arun", "priya", "sam");
    const hers = await w.workspace("priya");
    const inside = await serve(ECHO.replace("<${b}>", "inside ${b}"));
    // The computer's own server has the port that hers has in the space.
    network.set(w.port, inside);
    const terminal = async () => (await w.must<{ terminalId: string }>(w.operate("priya", "PTY_CREATE", hers, { cols: 80, rows: 24 }))).terminalId;
    const servers = (name: Name) => w.app(name).then(({ client }) => client.call("read", { request: { principal: w.principals[name], operation: "previews.servers", destination: { kind: "workspace", hostId: w.hostId, workspaceId: hers }, params: {} } })) as Promise<{ ok: boolean; reason?: string; result?: { servers: unknown[] } }>;
    return { ...w, noted, dialed, isolated, hers, terminal, servers };
  }

  it("leads into the space and never to this computer, and only while one is open", async () => {
    const w = await closed(), priya = await w.app("priya");
    expect(await priya.reach(w.port, w.hers)).toBe("closed");
    // Asking opens none.
    expect(w.noted.log).toEqual([]);
    const terminalId = await w.terminal();
    expect(await priya.reach(w.port, w.hers)).toBe("inside hi");
    // One that only this computer has, and the space's own way out.
    expect([await priya.reach(await serve(), w.hers), await priya.reach(3128, w.hers), w.dialed.includes(3128)]).toEqual(["closed", "not-allowed", false]);
    // A page keeps no space open, and ends with it.
    expect(await priya.reach(w.port, w.hers)).toBe("inside hi");
    await w.must(w.operate("priya", "PTY_KILL", w.hers, { terminalId }));
    expect(await priya.ended()).toBe("server");
    await vi.waitFor(() => expect(w.noted.log).toContain("ends"));
    expect(await priya.reach(w.port, w.hers)).toBe("closed");
  }, 60_000);

  it("opens them for nobody else, as nobody else runs anything there", async () => {
    const w = await closed();
    await w.share("priya", w.hers, "project");
    await w.terminal();
    const sam = await w.app("sam");
    expect(await sam.reach(w.port, w.hers)).toBe("isolation-unavailable");
    expect(await w.servers("sam")).toEqual({ ok: false, reason: "isolation-unavailable" });
    expect(await w.operate("sam", "workspace.startRun", w.hers, { actionId: "absent" })).toMatchObject({ ok: false, reason: "isolation-unavailable" });
    expect(w.dialed).toEqual([]);
  }, 60_000);

  it("names what runs in the space, and nothing that runs outside in the same folder", async () => {
    const w = await closed(), outside = await serve(PAGE, w.checkout(w.hers));
    expect(await w.servers("priya")).toEqual({ ok: true, result: { servers: [] } });
    await w.terminal();
    expect(await w.servers("priya")).toEqual({ ok: true, result: { servers: [] } });
    expect(w.dialed).not.toContain(outside);
    await w.publish();
    const mine = await w.workspace("sam"), own = await serve(PAGE, w.checkout(mine)), sam = await w.app("sam");
    expect(await sam.client.call("read", { request: { principal: w.principals.sam, operation: "previews.servers", destination: { kind: "workspace", hostId: w.hostId, workspaceId: mine }, params: {} } })).toMatchObject({ ok: true, result: { servers: [{ port: own }] } });
  }, 60_000);

  it("cuts what was open outside when somebody's terminal is closed off, and leads inside from then on", async () => {
    const w = await closed();
    await w.publish();
    const theirs = await w.workspace("sam"), sam = await w.app("sam");
    expect(await sam.reach(w.port, theirs)).toBe("<hi>");
    await w.publish({ sam: w.isolated });
    expect(await sam.ended()).toBe("failed");
    expect(await sam.reach(w.port, theirs)).toBe("closed");
    await w.must(w.operate("sam", "PTY_CREATE", theirs, { cols: 80, rows: 24 }));
    expect(await sam.reach(w.port, theirs)).toBe("inside hi");
  }, 60_000);
});
