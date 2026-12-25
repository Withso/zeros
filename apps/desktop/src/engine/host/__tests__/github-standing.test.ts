import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { REMOTE_GITHUB_STANDING_MS, remoteGithubSigned, type RemoteGithubStanding, type RemoteGithubUse } from "@zeros/protocol/remote-github";
import { generateDeviceKey, nodeRemoteCrypto } from "../device-keys";
import { HostGithubStanding } from "../github-standing";
import { openHostStateDb } from "../host-db";

const after: (() => void)[] = [];
afterEach(() => { for (const each of after.splice(0).reverse()) each(); });
const minutes = (count: number) => count * 60_000;

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), "github-standing-")), db = openHostStateDb(join(folder, "host.db"), { bootId: randomUUID() });
  after.push(() => rmSync(folder, { recursive: true, force: true }), () => db.close());
  const host = generateDeviceKey().signer, device = generateDeviceKey().signer, hostId = randomUUID(), profileId = randomUUID();
  const state = { now: 1_800_000_000_000, device: "counts" as "counts" | "waits" | "gone", repositories: ["me/web", "me/api"],
    reply: null as unknown, number: 0 };
  const uses: RemoteGithubUse[] = [], lines: string[] = [], came: Buffer[] = [], names: string[] = [], other = generateDeviceKey().signer, own = randomUUID(), others = randomUUID();
  const ask = vi.fn(async (signed: { payload: string; signature: string }) => {
    expect(nodeRemoteCrypto.verify(host.publicKey, remoteGithubSigned("use", signed.payload), signed.signature)).toBe(true);
    uses.push(JSON.parse(signed.payload));
    if (state.reply instanceof Error) throw state.reply;
    return Buffer.from(JSON.stringify(state.reply ?? { state: "token", token: `ghu_number_${++state.number}`, expiresInMs: minutes(9) }));
  });
  const open = () => {
    const standing = new HostGithubStanding({ db, signer: host, hostId, profileId, ask,
      deviceKey: id => id === own ? device.publicKey : id === others ? other.publicKey : undefined, device: key => key === device.publicKey ? state.device : "gone",
      repositories: () => state.repositories.map(project => ({ project, gitDir: `/code/${project}/.git` })), now: () => state.now, log: line => lines.push(line) });
    const changed = vi.fn();
    standing.onChange = changed;
    standing.onAccess = (name, token) => { came.push(token); names.push(name); };
    return { standing, changed };
  };
  const word = (change: Partial<RemoteGithubStanding> = {}, signer = device) => {
    const payload = JSON.stringify({ format: 1, hostId, profileId, project: "me/web", at: state.now, ...change });
    return { payload, deviceKey: signer.publicKey, signature: signer.sign(remoteGithubSigned("standing", payload)) };
  };
  /** The accesses in this computer's memory. */
  const held = () => came.filter(token => token.some(Boolean)).map(String);
  return { ...open(), open, db, state, ask, uses, lines, held, names, word, own, other, others, saved: () => db.prepare("SELECT project FROM host_github_standing").pluck().all() };
}

/** Allows "me/web" and waits until it was tried. */
async function allowed() {
  const f = fixture();
  expect(f.standing.allow(f.own, f.word(), f.state.repositories)).toEqual({ until: f.state.now + REMOTE_GITHUB_STANDING_MS });
  await f.standing.try();
  return f;
}

it("keeps only what this device signed for a repository of this computer", async () => {
  const f = fixture(), all = f.state.repositories;
  for (const word of [{ hostId: randomUUID() }, { profileId: randomUUID() }, { project: "me/else" }, { project: "me" }, { at: f.state.now + minutes(6) },
    { at: f.state.now - REMOTE_GITHUB_STANDING_MS }]) expect(f.standing.allow(f.own, f.word(word), all)).toBeNull();
  expect(f.standing.allow(f.own, f.word({}, f.other), all)).toBeNull();
  expect(f.standing.allow(f.others, f.word({}, f.other), all)).toBeNull();
  expect(f.standing.allow(f.own, { ...f.word(), payload: f.word({ project: "me/api" }).payload }, all)).toBeNull();
  expect(f.standing.allow(randomUUID(), f.word(), all)).toBeNull();
  // It is here, but this device may not push to it.
  expect(f.standing.allow(f.own, f.word(), ["me/api"])).toBeNull();
  for (const device of ["waits", "gone"] as const) {
    f.state.device = device;
    expect(f.standing.allow(f.own, f.word(), all)).toBeNull();
  }
  expect(f.saved()).toEqual([]);
  expect(f.ask).not.toHaveBeenCalled();
  f.state.device = "counts";
  expect(f.standing.allow(f.own, f.word(), all)).not.toBeNull();
  expect(f.saved()).toEqual(["me/web"]);
});

it("comes before this computer's own login only once Zeros has really given an access", async () => {
  const f = fixture();
  f.state.reply = { state: "refused", reason: "repository-refused" };
  f.standing.allow(f.own, f.word(), f.state.repositories);
  expect(f.standing.list()).toMatchObject([{ project: "me/web", answer: null }]);
  await f.standing.try();
  expect(f.standing.list()).toMatchObject([{ project: "me/web", answer: "repository-refused" }]);
  expect(f.standing.projects()).toEqual([]);
  // Not again and again, but again when the person says so, and after a while.
  await f.standing.try();
  expect(f.ask).toHaveBeenCalledTimes(1);
  f.state.reply = null;
  f.state.now += minutes(60);
  await f.standing.try();
  expect(f.standing.projects()).toEqual(["me/web"]);
  expect(f.changed).toHaveBeenCalled();
  // It stays so after a restart, and when the app signs the next one.
  const again = f.open().standing;
  expect(again.projects()).toEqual(["me/web"]);
  f.state.now += minutes(1);
  expect(again.allow(f.own, f.word(), f.state.repositories)).toEqual({ until: f.state.now + REMOTE_GITHUB_STANDING_MS });
  expect(again.projects()).toEqual(["me/web"]);
  expect(f.ask).toHaveBeenCalledTimes(2);
});

it("asks once for many commands, and anew before an access is too short", async () => {
  const f = await allowed(), first = f.state.now;
  expect(f.uses).toMatchObject([{ format: 1, at: first, standing: f.word() }]);
  const answers = await Promise.all([f.standing.access("me/web"), f.standing.access("ME/Web")]);
  expect(answers).toEqual(Array(2).fill({ state: "token", token: "ghu_number_1", expiresAt: first + minutes(9) }));
  f.state.now += minutes(6) + 1;
  expect(await Promise.all([f.standing.access("me/web"), f.standing.access("me/web")])).toMatchObject(Array(2).fill({ token: "ghu_number_2" }));
  expect(new Set(f.uses.map(use => use.operationId)).size).toBe(2);
  expect(f.held()).toEqual(["ghu_number_2"]);
});

it("asks each time for a push that goes on with a branch of GitHub's, and a no to that one changes nothing else", async () => {
  const f = await allowed();
  expect(await f.standing.access("me/web", undefined, "next")).toMatchObject({ state: "token", token: "ghu_number_2" });
  expect(await f.standing.access("me/web", undefined, "next")).toMatchObject({ state: "token", token: "ghu_number_3" });
  expect(f.uses.map(use => use.branch)).toEqual([undefined, "next", "next"]);
  f.lines.length = 0;
  f.state.reply = { state: "refused", reason: "default-branch" };
  expect(await f.standing.access("me/web", undefined, "main")).toEqual({ state: "refused", reason: "default-branch" });
  expect([f.standing.projects(), f.standing.list()[0]!.answer, f.lines]).toEqual([["me/web"], "works", []]);
  expect(await f.standing.access("me/web")).toMatchObject({ state: "token", token: "ghu_number_3" });
  expect(f.uses).toHaveLength(4);
  expect(await f.standing.access("me/api", undefined, "next")).toEqual({ state: "none" });
  expect(f.uses).toHaveLength(4);
});

it("asks for another one after GitHub turned this one down, and only for that one", async () => {
  const f = await allowed(), digest = (text: string) => import("node:crypto").then(({ createHash }) => createHash("sha256").update(text).digest("hex"));
  expect(await f.standing.access("me/web", await digest("ghu_number_0"))).toMatchObject({ token: "ghu_number_1" });
  expect(await f.standing.access("me/web", await digest("ghu_number_1"))).toMatchObject({ token: "ghu_number_2" });
});

it("gives nothing for a repository nobody allowed, one that left this computer, or after thirty days", async () => {
  const f = await allowed();
  expect(await f.standing.access("me/api")).toEqual({ state: "none" });
  f.state.repositories = ["me/api"];
  expect(await f.standing.access("me/web")).toEqual({ state: "none" });
  expect(f.held()).toEqual([]);
  f.state.repositories = ["me/web"];
  f.state.now += REMOTE_GITHUB_STANDING_MS;
  expect(f.standing.projects()).toEqual([]);
  expect(await f.standing.access("me/web")).toEqual({ state: "none" });
  expect(f.ask).toHaveBeenCalledTimes(1);
});

it("forgets what a device signed when that device is taken off this computer", async () => {
  const f = await allowed();
  // Zeros paused it or its list is too old: nothing works, and nothing is lost.
  f.state.device = "waits";
  f.standing.changed();
  expect(await f.standing.access("me/web")).toEqual({ state: "none" });
  expect(f.held()).toEqual([]);
  expect(f.saved()).toEqual(["me/web"]);
  f.state.device = "gone";
  f.standing.changed();
  expect(f.saved()).toEqual([]);
  f.state.device = "counts";
  f.standing.changed();
  expect(f.standing.list()).toEqual([]);
});

/** Two repositories, and both work. */
async function both() {
  const f = await allowed();
  f.standing.allow(f.own, f.word({ project: "me/api" }), f.state.repositories);
  await f.standing.try();
  expect(f.standing.projects()).toEqual(["me/api", "me/web"]);
  expect(f.held()).toHaveLength(2);
  f.changed.mockClear();
  return f;
}

it("names each access so that the one before it is still watched for", async () => {
  const f = await both();
  for (const project of ["me/web", "me/api", "me/web", "me/web"]) {
    f.state.now += minutes(7);
    await f.standing.access(project);
  }
  expect(f.names).toEqual([1, 3, 2, 4, 1, 2].map(number => `GitHub access ${number}`));
});

it("lets this computer's own login serve again when one permission has ended", async () => {
  const f = await both();
  f.state.now += minutes(7);
  f.state.reply = { state: "refused", reason: "ended" };
  expect(await f.standing.access("me/web")).toEqual({ state: "refused", reason: "ended" });
  expect([f.saved(), f.changed.mock.calls.length, f.lines]).toEqual([["me/api"], 1, ["GitHub for git and gh stopped: ended"]]);
});

it("forgets every permission and access once it hears that GitHub is switched off, but none that came after that", async () => {
  const f = await both();
  f.state.now += minutes(7);
  f.ask.mockImplementationOnce(async () => {
    f.state.now++;
    expect(f.standing.allow(f.own, f.word({ project: "me/api" }), f.state.repositories)).not.toBeNull();
    return Buffer.from(JSON.stringify({ state: "refused", reason: "switched-off" }));
  });
  expect(await f.standing.access("me/web")).toEqual({ state: "refused", reason: "switched-off" });
  expect(f.saved()).toEqual(["me/api"]);
  expect(f.changed).toHaveBeenCalled();
});

it("forgets every permission once Zeros says that it is off", async () => {
  const f = await both();
  f.state.now += minutes(7);
  f.state.reply = { state: "refused", reason: "switched-off" };
  expect(await f.standing.access("me/web")).toEqual({ state: "refused", reason: "switched-off" });
  expect([f.saved(), f.held(), f.standing.projects()]).toEqual([[], [], []]);
});

it("keeps the newest word for a repository, whichever comes last", async () => {
  const f = await allowed(), first = f.state.now, { until } = f.standing.list()[0]!;
  expect(f.standing.allow(f.own, f.word({ at: first - minutes(5) }), f.state.repositories)).toEqual({ until });
  expect(f.standing.allow(f.own, f.word({ at: first + minutes(1) }), f.state.repositories)).toEqual({ until: until + minutes(1) });
});

it("forgets an access as soon as its repository isn't here any more", async () => {
  const f = await both();
  f.state.repositories = ["me/api"];
  f.standing.changed();
  expect([f.held().length, f.standing.projects(), f.saved()]).toEqual([1, ["me/api"], ["me/api", "me/web"]]);
});

it("forgets them at once when the person's app says so, also an access that is still on its way", async () => {
  const f = await both(), answer = f.ask.getMockImplementation()!;
  f.standing.end();
  expect([f.saved(), f.held(), f.standing.projects(), f.changed.mock.calls.length]).toEqual([[], [], [], 1]);
  expect(await f.standing.access("me/web")).toEqual({ state: "none" });
  f.ask.mockImplementationOnce(async signed => { const reply = await answer(signed); f.standing.end(); return reply; });
  f.standing.allow(f.own, f.word(), f.state.repositories);
  await f.standing.try();
  expect([f.saved(), f.held()]).toEqual([[], []]);
});

it("keeps no access once the host stops", async () => {
  const f = await both(), answer = f.ask.getMockImplementation()!;
  f.state.now += minutes(7);
  f.ask.mockImplementationOnce(async signed => { const reply = await answer(signed); f.standing.stop(); return reply; });
  expect(await f.standing.access("me/web")).toEqual({ state: "refused", reason: "unavailable" });
  expect([f.held(), f.saved()]).toEqual([[], ["me/api", "me/web"]]);
});

it("needs its database no more once the host stops", async () => {
  const f = await allowed(), answer = f.ask.getMockImplementation()!;
  for (const reply of [null, { state: "refused", reason: "ended" }]) {
    const { standing } = f.open();
    f.state.now += minutes(11);
    f.state.reply = reply;
    f.db.prepare("UPDATE host_github_standing SET answer = NULL").run();
    f.ask.mockImplementationOnce(async signed => { const answered = await answer(signed); standing.stop(); if (reply) f.db.close(); return answered; });
    standing.changed();
    await standing.try();
    await standing.try();
  }
  expect(f.held()).toHaveLength(1);
});

it("lets this computer's own login serve while Zeros is away, and tries again after a minute", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  after.push(() => { vi.useRealTimers(); });
  const f = await both(), minute = async () => { f.state.now += minutes(1); await vi.advanceTimersByTimeAsync(minutes(1)); }, asked = f.ask.mock.calls.length;
  f.state.now += minutes(7);
  f.state.reply = new Error("offline");
  expect(await f.standing.access("me/web")).toEqual({ state: "refused", reason: "unavailable" });
  // Only the one that was needed: nobody waited for the other yet.
  expect([f.standing.projects(), f.standing.away(), f.changed.mock.calls.length]).toEqual([["me/api"], ["me/web"], 1]);
  expect(f.standing.list()).toMatchObject([{ project: "me/api", answer: "works" }, { project: "me/web", answer: "works" }]);
  for (let count = 0; count < 3; count++) await minute();
  expect([f.ask.mock.calls.length - asked, f.changed.mock.calls.length, f.lines]).toEqual([4, 1, ["GitHub for git and gh stopped: unavailable"]]);
  f.state.reply = null;
  await minute();
  expect([f.standing.projects(), f.standing.away(), f.changed.mock.calls.length, vi.getTimerCount()]).toEqual([["me/api", "me/web"], [], 2, 0]);
  expect(await f.standing.access("me/web")).toMatchObject({ state: "token" });
  expect(f.ask.mock.calls.length - asked).toBe(5);
  // The person's app signs it anew just while it is tried again.
  const answer = f.ask.getMockImplementation()!;
  f.state.now += minutes(7);
  f.state.reply = new Error("offline");
  await f.standing.access("me/web");
  f.state.reply = null;
  f.ask.mockImplementationOnce(async signed => { const reply = await answer(signed); f.standing.allow(f.own, f.word(), f.state.repositories); return reply; });
  await minute();
  expect([f.standing.projects(), f.changed.mock.calls.length]).toEqual([["me/api", "me/web"], 4]);
});

it("tries one that doesn't work again by itself: soon after an outage, later after a no", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  after.push(() => { vi.useRealTimers(); });
  const f = fixture(), pass = async (count: number) => { for (let at = 0; at < count; at += 10) { f.state.now += minutes(10); await vi.advanceTimersByTimeAsync(minutes(10)); } };
  f.state.reply = new Error("offline");
  f.standing.allow(f.own, f.word(), f.state.repositories);
  await f.standing.try();
  await pass(20);
  expect([f.ask.mock.calls.length, f.standing.projects()]).toEqual([3, []]);
  f.state.reply = null;
  await pass(10);
  expect([f.ask.mock.calls.length, f.standing.projects(), vi.getTimerCount()]).toEqual([4, ["me/web"], 0]);
  f.state.reply = { state: "refused", reason: "repository-refused" };
  await pass(10);
  expect(await f.standing.access("me/web")).toMatchObject({ state: "refused" });
  await pass(50);
  expect([f.ask.mock.calls.length, f.standing.projects()]).toEqual([5, []]);
  f.state.reply = null;
  await pass(10);
  expect([f.ask.mock.calls.length, f.standing.projects()]).toEqual([6, ["me/web"]]);
  f.state.reply = new Error("offline");
  f.standing.allow(f.own, f.word({ project: "me/api" }), f.state.repositories);
  await f.standing.try();
  expect(vi.getTimerCount()).toBe(1);
  f.standing.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("tries at once, and once, after somebody corrected this computer's clock", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  after.push(() => { vi.useRealTimers(); });
  const f = await allowed(), day = minutes(24 * 60);
  f.state.now += day * 29;
  f.state.reply = { state: "refused", reason: "computer-clock-wrong" };
  await f.standing.access("me/web");
  f.state.now -= day * 29;
  f.standing.changed();
  await f.standing.try();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.ask).toHaveBeenCalledTimes(3);
  f.state.reply = null;
  f.state.now += minutes(60);
  await vi.advanceTimersByTimeAsync(minutes(60));
  expect(f.standing.projects()).toEqual(["me/web"]);
});

it("keeps the permission through an outage", async () => {
  const f = await allowed();
  for (const reply of [new Error("offline"), { state: "token" }, { nonsense: true }]) {
    f.state.now += minutes(7);
    f.state.reply = reply;
    expect(await f.standing.access("me/web")).toEqual({ state: "refused", reason: "unavailable" });
  }
  expect([f.standing.projects(), f.standing.away(), f.saved()]).toEqual([[], ["me/web"], ["me/web"]]);
  f.state.reply = null;
  expect(await f.standing.access("me/web")).toMatchObject({ state: "token" });
  expect(f.standing.projects()).toEqual(["me/web"]);
});

it("hands out nothing that arrives after the device lost its place", async () => {
  const f = await allowed(), answer = f.ask.getMockImplementation()!;
  f.state.now += minutes(7);
  f.ask.mockImplementationOnce(async signed => { const reply = await answer(signed); f.state.device = "gone"; return reply; });
  expect(await f.standing.access("me/web")).toEqual({ state: "refused", reason: "ended" });
  expect(f.held()).toEqual([]);
});
