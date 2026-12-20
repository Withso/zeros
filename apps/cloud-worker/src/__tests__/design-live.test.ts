import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { it, expect } from "vitest";
import { ChromiumPreview } from "../design-chromium";
import { DesignRequestSchema, type DesignLiveInput } from "@zeros/protocol/cloud-design";

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM)("streams changed pixels and confines login, writes and WebSockets to the explicitly opened server", async () => {
  const host = new ChromiumPreview(), stop = new AbortController();
  const writes: string[] = [];
  let foreign = 0, sessions = 0, connections = 0;
  const other = createServer((_req, res) => { foreign++; res.end(); });
  const listen = async (server: ReturnType<typeof createServer>) => {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    return address.port;
  };
  const outside = await listen(other);
  const html = `<!doctype html><style>body {animation: change 500ms infinite alternate} @keyframes change {to{background:#aaddee}}</style>
    <button style="height:80px;width:120px">Login</button><script>
    document.querySelector("button").onclick = async () => {
      await fetch("/login", {method:"POST",body:"demo"});
      for(const method of ["PUT","PATCH","DELETE"]) await fetch("/item",{method,headers:{"Content-Type":"application/json"},body:"{}"});
      const socket = new WebSocket("ws://"+location.host+"/events");
      socket.onopen=()=>socket.send("ping");
      socket.onmessage=e=>document.querySelector("button").textContent=e.data;
      fetch("http://127.0.0.1:${outside}/write",{method:"POST"}).catch(()=>{});
      new WebSocket("ws://127.0.0.1:${outside}/events");
    }</script>`;
  const server = createServer((req, res) => {
    if (req.url === "/login" && req.method === "POST") {
      sessions++;
      res.setHeader("Set-Cookie", "fixture=active; HttpOnly; SameSite=Lax; Path=/");
    } else if (req.url === "/item" && req.headers.cookie === "fixture=active") writes.push(req.method!);
    res.writeHead(204); res.end();
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, req) => {
    if (req.headers.cookie === "fixture=active") connections++;
    socket.on("message", data => { if (data.toString() === "ping") socket.send("Updated"); });
  });
  const origin = "http://127.0.0.1:" + await listen(server);
  const base = { owner: "one", url: origin + "/", viewport: {width: 480, height: 360}, html };
  const run = (input: DesignLiveInput) => host.interact({ ...base, input }, stop.signal);
  try {
    const input = { kind: "open", app: true } as const;
    expect(DesignRequestSchema.safeParse({ id: randomUUID(), type: "WORKSPACE_REQUEST", op: "design.preview.live",
      params: { workspaceId: randomUUID(), repository: "org/repo", directory: "Design", directoryId: "design_example",
        pageId: "home", itemId: "app", url: base.url, revision: "a".repeat(64), input } }).success).toBe(true);
    const opened = await run(input);
    const frame = await host.next(base.owner, opened.session!, stop.signal);
    expect(frame?.png).toBeTruthy();
    expect(frame?.png === opened.png).toBe(false);
    const clicked = await run({ kind: "click", session: opened.session!, x: 25, y: 25 });
    await expect.poll(() => connections).toBe(1);
    expect(writes).toEqual(["PUT","PATCH","DELETE"]);
    expect(sessions).toBe(1);
    await expect(host.next("other", clicked.session!, stop.signal)).rejects.toThrow();
    await expect(host.next(base.owner, opened.session!, stop.signal)).rejects.toThrow();
    const snap = await run({ kind: "capture", session: clicked.session!, point: { x: 25, y: 25 } });
    expect(snap.fragment).toContain("Updated");
    expect(foreign).toBe(0);
    await host.release(base.owner, snap.session!);
    await expect.poll(() => sockets.clients.size).toBe(0);
  } finally {
    stop.abort(); await host.dispose(); sockets.close();
    for (const app of [server, other]) { app.closeAllConnections(); app.close(); }
  }
}, 20_000);

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM)("extends an explicit live session across the normal pause and stops it on request", async () => {
  const host = new ChromiumPreview();
  const { signal } = new AbortController();
  const request = { owner: "watch", url: "http://127.0.0.1:5136/", viewport: { width: 300, height: 200 },
    html: '<body><script>setInterval(()=>document.body.textContent=Date.now(),100)</script></body>' };
  const run = (input: DesignLiveInput) => host.interact({ ...request, input }, signal);
  try {
    const page = await run({ kind: "open", app: true });
    const playing = await run({ kind: "watch", session: page.session!, enabled: true });
    await new Promise(resolve => setTimeout(resolve, 3200));
    expect((await host.next(request.owner, playing.session!, signal))?.png).toBeTruthy();
    const paused = await run({ kind: "watch", session: playing.session!, enabled: false });
    expect(await host.next(request.owner, paused.session!, signal)).toBeUndefined();
  } finally { await host.dispose(); }
}, 18000);
