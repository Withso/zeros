// What a released desktop app asks of the server day by day, asked here in the same order and in the same made-up
// organization in which that release's own server was asked. Its answers are kept as shapes in
// released/desktop-answers-X.Y.Z.json. A server from main has to answer each with the same status, and with every field
// the app got then, of the same kind. `released-clients.integration.test.ts` checks a few of them with the app's own parsers;
// most of the app reads its answers without one, and would only show nothing.
//
// For a new release, on its own commit: RELEASED_ANSWERS=X.Y.Z and TEST_DATABASE_URL set, run this file. It writes the shapes.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture } from "../cloud/execution/test-fixture.js";
import { createRoutes } from "../routes.js";

type Shape = string | [] | [Shape] | { [key: string]: Shape };
type Answer = { id: string; status: number; shape: Shape };
const folder = new URL("./released/", import.meta.url), NAME = /^desktop-answers-(\d+\.\d+\.\d+)\.json$/;
const SETUPS = {
  running: { options: { teamOwnership: true }, running: true },
  readyCopies: { options: { teamOwnership: true, readyCopies: true, botsEnabled: true }, running: false },
};
/** The app reads these with parsers that refuse a field they don't know. */
const STRICT = /^(device|mac|grant)\./;

/** One row stands for a list. */
function shapeOf(value: unknown): Shape {
  if (Array.isArray(value)) return value.length ? [shapeOf(value[0])] : [];
  if (value === null) return "null";
  return typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, shapeOf(field)])) : typeof value;
}

/** What the released app would miss. An empty list or a null then says nothing about what stands there now. */
function missing(then: Shape, now: Shape, strict: boolean, at = "answer"): string[] {
  if (then === "null" || Array.isArray(then) && !then.length && Array.isArray(now)) return [];
  if (typeof then === "string" || typeof now === "string") return then === now ? [] : [`${at} was ${typeof then === "string" ? then : "an object"}`];
  if (Array.isArray(then) || Array.isArray(now)) return !Array.isArray(then) || !Array.isArray(now) ? [`${at} changed its kind`]
    : now.length ? missing(then[0]!, now[0]!, strict, at + "[]") : [`${at} has no row, so it shows nothing`];
  return [...Object.entries(then).flatMap(([key, field]) => key in now ? missing(field, now[key]!, strict, `${at}.${key}`) : [`${at}.${key} is gone`]),
    ...strict ? Object.keys(now).filter(key => !(key in then)).map(key => `${at}.${key} is new, and the app refuses it`) : []];
}

async function answers(pool: pg.Pool, { options, running }: (typeof SETUPS)[keyof typeof SETUPS]): Promise<Answer[]> {
  const f = await executionFixture(pool, options);
  f.app.route("/", createRoutes(pool));
  const github = f.fetcher.getMockImplementation()!;
  f.fetcher.mockImplementation(async (value, init) => {
    const { pathname } = new URL(String(value)), head = { name: "main", commit: { sha: "a".repeat(40) } };
    if (pathname.endsWith("/branches")) return Response.json([head]);
    return pathname.endsWith("/branches/main") ? Response.json(head) : github(value, init);
  });
  await f.login();
  if (running) { await f.activate(); await f.hello(); }
  const org = f.organizationId, ws = f.workspace.id, repo = f.workspace.repository, chat = "contract-chat";
  const { rows: [{ slug }] } = await pool.query("SELECT slug FROM organizations WHERE id=$1", [org]) as { rows: [{ slug: string }] };
  await f.call(`/v1/cloud-v2/organizations/${org}/repository-icons?repository=${repo}`, "PUT", { icon: { kind: "lucide", value: "rocket" } });
  const { computers } = f.cp.routes, build = await computers.enqueue(org, f.creator.id, { repositories: [{ repository: repo, branch: "main" }] });
  await computers.claim();
  await computers.activate(build.id, "contract-snapshot");
  for (const id of ["message-1", "message-2"]) await f.cp.store.writeHistory(ws, { chats: [{ id: chat }], messages: { chatId: chat,
    rows: [{ msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text: id, createdAt: 1 }) }] } });
  const share = { "X-Zeros-Team-Sharing": "1", "X-Zeros-Team-Ownership": "1" }, w = `/v1/cloud-v2/workspaces/${ws}`, o = `/v1/cloud-v2/organizations/${org}`;
  const got: Answer[] = [];
  const ask = async (id: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await f.call(path, method, body, f.creator, { ...body !== undefined && { "Idempotency-Key": randomUUID() }, ...headers }), text = await response.text();
    const answer: unknown = text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
    got.push({ id, status: response.status, shape: shapeOf(answer) });
    return answer;
  };
  // Account and organization
  await ask("me", "GET", "/v1/me");
  await ask("org.settings", "GET", `/v1/organizations/${org}/settings?scope=*`);
  await ask("team.settings", "GET", `/v1/teams/${org}/settings?scope=*`);
  await ask("team.members", "GET", `/v1/teams/${org}/members`);
  await ask("org.members", "GET", `/v1/organizations/${org}/members`);
  await ask("team.invitations", "GET", `/v1/teams/${org}/invitations`);
  await ask("team.invite", "POST", `/v1/teams/${org}/invitations`, { email: "somebody@example.test", role: "member" });
  await ask("team.rename", "PATCH", `/v1/teams/${org}`, { name: "Renamed" });
  await ask("org.create", "POST", "/v1/organizations", { name: "Another" });
  // Cloud: reading
  await ask("ws.list", "GET", `/v1/cloud-v2/workspaces?organizationId=${org}&archived=include&limit=200`, undefined, share);
  await ask("ws.list.plain", "GET", `/v1/cloud-v2/workspaces?organizationId=${org}`);
  const one = await ask("ws.get", "GET", w, undefined, share) as { workspace?: { number?: number } };
  await ask("ws.number", "GET", `/v1/cloud-v2/workspaces/by-number/${slug}/${one.workspace?.number ?? 1}`, undefined, share);
  for (const [op, params] of [["chats.list", {}], ["messages.window", { chatId: chat, limit: 50 }], ["messages.search", { query: "message" }]] as const)
    await ask("ws.history." + op, "POST", w + "/history", { op, params }, share);
  await ask("ws.macs", "GET", w + "/macs", undefined, share);
  await ask("ws.followers", "GET", w + "/followers?limit=200", undefined, share);
  await ask("org.computer", "GET", o + "/computer");
  await ask("org.script", "GET", o + "/computer/install-script");
  await ask("org.repositories", "GET", o + "/computer/repositories");
  await ask("org.bots", "GET", o + "/bots");
  await ask("org.icons", "GET", o + "/repository-icons");
  await ask("org.behavior", "GET", `${o}/repository-behavior?repository=${repo}&fields=review-effort,run-actions`);
  await ask("github.connection", "GET", `/v1/cloud-v2/github/connection?organizationId=${org}`);
  // Cloud: doing
  await ask("ws.prompt", "POST", w + "/prompts", f.prompt(undefined, { chatId: chat }), share);
  await ask("ws.prompts", "GET", `${w}/prompts?chatId=${chat}&after=0&includePayload=true`, undefined, share);
  await ask("ws.prompts.stop", "POST", w + "/prompts/stop", { chatId: chat, throughEpoch: "0" }, share);
  await ask("ws.connect", "POST", w + "/connect?wakePolicy=explicit", { wake: false }, { ...share, "X-Zeros-Client-Features": "workspace-repositories-v1" });
  await ask("ws.activity", "POST", w + "/activity", { kind: "file-edit", ageMs: 10 }, share);
  await ask("ws.rename", "POST", w + "/rename", { name: "Another name" }, share);
  await ask("ws.chat.edit", "POST", `${w}/chats/${chat}/edit`, { title: "Another title" }, share);
  for (const action of ["start", "stop", "restart", "archive"]) await ask("ws." + action, "POST", `${w}/${action}`, {}, share);
  await ask("ws.create.plain", "POST", "/v1/cloud-v2/workspaces", { organizationId: org, repository: repo });
  await ask("org.recipe", "PUT", o + "/computer/recipe", { repositories: [{ repository: repo }], revision: 0 });
  await ask("org.warm", "POST", o + "/computer/repositories/warm", { repository: repo });
  await ask("org.build", "POST", o + "/computer/builds", { repositories: [{ repository: repo, branch: "main" }] });
  await ask("org.script.save", "PUT", o + "/computer/install-script", { installScript: "echo ok", revision: 1 });
  // This Mac as the target of commands, and its files
  const deviceId = randomUUID(), instance = randomUUID();
  const registered = await ask("device.register", "PUT", `/v1/cloud-v2/devices/${deviceId}`, { requestId: randomUUID(), name: "Fixture Mac", capabilities: ["local-commands-v1"] }, { "X-Zeros-Device-Instance": instance }) as { device?: { registrationId?: string; instanceId?: string } };
  const device = { "X-Zeros-Device-Id": deviceId, "X-Zeros-Device-Registration": registered.device?.registrationId ?? "", "X-Zeros-Device-Instance": registered.device?.instanceId ?? instance };
  const sync = { ...device, "X-Zeros-Sync": "1", "X-Zeros-Sync-Wanted": "1" };
  await ask("device.heartbeat", "POST", `/v1/cloud-v2/devices/${deviceId}/heartbeat`, {}, device);
  await ask("device.connections", "GET", `/v1/cloud-v2/devices/${deviceId}/connections`, undefined, sync);
  await ask("mac.connect", "POST", `${w}/macs/${deviceId}/connect`, {}, device);
  await ask("mac.sync", "PUT", `${w}/macs/${deviceId}/sync`, { syncing: true, wanted: true }, sync);
  await ask("grant.sync", "POST", `${w}/sync/grant`, {}, sync);
  await ask("mac.disconnect", "POST", `${w}/macs/${deviceId}/disconnect`, {}, device);
  await ask("device.leave", "DELETE", `/v1/cloud-v2/devices/${deviceId}`, undefined, device);
  await ask("ws.delete", "DELETE", w, {}, share);
  await f.close();
  vi.unstubAllGlobals();
  return got;
}

const writes = process.env.RELEASED_ANSWERS;
(process.env.TEST_DATABASE_URL ? describe : describe.skip)("what released desktop apps ask day by day", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5000 }); });
  afterAll(() => pool.end());

  if (writes) it("is written down for " + writes, async () => {
    const kept = { version: 1, release: writes, setups: { running: await answers(pool, SETUPS.running), readyCopies: await answers(pool, SETUPS.readyCopies) } };
    writeFileSync(new URL(`desktop-answers-${writes}.json`, folder), JSON.stringify(kept, null, 1) + "\n");
  }, 60_000);
  else for (const file of readdirSync(folder).filter(name => NAME.test(name))) {
    const kept = JSON.parse(readFileSync(new URL(file, folder), "utf8")) as { setups: Record<keyof typeof SETUPS, Answer[]> };
    it.each(["running", "readyCopies"] as const)(`is answered as ${NAME.exec(file)![1]} knows it (%s)`, async setup => {
      const now = new Map((await answers(pool, SETUPS[setup])).map(answer => [answer.id, answer]));
      expect(kept.setups[setup].flatMap(then => {
        const answer = now.get(then.id);
        if (answer?.status !== then.status) return [`${then.id}: ${then.status} is now ${answer?.status}`];
        return missing(then.shape, answer.shape, STRICT.test(then.id)).map(what => `${then.id}: ${what}`);
      })).toEqual([]);
    }, 30_000);
  }
});

it("notices what a released app would miss, and nothing else", () => {
  const then = shapeOf({ id: "a", none: null, empty: [], rows: [{ n: 1 }] });
  expect(missing(then, shapeOf({ id: "b", none: "now there", empty: [1], rows: [{ n: 2, more: true }], more: 1 }), false)).toEqual([]);
  expect(missing(then, shapeOf({ id: "b", none: null, empty: [], rows: [{ n: 2 }], more: 1 }), true)).toEqual(["answer.more is new, and the app refuses it"]);
  for (const [now, what] of [[{ none: null, empty: [], rows: [{ n: 1 }] }, "answer.id is gone"], [{ id: 1, none: null, empty: [], rows: [{ n: 1 }] }, "answer.id was string"],
    [{ id: "a", none: null, empty: [], rows: [] }, "answer.rows has no row, so it shows nothing"], [{ id: "a", none: null, empty: [], rows: [{ n: null }] }, "answer.rows[].n was number"],
    [{ id: "a", none: null, empty: [], rows: {} }, "answer.rows changed its kind"]] as const) expect(missing(then, shapeOf(now), false)).toEqual([what]);
});
