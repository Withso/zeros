import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { WorkerRoute } from "../worker-connection.js";
import { fileLinkDialer, FileLinkTransient, FileLinkWorkerError } from "./worker-session.js";

let server: WebSocketServer | undefined;
afterEach(async () => { await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()); server = undefined; });

/** A worker's bridge on loopback: it records what arrives and answers through `reply`. */
async function worker(features: string, reply: (socket: WebSocket, message: Record<string, any>) => void) {
  const received: Record<string, any>[] = [], headers: Record<string, string | string[] | undefined>[] = [];
  server = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: protocols => [...protocols][0] ?? false });
  server.on("headers", list => { list.push(`X-Zeros-Worker-Features: ${features}`); });
  server.on("connection", (socket, request) => {
    headers.push(request.headers);
    socket.on("message", data => { const message = JSON.parse(String(data)); received.push(message); reply(socket, message); });
  });
  await new Promise(resolve => server!.once("listening", resolve));
  const route = { workspace: { id: randomUUID(), state: "running" }, accessEpoch: "3", bootId: randomUUID(),
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, token: "synthetic-port-credential" } as unknown as WorkerRoute;
  return { route, received, headers };
}
const answer = (socket: WebSocket, clientId: string, frame: object) => socket.send(JSON.stringify({ t: "frame", clientId, frame }));

it("opens one link client with a control grant, then reads and writes through it", async () => {
  const sha256 = "a".repeat(64);
  const { route, received, headers } = await worker("sync-v1,file-link-v1", (socket, message) => {
    if (message.t === "link-open") answer(socket, message.clientId, { type: "ENGINE_READY", source: "engine" });
    if (message.t === "frame" && message.frame.op === "sync.readPaths") answer(socket, message.clientId, { type: "WORKSPACE_RESPONSE",
      requestId: message.frame.id, result: { state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256,
        ...(message.frame.params.contents === false ? {} : { content: "x" }) }] } });
    if (message.t === "frame" && message.frame.op === "file.write") answer(socket, message.clientId, { type: "WORKSPACE_RESPONSE",
      requestId: message.frame.id, result: { kind: "success", path: "a", bytes: 1 } });
  });
  const minted: string[] = [];
  const connection = await fileLinkDialer((id, boot) => { minted.push(`${id}/${boot}`); return "control-grant"; })(route, new AbortController().signal);
  expect(connection.supported).toBe(true);
  expect(minted).toEqual([`${route.workspace.id}/${route.bootId}`]);
  expect(headers[0]!["x-zeros-worker-auth"]).toBe("control-grant");
  const link = await connection.open("v1.eA.eA", ["a"]);
  expect(await link.read(["a"], 10)).toEqual({ state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256, content: "x" }] });
  expect(await link.digests(["a"])).toEqual({ state: "ready", files: [{ path: "a", kind: "text", bytes: 1, sha256 }] });
  expect(link.started).toBeUndefined();
  expect(await link.write({ path: "a", mirrorText: "y", expectedSha256: sha256 })).toEqual({ kind: "success", path: "a", bytes: 1 });
  connection.close();
  await new Promise(resolve => setTimeout(resolve, 50));
  const clientId = received[0]!.clientId;
  expect(received.map(message => message.t)).toEqual(["link-open", "frame", "frame", "frame", "close"]);
  expect(received[0]).toEqual({ t: "link-open", clientId, grant: "v1.eA.eA", paths: ["a"] });
  expect(received[1]!.frame).toMatchObject({ source: "browser", type: "WORKSPACE_REQUEST", op: "sync.readPaths", params: { paths: ["a"], maxBytes: 10 } });
  expect(received[2]!.frame).toMatchObject({ op: "sync.readPaths", params: { paths: ["a"], contents: false } });
  expect(received[2]!.frame.params).not.toHaveProperty("maxBytes");
  expect(received[3]!.frame).toMatchObject({ op: "file.write", params: { path: "a", mirrorText: "y", expectedSha256: sha256 } });
  expect(received.every(message => message.t !== "open" && message.t !== "config")).toBe(true);
});

it("lists folders and opens the files beside them on one connection with file-link-v2, and sends an older worker neither", async () => {
  const { route, received } = await worker("file-link-v1,file-link-v2", (socket, message) => {
    if (message.t === "link-open") answer(socket, message.clientId, { type: "ENGINE_READY" });
    if (message.t === "frame") answer(socket, message.clientId, { type: "WORKSPACE_RESPONSE", requestId: message.frame.id, result: message.frame.op === "sync.listFolder"
      ? message.frame.params.folder === "docs" ? { state: "ready", files: ["docs/[id].md"], refused: ["docs/.env"] } : { state: "too-many" }
      : { state: "ready", files: [{ path: "docs/[id].md", kind: "changing" }] } });
  });
  const connection = await fileLinkDialer(() => "control-grant")(route, new AbortController().signal);
  expect(connection.folders).toBe(true);
  expect(await connection.list("v1.eA.eA", ["docs", "large"])).toEqual([{ state: "ready", files: ["docs/[id].md"], refused: ["docs/.env"] }, { state: "too-many" }]);
  expect(await (await connection.open("v1.eB.eB", ["docs/[id].md"])).digests(["docs/[id].md"])).toEqual({ state: "ready", files: [{ path: "docs/[id].md", kind: "changing" }] });
  expect(await (await connection.open("v1.eC.eC", ["docs/[id].md"])).started!(["docs/[id].md"])).toEqual({ state: "ready", files: [{ path: "docs/[id].md", kind: "changing" }] });
  expect(received.at(-1)!.frame).toMatchObject({ op: "sync.readPaths", params: { paths: ["docs/[id].md"], start: true } });
  const opens = received.filter(message => message.t === "link-open");
  expect(opens).toEqual([{ t: "link-open", clientId: opens[0]!.clientId, grant: "v1.eA.eA", v: 2, folders: ["docs", "large"] },
    { t: "link-open", clientId: opens[1]!.clientId, grant: "v1.eB.eB", v: 2, paths: ["docs/[id].md"] },
    { t: "link-open", clientId: opens[2]!.clientId, grant: "v1.eC.eC", v: 2, paths: ["docs/[id].md"] }]);
  expect(opens[0]!.clientId).not.toBe(opens[1]!.clientId);
  connection.close();
  await expect.poll(() => received.filter(message => message.t === "close").map(message => message.clientId)).toEqual(opens.map(message => message.clientId));
  await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined;
  const older = await worker("file-link-v1", () => {}), old = await fileLinkDialer(() => "control-grant")(older.route, new AbortController().signal);
  expect([old.supported, old.folders]).toEqual([true, false]);
  old.close();
});

it("reports a worker without file-link-v1, and refuses replies outside the contract or the worker's errors", async () => {
  const old = await worker("sync-v1", () => {});
  const unsupported = await fileLinkDialer(() => "control-grant")(old.route, new AbortController().signal);
  expect(unsupported.supported).toBe(false);
  unsupported.close();
  await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined;
  const { route } = await worker("file-link-v1", (socket, message) => {
    if (message.t === "link-open") answer(socket, message.clientId, { type: "ENGINE_READY" });
    if (message.t !== "frame") return;
    answer(socket, message.clientId, message.frame.op === "file.write"
      ? { type: "WORKSPACE_ERROR", requestId: message.frame.id, code: "FILE_LINK_REFUSED", message: "Outside the link." }
      : { type: "WORKSPACE_RESPONSE", requestId: message.frame.id, result: { state: "ready", files: [] } });
  });
  const connection = await fileLinkDialer(() => "control-grant")(route, new AbortController().signal);
  const link = await connection.open("v1.eA.eA", ["a"]);
  await expect(link.read(["a"], 10)).rejects.toMatchObject({ constructor: FileLinkWorkerError, code: "invalid_reply" });
  await expect(link.write({ path: "a", mirrorText: "y", expectedMissing: true })).rejects.toMatchObject({ constructor: FileLinkWorkerError, code: "FILE_LINK_REFUSED" });
  connection.close();
});

it("treats a silent worker, a closed connection and an aborted pass as transient", async () => {
  const { route } = await worker("file-link-v1", (socket, message) => {
    if (message.t === "link-open") answer(socket, message.clientId, { type: "ENGINE_READY" });
    if (message.t === "frame" && message.frame.params.path === "close") socket.close();
  });
  const quiet = await fileLinkDialer(() => "control-grant", { requestTimeoutMs: 50 })(route, new AbortController().signal);
  const silent = await quiet.open("v1.eA.eA", ["a"]);
  await expect(silent.read(["a"], 10)).rejects.toBeInstanceOf(FileLinkTransient);
  const connection = await fileLinkDialer(() => "control-grant")(route, new AbortController().signal);
  const link = await connection.open("v1.eA.eA", ["close"]);
  // A write whose reply never comes back may have landed: transient, and the sending digest reconciles it.
  await expect(link.write({ path: "close", mirrorText: "y", expectedMissing: true })).rejects.toBeInstanceOf(FileLinkTransient);
  const pass = new AbortController();
  const aborted = await fileLinkDialer(() => "control-grant")(route, pass.signal);
  const pending = (await aborted.open("v1.eA.eA", ["a"])).read(["a"], 10);
  pass.abort();
  await expect(pending).rejects.toBeInstanceOf(FileLinkTransient);
  await expect(fileLinkDialer(() => "control-grant")({ ...route, url: "https://user@route.example.test/" } as WorkerRoute, new AbortController().signal))
    .rejects.toBeInstanceOf(FileLinkTransient);
});

it.each([[502, true], [504, true], [302, true], [404, true], [401, true], [503, false], [500, false]])("tells whether a dial refused with %i may be the address's fault", async (status, address) => {
  const { route } = await worker("", () => {});
  server!.options.verifyClient = (_info, done) => done(false, status);
  await expect(fileLinkDialer(() => "control-grant")(route, new AbortController().signal)).rejects.toMatchObject({ name: "Error", address });
});
it("blames no address for a connection that broke, or for a route that cannot be dialed", async () => {
  const { route } = await worker("file-link-v1", socket => socket.close());
  const connection = await fileLinkDialer(() => "control-grant")(route, new AbortController().signal);
  await expect(connection.open("v1.eA.eA", ["a"])).rejects.toMatchObject({ address: false });
  await expect(fileLinkDialer(() => "control-grant")({ ...route, bootId: null }, new AbortController().signal)).rejects.toMatchObject({ address: false });
  await expect(fileLinkDialer(() => "control-grant")(route, AbortSignal.abort())).rejects.toMatchObject({ address: false });
});
