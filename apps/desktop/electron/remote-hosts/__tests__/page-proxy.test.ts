import { once } from "node:events";
import { Agent, createServer, request, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageRefused } from "../page-line";
import { openPageProxy, type PageRoutes } from "../page-proxy";
import { lineThere, serveThere } from "./page-world";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const after = (clean: () => unknown) => { cleanups.push(clean); };
/** A web server of its own. `n` counts its connections. */
const web = (answer: string) => serveThere(`let n=0;const s=require('http').createServer((q,r)=>{${answer}}).on('connection',()=>n++).on('upgrade',(q,c)=>{c.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n'+q.headers.host);c.pipe(c)}).listen(0,'127.0.0.1',()=>console.log(s.address().port))`, after);
const body = async (answer: IncomingMessage) => { let text = ""; for await (const piece of answer) text += String(piece); return text; };

describe.runIf(process.platform === "linux" || process.platform === "darwin")("the way out for pages of another computer", () => {
  async function world(routes: Partial<PageRoutes> = {}) {
    const there = lineThere(after), refused: string[] = [];
    const proxy = await openPageProxy({ computer: async (port, family) => there.open(port, family), refused: (port, why) => refused.push(`${port} ${why.reason}`), ...routes });
    after(() => proxy.close());
    const agent = new Agent({ keepAlive: true }), word = "Basic " + Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
    after(() => agent.destroy());
    /** As the page's session asks. */
    const go = async (url: string, { method = "GET", send, headers = {}, password = word }: { method?: string; send?: Buffer | string; headers?: OutgoingHttpHeaders; password?: string | null } = {}) => {
      const asks = request({ host: "127.0.0.1", port: proxy.port, agent, method, path: url, headers: { host: new URL(url).host, "proxy-connection": "keep-alive", ...(password && { "proxy-authorization": password }), ...headers } });
      asks.end(send);
      return (await once(asks, "response"))[0] as IncomingMessage;
    };
    const raw = async (text: string) => { const socket = connect(proxy.port, "127.0.0.1", () => socket.write(text)); socket.on("error", () => {}); after(() => socket.destroy()); return String((await once(socket, "data"))[0]); };
    const tunnel = async (to: string, password: string | null = word) => {
      const asks = request({ host: "127.0.0.1", port: proxy.port, method: "CONNECT", path: to, ...(password && { headers: { "proxy-authorization": password } }) });
      asks.end();
      const [answer, socket] = await once(asks, "connect") as [IncomingMessage, Socket];
      after(() => socket.destroy());
      return { status: answer.statusCode, socket };
    };
    return { there, proxy, refused, go, raw, tunnel, word };
  }

  it("lets nobody through without the password, and tells them nothing", async () => {
    const reached: number[] = [], w = await world({ computer: async port => { reached.push(port); throw new Error("reached"); }, public: async () => { reached.push(-1); throw new Error("reached"); } });
    for (const password of [null, "Basic " + Buffer.from("zeros:").toString("base64"), w.word.slice(0, -2), `Bearer ${w.proxy.password}`]) {
      const answer = await w.go("http://localhost:5173/", { password });
      expect([answer.statusCode, answer.headers["proxy-authenticate"], await body(answer)]).toEqual([407, 'Basic realm="Zeros"', ""]);
      expect((await w.tunnel("localhost:5173", password)).status).toBe(407);
    }
    // A page of the outside browser whose own name leads here, and one that guesses the port.
    expect(await w.raw(`GET / HTTP/1.1\r\nHost: evil.example:${w.proxy.port}\r\nOrigin: http://evil.example\r\n\r\n`)).toMatch(/^HTTP\/1\.1 407 /);
    expect(await w.raw(`GET ${w.proxy.probe} HTTP/1.1\r\nHost: x\r\n\r\n`)).toMatch(/^HTTP\/1\.1 407 /);
    expect(reached).toEqual([]);
    expect((await w.go(w.proxy.probe)).statusCode).toBe(204);
    expect(w.proxy.password).toMatch(/^[\w-]{43}$/);
    expect((await openPageProxy({ computer: async () => { throw new Error(); } }).then(async other => { await other.close(); return other; })).password).not.toBe(w.proxy.password);
  });

  it("passes a request on as it is, but for what belongs to this hop, and its answer back", async () => {
    const w = await world(), port = await web("let t='';q.on('data',b=>t+=b).on('end',()=>{r.setHeader('set-cookie',['a=1','b=2']);r.setHeader('X-Own','yes');r.setHeader('connection','x-hop');r.setHeader('x-hop','1');r.statusCode=207;r.end(JSON.stringify([q.method,q.url,q.rawHeaders,t]))})");
    const answer = await w.go(`http://app.localhost:${port}/a%2Fb/../c?code=1&x=%20#`, { method: "POST", send: "body", headers: { cookie: "s=1", "x-page": "1", connection: "keep-alive, x-private", "x-private": "1", host: "somewhere.else" } });
    const [method, url, raw, sent] = JSON.parse(await body(answer)) as [string, string, string[], string];
    expect([method, url, sent]).toEqual(["POST", "/a%2Fb/../c?code=1&x=%20#", "body"]);
    const names = raw.filter((_, at) => at % 2 === 0).map(name => name.toLowerCase());
    expect(raw[raw.indexOf("Host") + 1]).toBe(`app.localhost:${port}`);
    expect(names.filter(name => name === "host")).toHaveLength(1);
    expect(names).toEqual(expect.arrayContaining(["cookie", "x-page", "content-length"]));
    for (const own of ["proxy-authorization", "proxy-connection", "x-private"]) expect(names).not.toContain(own);
    expect([answer.statusCode, answer.headers["set-cookie"], answer.headers["x-own"], answer.headers["x-hop"]]).toEqual([207, ["a=1", "b=2"], "yes", undefined]);
  });

  it("carries uploads and downloads, answers without a body, and very large headers", async () => {
    const w = await world(), port = await web("if(q.url==='/none'){r.statusCode=304;r.setHeader('etag','x');return r.end()}if(q.url==='/size'){let z=0;return q.on('data',b=>z+=b.length).on('end',()=>r.end(String(z)))}if(q.url==='/cookie')return r.end(String(q.headers.cookie.length));r.setHeader('content-length',5e6);q.method==='HEAD'?r.end():r.end(Buffer.alloc(5e6,97))");
    const at = `http://localhost:${port}`;
    expect(await body(await w.go(`${at}/size`, { method: "POST", send: Buffer.alloc(3_000_000) }))).toBe("3000000");
    expect((await body(await w.go(`${at}/`))).length).toBe(5_000_000);
    const head = await w.go(`${at}/`, { method: "HEAD" }), none = await w.go(`${at}/none`);
    expect([head.headers["content-length"], await body(head), none.statusCode, none.headers.etag, await body(none)]).toEqual(["5000000", "", 304, "x", ""]);
  }, 30_000);

  it("passes on each piece of an answer that never ends, and ends it there when the page leaves", async () => {
    const w = await world(), port = await web("const g=globalThis;g.open??=0;if(q.url==='/open')return r.end(String(g.open));g.open++;r.on('close',()=>g.open--);r.setHeader('content-type','text/event-stream');r.flushHeaders();setTimeout(()=>r.write('data: one\\n\\n'),20)");
    const answer = await w.go(`http://localhost:${port}/events`);
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    expect(String((await once(answer, "data"))[0])).toBe("data: one\n\n");
    answer.destroy();
    await vi.waitFor(async () => expect(await body(await w.go(`http://localhost:${port}/open`))).toBe("0"));
    // An event stream is no failure of the page.
    expect(w.refused).toEqual([]);
  });

  it("uses a connection again, and asks once more when the server had ended it meanwhile", async () => {
    const w = await world(), port = await web("const used=q.socket.used;q.socket.used=1;if(q.url==='/drop'&&used)return q.socket.destroy();if(q.url==='/break')return q.socket.destroy();r.end(q.method+n)"), at = `http://localhost:${port}`;
    expect([await body(await w.go(`${at}/`)), await body(await w.go(`${at}/`))]).toEqual(["GET1", "GET1"]);
    // Unanswered on a fresh connection: that is the server's word.
    expect((await w.go(`${at}/break`)).statusCode).toBe(502);
    expect(w.refused).toEqual([`${port} failed`]);
    const opens = () => w.there.sent.flat().filter(part => part.kind === "open").length;
    expect(await body(await w.go(`${at}/`))).toMatch(/^GET/);
    const before = opens();
    const warned: Error[] = [], warn = (warning: Error) => { warned.push(warning); };
    process.on("warning", warn);
    for (let asked = 0; asked < 30; asked++) await body(await w.go(`${at}/`));
    await new Promise(resolve => setImmediate(resolve));
    process.off("warning", warn);
    expect([opens() - before, warned]).toEqual([0, []]);
    // Ended before it answered, on a connection that was idle: asked again on a fresh one, but not what may change something.
    expect(await body(await w.go(`${at}/drop`))).toMatch(/^GET/);
    expect(opens()).toBe(before + 1);
    for (const method of ["POST", "DELETE"]) { expect((await w.go(`${at}/drop`, { method })).statusCode, method).toBe(502); await body(await w.go(`${at}/`)); }
    expect(w.refused).toHaveLength(3);
  });

  it("leads WebSockets and HTTPS through untouched", async () => {
    const w = await world(), port = await web("r.end('x')"), { status, socket } = await w.tunnel(`localhost:${port}`);
    expect(status).toBe(200);
    socket.write(`GET /hmr HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    let text = "";
    socket.on("data", data => { text += String(data); });
    await vi.waitFor(() => expect(text).toMatch(new RegExp(`101 Switching Protocols[^]*localhost:${port}$`)));
    socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
    await vi.waitFor(() => expect(text.endsWith("\x02hi")).toBe(true));
    socket.end();
    await once(socket, "close");
    await vi.waitFor(() => expect(w.there.previews.connections.size).toBe(0));
  });

  it("reaches one loopback when the page says which", async () => {
    const w = await world(), port = await web("r.end('four')");
    expect(await body(await w.go(`http://127.0.0.1:${port}/`))).toBe("four");
    expect((await w.go(`http://[::1]:${port}/`)).statusCode).toBe(502);
    expect(w.there.sent.flat().flatMap(part => part.kind === "open" ? [part.family] : [])).toEqual([4, 6]);
  });

  it.each(["0.0.0.0", "[::]", "127.0.0.2", "192.168.1.1", "169.254.169.254", "[::ffff:7f00:1]", "168.63.129.16"])("leads nowhere for %s", async host => {
    const w = await world({ public: async () => { throw new Error("dialed"); } });
    expect((await w.go(`http://${host}:5173/secret?code=1`)).statusCode).toBe(403);
    expect((await w.tunnel(`${host}:443`)).status).toBe(403);
    expect([w.refused, w.there.sent]).toEqual([["null address", "null address"], []]);
  });

  it("fetches public addresses from this Mac, by name, and never through the computer", async () => {
    const asked: string[] = [], public_ = createServer((q, r) => r.end(`public ${q.headers.host} ${String(q.headers["proxy-authorization"])}`));
    await new Promise<void>(done => public_.listen(0, "127.0.0.1", done));
    after(() => { public_.closeAllConnections(); public_.close(); });
    const w = await world({ public: async (name, port) => {
      asked.push(`${name}:${port}`);
      if (name === "inside.example") throw new PageRefused("address");
      const socket = connect((public_.address() as AddressInfo).port, "127.0.0.1");
      await once(socket, "connect");
      return socket as Duplex;
    } });
    expect(await body(await w.go("http://fonts.example/a.css"))).toBe("public fonts.example undefined");
    const { status, socket } = await w.tunnel("api.example:443");
    socket.write("GET / HTTP/1.1\r\nHost: api.example\r\nConnection: close\r\n\r\n");
    expect([status, String((await once(socket, "data"))[0])]).toEqual([200, expect.stringContaining("public api.example")]);
    expect((await w.go("http://inside.example/")).statusCode).toBe(502);
    expect([asked, w.refused, w.there.sent]).toEqual([["fonts.example:80", "api.example:443", "inside.example:80"], ["null address"], []]);
  });

  it("names the computer's word for what a page didn't get, and asks only once", async () => {
    const w = await world(), port = await web("r.end('x')");
    expect(await body(await w.go(`http://localhost:${port}/`))).toBe("x");
    w.there.refuse("full-terminal-required");
    expect((await w.go(`http://localhost:${port}/`)).statusCode).toBe(502);
    expect((await w.tunnel(`localhost:${port}`)).status).toBe(502);
    w.there.refuse(null);
    expect((await w.go("http://localhost:1/")).statusCode).toBe(502);
    expect(w.refused).toEqual([`${port} full-terminal-required`, `${port} full-terminal-required`, "1 closed"]);
  });

  it("breaks off an answer that broke off there, instead of ending it", async () => {
    const w = await world(), port = await web("r.setHeader('content-length',100);r.write('half');setTimeout(()=>q.socket.resetAndDestroy(),50)");
    const answer = await w.go(`http://localhost:${port}/`);
    await expect(body(answer)).rejects.toThrow();
    expect(answer.complete).toBe(false);
  });

  it("ends everything with itself, also what is under way", async () => {
    const w = await world(), port = await web("r.write('x')"), answer = await w.go(`http://localhost:${port}/`), { socket } = await w.tunnel(`localhost:${port}`), over = [answer, socket].map(end => new Promise(done => end.on("error", () => {}).once("close", done)));
    await w.proxy.close();
    await Promise.all(over);
    await sleep(20);
    expect(w.there.previews.connections.size).toBe(0);
    await expect(w.go(`http://localhost:${port}/`)).rejects.toThrow();
  });
});
