// What is left when something fails partway through a write, with a real host
// process, the app's own controller and service, and a local Relay. The
// host's receipts and its disk are read directly; the app's answer is the
// card its window would show.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_EDIT_CONTENT } from "../../../src/engine/host/fixture-provider";
import { each, kinds, recoveryWorld, type Kind, type Route } from "./recovery-fixture";

vi.setConfig({ testTimeout: 90_000 });
type World = Awaited<ReturnType<typeof recoveryWorld>>;
type Sent = Array<{ ok: boolean; reason?: string; operationId?: string }>;

/** One id per kind, in the order they were sent. */
const idsOf = (sent: Sent) => {
  const ids = sent.map(reply => reply.operationId!);
  expect(new Set(ids).size).toBe(kinds.length);
  return ids;
};
const unanswered = (sent: Sent) => expect(sent).toEqual(kinds.map(() => ({ ok: false, reason: "uncertain", operationId: expect.any(String) })));
const shown = (w: World, ids: string[]) => { const cards = w.cards(); return Object.fromEntries(ids.map((id, at) => [kinds[at], cards[id]?.state])); };
/** Neither the app's Retry nor asking again runs anything whose receipt the host holds. */
async function neverAgain(w: World, ids: string[]) {
  for (const id of ids) expect(await w.retry(id)).toMatchObject({ ok: false, reason: "not-unconfirmed" });
}
async function world(route: Route) {
  const w = await recoveryWorld(route);
  await w.pair();
  await w.connect();
  return w;
}

it.runIf(process.env.ZEROS_TEST_RECOVERY_BUN)("delivers approval when the engine finishes before the connector can send it", async () => {
  vi.stubEnv("ZEROS_TEST_PACE_PAIRING", "1");
  try {
    const w = await recoveryWorld("relay");
    expect(await w.pair()).toBeTruthy();
  } finally { vi.unstubAllEnvs(); }
});

it.runIf(process.env.ZEROS_TEST_RECOVERY_BUN)("tells a removed device that access ended when the engine finishes before the connector can send it", async () => {
  vi.stubEnv("ZEROS_TEST_PACE_PAIRING", "1");
  try {
    const w = await recoveryWorld("relay"), controllerId = await w.pair();
    await w.connect();
    expect(await w.admin({ op: "grants.revoke", controllerId })).toMatchObject({ ok: true });
    // It has no state while the device is connected.
    await expect.poll(() => w.hostState(), { timeout: 5_000 }).toBeTruthy();
    expect(w.hostState()).toBe("access-revoked");
  } finally { vi.unstubAllEnvs(); }
});

describe.skipIf(process.platform !== "linux").each(["direct", "relay"] as const)("a write that fails partway, over %s", route => {
  it("settles every kind of write whose reply was lost from the host's receipt, having run once", async () => {
    const w = await world(route);
    const work = await w.prepared();
    const flying = await w.inFlight(work, "ran");
    w.cut();
    const sent = await flying.replies();
    unanswered(sent);
    const ids = idsOf(sent);
    expect(shown(w, ids)).toEqual(each("no-reply"));
    w.lift();
    await w.connect();
    await neverAgain(w, ids);
    for (const [index, id] of ids.entries()) {
      if (kinds[index] === "prompt") {
        expect(await w.checkStatus(id)).toMatchObject({ ok: true, result: { state: "running", turnId: expect.any(String) } });
        expect(w.cards()[id]).toBeUndefined();
      } else await expect.poll(() => w.checkStatus(id)).toMatchObject({ ok: true, result: { state: "succeeded" } });
    }
    expect(w.cards()).toEqual({});
    expect(w.receipts(ids)).toEqual(ids.map(() => "succeeded"));
    for (const id of ids) expect(await w.resend(id)).toMatchObject({ ok: true, replayed: true });
    expect(w.cards()).toEqual({});
    expect(work.effects()).toEqual(each(1));
    // The turn whose start was never answered is the one still running: its owner finds its one prompt and answers it once.
    const [prompt, ...others] = (await w.pending()).filter(request => request.chatId === work.chatId);
    expect(others).toEqual([]);
    expect(await w.answer(prompt!)).toMatchObject({ ok: true, result: { answered: true } });
    await expect.poll(() => readFileSync(join(work.tree, "README.md"), "utf8")).toBe(FIXTURE_EDIT_CONTENT);
    expect(await w.answer(prompt!)).toMatchObject({ ok: false });
    w.expectControllerUntouched(work.text, work.chatId);
  });

  it.each([["claimed", 0], ["ran", 1]] as const)("keeps dispatched prompts delivered and other writes unknown after the host is killed once it %s", async (point, ran) => {
    const w = await world(route);
    const work = await w.prepared();
    const flying = await w.inFlight(work, point);
    await w.kill(flying.pid);
    const sent = await flying.replies();
    unanswered(sent);
    const ids = idsOf(sent);
    expect(shown(w, ids)).toEqual(each("no-reply"));
    expect(w.receipts(ids)).toEqual(ids.map(() => "accepted"));

    await w.startHost();
    await w.connect();
    const unknown = ids.filter((_, index) => !ran || kinds[index] !== "prompt");
    for (const id of unknown) expect(await w.checkStatus(id)).toMatchObject({ ok: true, result: { state: "unknown" } });
    if (ran) {
      const id = ids[kinds.indexOf("prompt")]!;
      const reply = await w.checkStatus(id);
      expect(reply).toMatchObject({ ok: true, result: { state: "running", turnId: expect.any(String) } });
      expect(w.cards()[id]).toBeUndefined();
      expect(await w.retry(id)).toMatchObject({ ok: false, reason: "unknown-operation" });
      const turnId = reply.result!.turnId;
      expect(await w.read("messages.window", work.dest, { chatId: work.chatId })).toMatchObject({
        ok: true, result: { entries: expect.arrayContaining([
          expect.objectContaining({ kind: "user", turnId, text: work.text }),
          expect.objectContaining({ kind: "done", turnId, stopReason: "interrupted" }),
        ]) },
      });
    }
    const cards = w.cards();
    for (const id of unknown) expect(cards[id]).toMatchObject({ state: "outcome-unknown", duplicateWarning: true });
    await neverAgain(w, unknown);
    for (const id of ids) expect(await w.resend(id)).toMatchObject({ ok: false, reason: "outcome-unknown" });
    // The forced resend above planted a second card even for the already settled prompt.
    if (ran) expect(await w.checkStatus(ids[kinds.indexOf("prompt")]!)).toMatchObject({ ok: true, result: { state: "running" } });
    expect(work.effects()).toEqual(each(ran));
    expect(w.receipts(ids)).toEqual(ids.map(() => "unknown"));
    // A create that finished is one workspace the app can open; one that never started left none.
    const listed = (await w.read("workspace.list", undefined)).result as { workspaces: unknown[] };
    expect(listed.workspaces).toHaveLength(w.worktrees().length);
    // The host still works, and the owner can put the unknown ones away.
    expect(await w.operate("checkout.create", work.dest, { path: "later.txt", text: "later\n" })).toMatchObject({ ok: true });
    for (const id of unknown) expect(w.dismiss(id)).toEqual({ ok: true });
    expect(w.cards()).toEqual({});
    w.expectControllerUntouched(work.text, work.chatId, "later\n");
  });

  it.each([["claimed", 0], ["ran", 1]] as const)("stops or keeps each write as its access ended once it %s, and never tells the app it knows", async (point, ran) => {
    const w = await world(route);
    const work = await w.prepared();
    const flying = await w.inFlight(work, point);
    const [{ controllerId }] = (await w.admin({ op: "grants.list" }) as { grants: Array<{ controllerId: string; revokedAt?: number }> }).grants.filter(grant => grant.revokedAt === undefined);
    expect(await w.admin({ op: "grants.revoke", controllerId: controllerId! })).toMatchObject({ ok: true });
    const sent = await flying.replies();
    unanswered(sent);
    const ids = idsOf(sent);
    w.lift();
    await expect.poll(() => w.receipts(ids), { timeout: 10_000 }).toEqual(ids.map(() => ran ? "succeeded" : "failed"));
    expect(work.effects()).toEqual(each(ran));
    expect(w.hostState()).toBe("access-revoked");
    expect(shown(w, ids)).toEqual(each("no-reply"));
    expect(await w.operate(...work.writes.edit)).toMatchObject({ ok: false, reason: "not-connected" });
    w.expectControllerUntouched(work.text, work.chatId);
  });

  it("finishes every write in flight while its owner changes what the device may bring", async () => {
    const w = await world(route);
    const work = await w.prepared();
    const flying = await w.inFlight(work, "claimed");
    const [grant] = (await w.admin({ op: "grants.list" }) as { grants: Array<{ controllerId: string }> }).grants;
    const { controllerId } = grant!;
    expect(await w.admin({ op: "preparation.allow", controllerId, preparation: { sources: ["https://git.example"], capabilities: ["read", "create-workspace"] } })).toMatchObject({ ok: true, grant: { epoch: 1 } });
    expect(await w.admin({ op: "preparation.withdraw", controllerId })).toMatchObject({ ok: true, grant: { epoch: 1 } });
    w.lift();
    expect(await flying.replies()).toEqual(kinds.map(() => expect.objectContaining({ ok: true })));
    await expect.poll(work.effects).toEqual(each(1));
    expect(w.cards()).toEqual({});
    const [prompt] = (await w.pending()).filter(request => request.chatId === work.chatId);
    expect(await w.answer(prompt!)).toMatchObject({ ok: true, result: { answered: true } });
  });

  it("leaves a write sent under an older grant unknown and dismissible, and runs nothing for it", async () => {
    const w = await world(route);
    const work = await w.prepared();
    const flying = await w.inFlight(work, "claimed");
    w.cut();
    expect(w.replaceGrant()).toMatchObject({ epoch: 2 });
    const sent = await flying.replies();
    unanswered(sent);
    const ids = idsOf(sent);
    w.lift();
    await w.connect();
    for (const id of ids) {
      expect(await w.checkStatus(id)).toMatchObject({ ok: false, reason: "identity-changed" });
      expect(await w.retry(id)).toMatchObject({ ok: false });
    }
    expect(work.effects()).toEqual(each(0));
    expect(w.receipts(ids)).toEqual(ids.map(() => "failed"));
    // The host can no longer be asked about them, so waiting for its answer must not be all the owner can do.
    const cards = w.cards();
    for (const id of ids) expect(cards[id]).toMatchObject({ state: "may-have-run", actions: expect.arrayContaining(["dismiss"]) });
    for (const id of ids) expect(w.dismiss(id)).toEqual({ ok: true });
    expect(await w.operate(...work.writes.edit)).toMatchObject({ ok: true });
    expect(work.effects()).toEqual({ ...each(0), edit: 1 });
  });

  it("never reaches one host's workspace through another, whichever side is asked", async () => {
    const a = await world(route);
    const work = await a.prepared();
    const b = await recoveryWorld("direct", { controllerDir: a.desktop, sealing: a.sealing });
    await b.pair();
    await b.connect();
    const theirs = await b.prepared();
    const before = { a: a.worktrees(), b: b.worktrees() };
    const others = kinds.filter((kind): kind is Exclude<Kind, "create"> => kind !== "create");
    for (const kind of others) {
      const [operation, , params] = theirs.writes[kind];
      const crossed = { kind: "workspace" as const, hostId: a.hostId, workspaceId: (theirs.dest as { workspaceId: string }).workspaceId };
      expect(await a.operate(operation, theirs.dest, params), kind).toMatchObject({ ok: false, reason: "wrong-host" });
      expect(await a.operate(operation, crossed, params), kind).toMatchObject({ ok: false, reason: "unknown-workspace" });
      // A controller that believed it: the host itself refuses, before any receipt.
      a.controller.learnWorkspaces(a.hostId, [{ workspaceId: crossed.workspaceId, repository: { repositoryId: "web" } }], false);
      const refused = await a.operate(operation, crossed, params);
      expect(refused, kind).toMatchObject({ ok: false, reason: "unknown-workspace", operationId: expect.any(String) });
      expect([...a.receipts([refused.operationId!]), ...b.receipts([refused.operationId!])]).toEqual(["none", "none"]);
      await a.read("workspace.list", undefined);
    }
    expect(await a.operate("workspace.create", { kind: "repository", hostId: b.hostId, repositoryId: "web" }, {})).toMatchObject({ ok: false, reason: "wrong-host" });
    expect(work.effects()).toEqual(each(0));
    expect(theirs.effects()).toEqual(each(0));
    expect({ a: a.worktrees(), b: b.worktrees() }).toEqual(before);
  });
});

describe.skipIf(process.platform !== "linux")("a request or a Relay lost partway", () => {
  it("runs a write that never arrived only when its owner retries it, once and under its own id", async () => {
    const w = await world("direct");
    const work = await w.prepared();
    const sent = await w.losing(async () => {
      const replies = kinds.map(kind => w.operate(...work.writes[kind]));
      await expect.poll(() => Object.keys(w.cards())).toHaveLength(kinds.length);
      await new Promise(resolve => setTimeout(resolve, 200));
      w.cut();
      return Promise.all(replies);
    });
    unanswered(sent);
    const ids = idsOf(sent);
    await w.connect();
    for (const id of ids) expect(await w.checkStatus(id)).toMatchObject({ ok: true, result: { state: "unconfirmed" } });
    expect(shown(w, ids)).toEqual(each("unconfirmed"));
    expect(work.effects()).toEqual(each(0));
    for (const id of ids) expect(await w.retry(id)).toMatchObject({ ok: true, operationId: id });
    for (const id of ids) expect(await w.retry(id)).toMatchObject({ ok: false, reason: "unknown-operation" });
    await expect.poll(work.effects).toEqual(each(1));
    expect(w.receipts(ids)).toEqual(ids.map(() => "succeeded"));
  });

  it.each(["claimed", "ran"] as const)("finishes each write once while Relay restarts after it %s, and settles it when the app is back", async point => {
    const w = await world("relay");
    const work = await w.prepared();
    const flying = await w.inFlight(work, point);
    await w.relay!.stop();
    const sent = await flying.replies();
    unanswered(sent);
    const ids = idsOf(sent);
    expect(shown(w, ids)).toEqual(each("no-reply"));
    // The host doesn't need Relay to finish what it accepted.
    w.lift();
    await expect.poll(() => w.receipts(ids), { timeout: 10_000 }).toEqual(ids.map(() => "succeeded"));
    await expect.poll(work.effects).toEqual(each(1));
    await w.restartRelay();
    await w.connect();
    await neverAgain(w, ids);
    for (const [index, id] of ids.entries()) expect(await w.checkStatus(id)).toMatchObject({
      ok: true, result: kinds[index] === "prompt" ? { state: "running", turnId: expect.any(String) } : { state: "succeeded" },
    });
    expect(w.cards()).toEqual({});
    expect(work.effects()).toEqual(each(1));
    w.expectControllerUntouched(work.text, work.chatId);
  });
});
