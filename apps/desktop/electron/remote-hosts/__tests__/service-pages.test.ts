import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { HOST, startHarness, tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { HostPreviews } from "../../../src/engine/host/previews";
import { RemoteHostsService, type RemoteHostsIdentity } from "../service";
import { pairWithHarness, socketCarrier, testController } from "./controller-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const OWNER = { contents: 1, document: 0, appWindow: true }, ARUN = { account: "arun", session: "one" };

/** The app's service, with an account that has one computer. */
async function world() {
  const h = await startHarness(tempDir(), { device: {} }), previews = new HostPreviews(), calls: unknown[][] = [];
  cleanups.push(async () => { previews.close(); await h.transport.stop(); h.pairings?.close(); h.db.close(); });
  (h.adapter as unknown as { deps: { previews: HostPreviews } }).deps.previews = previews;
  h.adapter.openPreviews = () => ({ take() {}, close() {}, read: () => ({ ok: true, result: { version: 1 } }) });
  const c = await testController(socketCarrier(() => h.socketPath), { account: ARUN.account });
  await pairWithHarness(h, c, { web: ["read"] });
  let identity: RemoteHostsIdentity | null = ARUN;
  const held = new Set([ARUN.account]);
  const service = new RemoteHostsService({
    controller: account => account === ARUN.account ? c.controller : null, authorizer: { entitled: () => true }, identity: () => identity, signedIn: account => held.has(account), emit: () => {},
    pages: { clear: (...asked) => { calls.push(["clear", ...asked]); }, keep: (...asked) => { calls.push(["keep", ...asked]); }, leave: (...asked) => { calls.push(["leave", ...asked]); }, moved: (...asked) => { calls.push(["moved", ...asked]); } },
  });
  cleanups.push(() => service.signingOut());
  const switchTo = (next: RemoteHostsIdentity | null) => {
    if (next) held.add(next.account); else held.clear();
    identity = next;
    service.accountChanged();
  };
  return { c, service, calls, switchTo, signOut: () => { service.signingOut(); identity = null; } };
}
const why = (line: Promise<unknown>) => line.then(() => null, error => (error as { reason: string }).reason);

it("finds the line of a computer that this very account is connected to, and of no other", async () => {
  const { service, signOut } = await world(), line = (account = "arun", hostId = HOST) => service.pageLine(account, hostId);
  expect(await why(line())).toBe("offline");
  service.setEnabled(OWNER, true);
  expect(await why(line())).toBe("offline");
  expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
  const open = await line();
  expect([open.closed, await line() === open]).toEqual([false, true]);
  expect(await Promise.all([why(line("priya")), why(line("arun", randomUUID()))])).toEqual(["offline", "offline"]);
  signOut();
  expect(await why(line())).toBe("offline");
  await expect.poll(() => open.closed).toBe(true);
});

it("lets only the app's own window ask for pages, and only the document that is there now", async () => {
  const { service, signOut } = await world();
  expect(service.pageOwner(OWNER)).toBeNull();
  service.setEnabled(OWNER, true);
  expect(service.pageOwner(OWNER)).toMatchObject({ account: "arun", contents: 1, document: 0 });
  // A page in a frame, an agent's page, and the window's next document.
  for (const change of [{ appWindow: false }, { contents: 2 }, { document: 1 }]) expect(service.pageOwner({ ...OWNER, ...change })).toBeNull();
  signOut();
  expect(service.pageOwner(OWNER)).toBeNull();
});

it("keeps what pages kept while a computer is only away, and clears it when it or a closed-off workspace is gone", async () => {
  const { c, service, calls } = await world();
  service.setEnabled(OWNER, true);
  // Whatever an earlier run left of other computers.
  expect(calls).toEqual([["keep", "arun", [HOST]]]);
  await service.connect(OWNER, HOST);
  await service.disconnect(OWNER, HOST);
  expect(calls).toHaveLength(1);
  const workspace = randomUUID();
  (service as unknown as { accessMoved(hostId: string, access: { changed: []; removed: string[] }): void }).accessMoved(HOST, { changed: [], removed: [workspace] });
  expect(calls.slice(1)).toEqual([["clear", "arun", HOST, [workspace]], ["moved", HOST, [], [workspace]]]);
  c.controller.forget(HOST);
  expect(calls.at(-1)).toEqual(["clear", "arun", HOST]);
});

it("says to the pages whether the person signed out, or only their window went or another account is in front", async () => {
  const { service, calls, signOut, switchTo } = await world(), left = () => calls.splice(0).filter(([what]) => what === "leave");
  service.setEnabled(OWNER, true);
  service.contentsEnded(OWNER.contents);
  expect(left()).toEqual([["leave", false]]);
  service.setEnabled(OWNER, true);
  switchTo({ account: "priya", session: "two" });
  expect(left()).toEqual([["leave", false]]);
  switchTo(ARUN);
  service.setEnabled(OWNER, true);
  signOut();
  expect(left()).toEqual([["leave", true]]);
  // From elsewhere, without a word to this app before.
  switchTo({ ...ARUN, session: "three" });
  service.setEnabled(OWNER, true);
  left();
  switchTo(null);
  expect(left()).toEqual([["leave", true]]);
});
