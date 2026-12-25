import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { REMOTE_GITHUB_STANDING_MS } from "@zeros/protocol/remote-github";
import type { HostGithubRepository } from "@zeros/protocol/remote-host-github";
import { GithubStandings, type GithubStandingsDeps } from "../github-standings";

const HOST = randomUUID(), OTHER = randomUUID(), DAY = 24 * 60 * 60_000, START = 1_800_000_000_000;
const row = (project: string, change: Partial<HostGithubRepository> = {}): HostGithubRepository => ({ repositoryId: project.split("/")[1]!, project, until: null, answer: null, ...change });

function setup(rows: HostGithubRepository[] = [row("me/web")], yes: string[] = []) {
  const there = new Map<string, HostGithubRepository[] | null | undefined>([[HOST, rows]]), agreed = new Set(yes), clock = { now: START };
  const zeros = { enabled: true, connected: true, away: false }, calls: string[] = [];
  const ask = vi.fn(async () => true);
  const allow = vi.fn(async (hostId: string, project: string | null) => {
    for (const each of there.get(hostId) ?? []) if (project === null || each.project === project) each.until = project === null ? null : clock.now + REMOTE_GITHUB_STANDING_MS;
    return true;
  });
  const agrees = vi.fn<GithubStandingsDeps["hosts"]["agreed"]>(async (_hostId, { project }, given) => {
    if (agreed.has(project)) return true;
    if (given && (given === "shown" || await given("Lab", "Site", project, true).catch(() => false))) agreed.add(project);
    return agreed.has(project);
  });
  const show = vi.fn(async (hostId: string) => { const rows = there.get(hostId); return rows && rows.map(each => ({ ...each })); });
  const standings = new GithubStandings({
    hosts: { connected: () => [...there.keys()], show, allow, agreed: agrees }, ask: () => ask, now: () => clock.now, wait: async ms => { clock.now += ms; },
    request: async (method, path) => {
      calls.push(`${method} ${path}`);
      if (zeros.away) throw new Error("away");
      if (path === "/v1/github/connection") return { status: 200, data: { enabled: true, connected: zeros.connected, login: "me" } };
      if (method !== "GET") zeros.enabled = method === "PUT";
      return { status: 200, data: { enabled: zeros.enabled } };
    },
  });
  return { standings, there, agreed, clock, zeros, calls, ask, allow, agrees, show, allowed: () => allow.mock.calls.map(([, project]) => project) };
}

it("signs again what the person agreed to, a day after the last time or once it ended, and nothing else", async () => {
  const soon = START + REMOTE_GITHUB_STANDING_MS - DAY;
  const s = setup([row("me/new"), row("me/yesterday", { until: soon - 1, answer: "works" }), row("me/ended", { until: soon + 1, answer: "ended" }),
    row("me/today", { until: soon + 1, answer: "works" }), row("me/unseen")], ["me/new", "me/yesterday", "me/ended", "me/today"]);
  await s.standings.connected(HOST);
  expect(s.allowed()).toEqual(["me/new", "me/yesterday", "me/ended"]);
  expect(s.ask).not.toHaveBeenCalled();
  // What came while it was looking is looked at too.
  s.there.set(HOST, [row("me/new")]);
  s.allow.mockClear();
  const first = s.standings.connected(HOST);
  s.there.set(HOST, [row("me/today")]);
  await Promise.all([first, s.standings.connected(HOST)]);
  expect(s.allowed()).toEqual(["me/new", "me/today"]);
});

it("signs nothing while the person has it switched off, and lets Zeros decide while it can't be reached", async () => {
  const s = setup([row("me/web")], ["me/web"]);
  s.zeros.enabled = false;
  await s.standings.connected(HOST);
  expect(s.allowed()).toEqual([]);
  s.zeros.away = true;
  await s.standings.connected(HOST);
  expect(s.allowed()).toEqual(["me/web"]);
});

it("asks once about a repository that came later, when the person works in it", async () => {
  const s = setup();
  await s.standings.connected(HOST);
  expect(s.ask).not.toHaveBeenCalled();
  await Promise.all([s.standings.used(HOST, "web"), s.standings.used(HOST, "web")]);
  expect(s.ask.mock.calls).toEqual([["Lab", "Site", "me/web", true]]);
  expect(s.allowed()).toEqual(["me/web"]);
  await s.standings.used(HOST, "web");
  // Neither one without a name on GitHub nor a computer that keeps no permissions.
  await s.standings.used(HOST, "docs");
  s.there.set(OTHER, null);
  await s.standings.used(OTHER, "web");
  expect([s.ask.mock.calls.length, s.allowed()]).toEqual([1, ["me/web"]]);

  const no = setup();
  no.ask.mockResolvedValue(false);
  await no.standings.used(HOST, "web");
  expect([no.ask.mock.calls.length, no.allowed()]).toEqual([1, []]);
});

it("doesn't ask while it couldn't work: switched off, without the GitHub App, or without an answer from Zeros", async () => {
  for (const zeros of [{ enabled: false }, { connected: false }, { away: true }]) {
    const s = setup();
    Object.assign(s.zeros, zeros);
    await s.standings.used(HOST, "web");
    expect([s.ask.mock.calls, s.allowed(), await s.standings.first(HOST)]).toEqual([[], [], []]);
    // Asked at the next connection, once it works.
    Object.assign(s.zeros, { enabled: true, connected: true, away: false });
    await s.standings.connected(HOST);
    await s.standings.used(HOST, "web");
    expect(s.ask).toHaveBeenCalledOnce();
  }
});

it("asks about a repository they already work in once they connected the GitHub App", async () => {
  const s = setup();
  s.zeros.connected = false;
  await s.standings.used(HOST, "web");
  await s.standings.used(HOST, "web");
  // Not at every message: the second one asked neither the computer nor Zeros.
  expect([s.show.mock.calls.length, s.ask.mock.calls]).toEqual([1, []]);
  s.zeros.connected = true;
  await s.standings.state();
  await s.standings.used(HOST, "web");
  await s.standings.used(HOST, "web");
  expect([s.ask.mock.calls.length, s.allowed()]).toEqual([1, ["me/web"]]);
});

it("uses a yes from Push at once", async () => {
  const s = setup([row("me/web")]);
  s.agreed.add("me/web");
  await s.standings.used(HOST, "web");
  expect([s.ask.mock.calls, s.allowed()]).toEqual([[], ["me/web"]]);
});

it("names what a new computer may use once it connected, and signs only after the person saw exactly that", async () => {
  const s = setup();
  const rows = [row("me/web"), row("me/api"), row("me/web", { repositoryId: "web-2" })];
  s.there.delete(HOST);
  s.show.mockImplementationOnce(async () => undefined).mockImplementationOnce(async () => { s.there.set(HOST, rows); return undefined; });
  expect(await s.standings.first(HOST)).toEqual(["me/web", "me/api"]);
  expect([s.agreed.size, s.allowed()]).toEqual([0, []]);
  s.there.set(HOST, [...rows, row("me/later")]);
  await s.standings.shown(HOST);
  expect([[...s.agreed], s.allowed()]).toEqual([["me/web", "me/api"], ["me/web", "me/api", "me/web"]]);
  // Once for each time that it was shown.
  await s.standings.shown(HOST);
  expect([s.allowed().length, s.ask.mock.calls]).toEqual([3, []]);

  s.there.delete(HOST);
  const began = s.clock.now;
  expect(await s.standings.first(HOST)).toEqual([]);
  expect(s.clock.now - began).toBe(15_000);
  // An organization's computer says at once that it has none.
  s.there.set(HOST, null);
  expect(await s.standings.first(HOST)).toEqual([]);
  expect(s.clock.now - began).toBe(15_000);
});

it("switches GitHub on and off for every computer that is connected", async () => {
  const s = setup([row("me/web")], ["me/web"]);
  s.there.set(OTHER, [row("me/api")]);
  await s.standings.connected(HOST);
  expect(await s.standings.set(false)).toEqual({ enabled: false, connected: true, login: "me" });
  expect(s.allow.mock.calls.slice(1)).toEqual([[HOST, null], [OTHER, null]]);
  expect(await s.standings.state()).toEqual({ enabled: false, connected: true, login: "me" });
  s.allow.mockClear();
  expect(await s.standings.set(true)).toMatchObject({ enabled: true });
  await vi.waitFor(() => expect(s.allow.mock.calls).toEqual([[HOST, "me/web"]]));
  s.zeros.away = true;
  await expect(s.standings.set(false)).rejects.toThrow();
  expect(s.allow).toHaveBeenCalledOnce();
});

it("keeps no Cancel that came quicker than anybody reads, such as the Enter of the next message", async () => {
  const s = setup(), said: unknown[] = [];
  s.agrees.mockImplementation(async (_hostId, { project }, given) => {
    if (typeof given === "function") said.push(await given("Lab", "Site", project, true).catch(() => "no answer"));
    return said.at(-1) === true;
  });
  for (const [after, answer] of [[800, false], [2_500, false], [800, true]] as const) {
    s.ask.mockImplementationOnce(async () => { s.clock.now += after; return answer; });
    await s.standings.connected(HOST);
    await s.standings.used(HOST, "web");
  }
  expect([said, s.allowed()]).toEqual([["no answer", false, true], ["me/web"]]);
});

it("asks nothing about a repository that works there already, by a yes on another device of the person", async () => {
  const s = setup([row("me/web", { until: START + DAY, answer: "works" }), row("me/api", { until: START + DAY, answer: "ended" })]);
  await s.standings.used(HOST, "web");
  expect(s.ask).not.toHaveBeenCalled();
  await s.standings.used(HOST, "api");
  expect(s.ask).toHaveBeenCalledOnce();
});
