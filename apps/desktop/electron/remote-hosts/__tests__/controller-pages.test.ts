import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { HostPreviews, type PreviewLine } from "../../../src/engine/host/previews";
import { HOST, startHarness, tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { ConnectOptions } from "../controller";
import type { PageConnection } from "../page-line";
import { pairWithHarness, socketCarrier, testController, type CarrierScript } from "./controller-fixtures";
import { serveThere } from "./page-world";

type Frame = Record<string, unknown>;
const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const clean of cleanups.splice(0).reverse()) await clean(); });
const ECHO = "const s=require('net').createServer(c=>{c.on('error',()=>{});c.on('data',b=>c.write(`<${b}>`))}).listen(0,'127.0.0.1',()=>console.log(s.address().port))";

/** A computer with a server on it, and this app connected to it over its real session. */
async function world({ offers = true, ...script }: CarrierScript & { offers?: boolean } = {}) {
  const h = await startHarness(tempDir(), { device: {} }), sent: Frame[] = [], previews = new HostPreviews();
  cleanups.push(async () => { previews.close(); await h.transport.stop(); h.pairings?.close(); h.db.close(); });
  let opened = 0;
  if (offers) {
    (h.adapter as unknown as { deps: { previews: HostPreviews } }).deps.previews = previews;
    // Whose workspace it is, is what host-previews.test.ts is about.
    h.adapter.openPreviews = (_: RemotePrincipal, line: PreviewLine) => {
      const channel = previews.open({ ...line, who: () => ({ account: "arun" }), right: async () => ({ refused: () => null }) });
      return { take: channel.take.bind(channel), close: channel.close.bind(channel), read: () => { opened += 1; return { ok: true, result: { version: 1 } }; } };
    };
  }
  const open = socketCarrier(() => h.socketPath, undefined, { ...script, outbound: frame => { sent.push(frame); return script.outbound?.(frame); } });
  const c = await testController(open);
  await pairWithHarness(h, c, { web: ["read"] });
  const connect = async (options: ConnectOptions = {}) => {
    const outcome = await c.controller.connect(HOST, { announce: ["operation-catalog"], ...options });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.reading));
    cleanups.push(() => outcome.session.close());
    return outcome.session;
  };
  return { controller: c.controller, connect, open, sent, opened: () => opened, of: (type: string) => sent.filter(frame => frame.type === type), asked: (operation: string) => sent.filter(frame => (frame.request as Frame | undefined)?.operation === operation).length };
}
const why = (connection: PageConnection) => once(connection, "error").catch(error => [error]).then(([error]) => (error as { reason: string }).reason);
const says = async (connection: PageConnection, text: string) => { connection.on("error", () => {}).write(text); const [answer] = await once(connection, "data"); return String(answer); };

it("reaches a server on the other computer over the session that is there anyway, and asks once", async () => {
  const w = await world(), port = await serveThere(ECHO, clean => cleanups.push(clean)), session = await w.connect();
  expect(w.asked("previews.open")).toBe(0);
  const [line, same] = await Promise.all([session.pages(), session.pages()]);
  expect([same === line, await session.pages() === line, w.opened(), w.asked("previews.open"), w.asked("session.operations")]).toEqual([true, true, 1, 1, 1]);
  const id = randomUUID();
  expect(await Promise.all(["one", "two"].map(text => says(line.connect(id, port), text)))).toEqual(["<one>", "<two>"]);
  expect(session.closed).toBe(false);
  // It ends with the session, and says so.
  const open = line.connect(id, port);
  await once(open, "connect");
  const ends = why(open);
  session.close();
  expect([await ends, line.closed]).toEqual(["offline", true]);
  await expect(session.pages().then(({ closed }) => closed)).resolves.toBe(true);
});

it("sends no page's frame to a computer that doesn't offer pages, or never said what it offers", async () => {
  const w = await world({ offers: false });
  await expect((await w.connect()).pages()).rejects.toMatchObject({ reason: "unavailable" });
  const older = await w.connect({ announce: [] });
  await expect(older.pages()).rejects.toMatchObject({ reason: "unavailable" });
  expect([w.asked("previews.open"), w.of("preview"), older.closed]).toEqual([0, [], false]);
});

it("tries again after an answer that said no", async () => {
  let no = true;
  const w = await world({ inbound: frame => frame.type === "result" && no && w.sent.some(({ id, request }) => id === frame.id && (request as Frame | undefined)?.operation === "previews.open")
    ? [{ ...frame, result: { ok: false, reason: "expired" } }] : "pass" });
  const session = await w.connect();
  await expect(session.pages()).rejects.toMatchObject({ reason: "offline" });
  no = false;
  expect((await session.pages()).closed).toBe(false);
});

it("holds everything back while the account is being checked, without ending the connection", async () => {
  const w = await world(), port = await serveThere(ECHO, clean => cleanups.push(clean));
  let may = true;
  const session = await w.connect({ mayDispatch: () => may }), line = await session.pages();
  may = false;
  const answer = says(line.connect(randomUUID(), port), "hi");
  await new Promise(done => setTimeout(done, 60));
  expect(w.of("preview")).toEqual([]);
  may = true;
  expect([await answer, session.closed]).toEqual(["<hi>", false]);
});

it("ends a connection whose computer sends a page's frame that nobody asked for, or that is none", async () => {
  const said = vi.spyOn(console, "warn").mockImplementation(() => {});
  let extra: Frame | null = null;
  const w = await world({ inbound: frame => frame.type === "result" && extra ? [frame, extra] : "pass" });
  const session = await w.connect();
  extra = { type: "preview", parts: [{ kind: "opened", id: 1 }] };
  await session.read("workspace.list");
  expect(session.closed).toBe(true);
  extra = null;
  const next = await w.connect(), line = await next.pages();
  extra = { type: "preview", parts: "none" };
  await next.read("workspace.list");
  expect([next.closed, line.closed]).toEqual([true, true]);
  expect(said.mock.calls.flat().filter(text => String(text).includes("bad-preview"))).toHaveLength(2);
});

it("clears what pages kept here with a computer that is forgotten or gone for this person, and tries a clear again that failed", async () => {
  const w = await world(), cleared: string[] = [];
  let fails = true;
  w.controller.clearPages = hostId => { cleared.push(hostId); if (fails) throw new Error("full"); };
  const session = await w.connect();
  session.close();
  await session.ended;
  expect(cleared).toEqual([]);
  w.controller.accessRevoked(HOST);
  expect(cleared).toEqual([HOST]);
  fails = false;
  w.controller.forget(HOST);
  // Once for the one that failed, once for this computer.
  expect([cleared.length > 1, new Set(cleared), w.controller.paired()]).toEqual([true, new Set([HOST]), []]);
});
