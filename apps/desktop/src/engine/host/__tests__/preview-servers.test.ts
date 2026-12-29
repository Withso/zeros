import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PREVIEW_SERVER_READS } from "@zeros/protocol/remote-previews";
import { PortListeners, portSystem, type LocalServer, type PortSystem } from "../port-listeners";
import { HostPreviews } from "../previews";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const folder = () => { const made = realpathSync(mkdtempSync(join(tmpdir(), "zpv-"))); cleanups.push(() => rmSync(made, { recursive: true, force: true })); return made; };
const inside = (root: string, name: string) => { const made = join(root, name); mkdirSync(made, { recursive: true }); return made; };
const http = (title: string) => `const n=[];const s=require('http').createServer((q,r)=>{n.push([q.method,q.url,q.headers.host,q.headers.cookie]);if(q.url==='/seen')return r.end(JSON.stringify(n));r.setHeader('content-type','text/html');r.end(${JSON.stringify(title)})})`;
const LISTEN = ".listen({port:+process.env.AT||0,host:process.env.ON,reusePort:!!process.env.SHARED},()=>console.log(s.address().port))";
const page = (title: string) => `<!doctype html><title>${title}</title><p>secret</p>`;

/** A server of its own, started in a folder, as somebody's `pnpm dev` is. */
async function serve(cwd: string, says = page("Storefront"), { on = "127.0.0.1", at = 0, script = http(says), shared = false } = {}) {
  const child = spawn(process.execPath, ["-e", script + LISTEN], { cwd, env: { PATH: process.env.PATH, ON: on, AT: String(at), ...(shared && { SHARED: "1" }) }, stdio: ["ignore", "pipe", "inherit"] });
  const over = new Promise<void>(resolve => child.once("exit", () => resolve())), end = async () => { child.kill("SIGKILL"); await over; };
  cleanups.push(end);
  const port = await new Promise<number>((resolve, reject) => { child.stdout.once("data", (line: Buffer) => resolve(Number(line))); child.once("error", reject); child.once("exit", () => reject(new Error("the server ended"))); });
  return { port, end };
}
function world(system: PortSystem | null = portSystem()) {
  const previews = new HostPreviews(null, new PortListeners(system!), undefined, system!);
  cleanups.push(() => previews.close());
  return previews;
}

// A Windows computer offers no pages yet.
describe.runIf(process.platform === "linux" || process.platform === "darwin")("what runs in a workspace of this computer", () => {
  it("lists what was started in it and answers as a page does, and nothing else", async () => {
    const root = folder(), other = folder(), previews = world();
    const [shop, docs, neighbour, silent] = await Promise.all([
      serve(root, page(" Store&amp;front\n")), serve(inside(root, "apps/docs"), "plain words", { on: "::1" }), serve(other, page("Not here")),
      serve(root, "", { script: "const s=require('net').createServer(c=>c.on('error',()=>{}))" }),
    ]);
    // Its folder's name begins alike.
    const alike = await serve(inside(`${root}-2`, "."));
    cleanups.push(() => rmSync(`${root}-2`, { recursive: true, force: true }));
    const servers = await previews.servers(root);
    expect(servers).toEqual([
      { port: shop.port, title: "Store&front", program: "node" }, { port: docs.port, folder: "apps/docs", program: "node" },
    ].sort((a, b) => a.port - b.port));
    expect(PREVIEW_SERVER_READS["previews.servers"].result.parse({ servers })).toEqual({ servers });
    for (const { port } of [neighbour, silent, alike]) expect(servers.some(server => server.port === port)).toBe(false);
    // Nobody in another workspace was even asked.
    const seen = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/seen`)).json() as string[][]).slice(0, -1);
    expect(await seen(neighbour.port)).toEqual([]);
    expect(await seen(shop.port)).toEqual([["GET", "/", `localhost:${shop.port}`, null]]);
  }, 30_000);

  it("never names, and never speaks to, a port of Zeros", async () => {
    const root = folder(), heard: string[] = [];
    const own = createServer(socket => { socket.on("error", () => {}); socket.on("data", bytes => { heard.push(bytes.toString()); socket.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"); }); }).listen(0, "127.0.0.1");
    cleanups.push(() => own.close());
    await new Promise(resolve => own.once("listening", resolve));
    const { port } = own.address() as AddressInfo, real = portSystem()!;
    // As if this very process had been started in the workspace.
    const previews = world({ ...real, inside: async () => (await real.look()).filter(row => row.port === port).map((row): LocalServer => ({ ...row, program: "node", folder: root })) });
    expect([await previews.servers(root), heard]).toEqual([[], []]);
  }, 30_000);

  it("leaves out a server whose port opens somebody else's page", async () => {
    const root = folder(), other = folder(), previews = world();
    const theirs = await serve(other, page("Theirs"), { on: "::1" }), mine = await serve(root, page("Mine"), { at: theirs.port });
    // `localhost` takes ::1 first, so this port is the other workspace's.
    expect(await previews.servers(root)).toEqual([]);
    expect((await previews.servers(other)).map(server => server.title)).toEqual(["Theirs"]);
    await theirs.end();
    await expect.poll(() => previews.servers(root), { timeout: 5_000 }).toEqual([{ port: mine.port, title: "Mine", program: "node" }]);
  }, 30_000);

  it("lists a port that two workspaces share only for the one whose server answers", async () => {
    // Linux lets two programs have one port only when both agree.
    const root = folder(), other = folder(), shared = process.platform === "linux", titles = async (home: string) => (await world().servers(home)).map(server => server.title);
    // `localhost` goes to ::1 first, and to an address of its own before a wide one.
    for (const [wide, on, answers] of [["0.0.0.0", "127.0.0.1", "Theirs"], ["::", "127.0.0.1", "Mine"], ["::", "::1", "Theirs"], ...(shared ? [["::", "0.0.0.0", "Mine"]] : [])] as const) {
      const mine = await serve(root, page("Mine"), { on: wide, shared }), theirs = await serve(other, page("Theirs"), { on, at: mine.port, shared });
      expect([await titles(root), await titles(other)], `${wide} and ${on}`).toEqual(answers === "Mine" ? [["Mine"], []] : [[], ["Theirs"]]);
      await theirs.end();
      expect(await titles(root), `${wide} alone`).toEqual(["Mine"]);
      await mine.end();
    }
  }, 60_000);

  it.runIf(process.platform === "linux")("lists a port for nobody while either of two workspaces may answer there", async () => {
    const root = folder(), other = folder(), mine = await serve(root, page("Mine"), { shared: true });
    await serve(other, page("Theirs"), { at: mine.port, shared: true });
    for (let look = 0; look < 6; look++) expect([await world().servers(root), await world().servers(other)]).toEqual([[], []]);
  }, 60_000);

  it("lists every server beside one with an unusual title or folder", async () => {
    const root = folder(), odd = await Promise.all([serve(root, page("Donau\u00addampf")), serve(root, page("Shop \u{1F3F4}\u{E0067}\u{E0062}\u{E007F}")), serve(inside(root, "Café  au lait/.\u00ad."), page("Menu"))]), plain = await serve(root);
    const { servers } = PREVIEW_SERVER_READS["previews.servers"].result.parse({ servers: await world().servers(root) });
    expect(servers.map(({ port }) => port).sort()).toEqual([...odd, plain].map(({ port }) => port).sort());
    expect(servers.map(({ title }) => title).sort()).toEqual(["Donaudampf", "Menu", "Shop \u{1F3F4}", "Storefront"]);
  }, 30_000);

  it("says that it couldn't look when that took too long, and not that nothing runs", async () => {
    const root = folder(), real = portSystem()!;
    await serve(root);
    const previews = world({ ...real, inside: async home => { const rows = await real.inside(home); await new Promise(resolve => setTimeout(resolve, 2_050)); return rows; } });
    await expect(previews.servers(root)).rejects.toThrow();
  }, 30_000);

  it("notices what started and what stopped, and looks once for everybody who asks at a time", async () => {
    const root = folder(), real = portSystem()!;
    let looks = 0;
    const previews = world({ ...real, inside: home => { looks++; return real.inside(home); } });
    const [first, second] = await Promise.all([previews.servers(root), previews.servers(root)]);
    expect([first, second, looks]).toEqual([[], [], 1]);
    const shop = await serve(root);
    await expect.poll(async () => (await previews.servers(root)).map(server => server.port), { timeout: 5_000 }).toEqual([shop.port]);
    await shop.end();
    await expect.poll(() => previews.servers(root), { timeout: 5_000 }).toEqual([]);
  }, 30_000);

  it("waits for no slow server longer than a moment, and shows it without a title", async () => {
    const root = folder(), previews = world();
    const slow = await serve(root, "", { script: "const s=require('http').createServer(()=>{})" }), half = await serve(root, "", { script: "const s=require('http').createServer((q,r)=>{r.setHeader('content-type','text/html');r.write('<title>Hal')})" });
    const began = performance.now(), servers = await previews.servers(root);
    expect(performance.now() - began).toBeLessThan(2_500);
    expect(servers).toEqual([{ port: half.port, program: "node" }]);
    expect(servers.some(server => server.port === slow.port)).toBe(false);
  }, 30_000);
});

it("looks into each person's closed space by itself, and never at what has the same port outside", async () => {
  const root = folder(), asked: unknown[] = [], outside: string[] = [];
  const other = createServer(socket => { outside.push("called"); socket.destroy(); }).listen(0, "127.0.0.1");
  cleanups.push(() => other.close());
  await new Promise(resolve => other.once("listening", resolve));
  const { port } = other.address() as AddressInfo, row = (families: LocalServer["families"], folder: string): LocalServer => ({ id: "1", port, families, program: "node", folder });
  const previews = world({ look: async () => { throw new Error("outside"); }, owner: async () => "theirs", inside: async (...where) => { asked.push(where); return [row([4], "/workspace/four"), row([6], "/workspace/six")]; } });
  const servers = { one: await serve(root, page("Hers")), two: await serve(root, page("His")) };
  previews.spaces = { openFor: (_, account) => account === "none" ? null : { pid: account === "one" ? 11 : 22, connect: async (to, family) => {
    expect(to).toBe(port);
    return family === 6 && account === "one" ? "closed" : connect({ port: servers[account as "one"].port, host: "127.0.0.1" });
  } } };
  const list = (account: string) => previews.servers(root, { native: "blue-fox", account });
  // On ::1 as `localhost` takes it, so its row is the one of that server.
  expect(await Promise.all([list("one"), list("two"), list("none")])).toEqual([[{ port, title: "Hers", folder: "six", program: "node" }], [{ port, title: "His", folder: "six", program: "node" }], []]);
  expect([asked, outside]).toEqual([[["/workspace", 11], ["/workspace", 22]], []]);
});

it("fails when it can't look, and tries again the next time", async () => {
  const root = folder();
  let broken = true;
  const previews = world({ look: async () => [], owner: async () => "theirs", inside: async () => { if (broken) throw new Error("no lsof"); return []; } });
  await expect(previews.servers(root)).rejects.toThrow();
  broken = false;
  expect(await previews.servers(root)).toEqual([]);
});
