import { randomUUID } from "node:crypto";
import { AGENT_HANDOVER_SERVER_LIMITS } from "@zeros/protocol/agent-handover-server";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { ELSEWHERE_BEGUN, ELSEWHERE_COMES_BACK, ELSEWHERE_QUEUED } from "@zeros/protocol/workspace-tools";
import { expect, it, onTestFinished, vi } from "vitest";
import { CloudElsewhere, type AgentHandoverCall } from "../handovers";
import { WorkspaceAgentTools } from "../mcp/agent-tools";
import { WORKSPACE_TOOL_TIMEOUT_MS, type WorkspaceToolAccess } from "../mcp/workspace-tools";

const COMPUTER = randomUUID(), WORKSPACE = randomUUID(), CONTEXT = randomUUID(), FROM = randomUUID(), CHAT = { workspaceId: WORKSPACE, chatId: "there" };
const SESSION = remoteScopedId({ hostId: COMPUTER, workspaceId: WORKSPACE }, "there");
const START = { computer: COMPUTER, repository: "web", agent: "codex", text: "Run the benchmarks" };
const refused = (status: number, code?: string, message = "The server's own words.") => Object.assign(new Error("refused"), { status, ...(code ? { said: { code, message } } : {}) });
const receipt = (change: Record<string, unknown> = {}) => ({ handoverId: randomUUID(), revision: 1, state: "waiting", computer: { computerId: COMPUTER, name: "Studio" }, leftMs: 1_800_000,
  mayHaveStarted: false, refusal: null, chat: null, result: null, stop: null, endedAt: null, ...change });
const begun = (change: Record<string, unknown> = {}) => receipt({ revision: 3, state: "running", leftMs: null, chat: CHAT, ...change });

type Answer = object | ((body: Record<string, any>) => unknown);
/** The agent's two tools over a server that gives each route its answers in turn, the last one again and again. */
function agent(answers: Record<string, Answer[]>, access: Partial<WorkspaceToolAccess> = {}) {
  const asked: { route: string; path: string; body: Record<string, any> }[] = [];
  const call: AgentHandoverCall = async (path, body) => {
    const route = path.replace(/^\/[0-9a-f-]{36}/, "/one"), left = answers[route];
    asked.push({ route, path, body: JSON.parse(JSON.stringify(body)) });
    if (!left?.length) throw new Error(`Nothing for ${route}`);
    const next = left.length > 1 ? left.shift() : left[0], value = typeof next === "function" ? next(body) : next;
    if (value instanceof Error) throw value;
    return value;
  };
  const check = vi.fn();
  const tools = new WorkspaceAgentTools({ assertCurrent: () => {}, terminalOutput: async () => undefined, diff: async () => ({ text: "", truncated: false }),
    coordination: () => ({ env: { ZEROS_API_URL: "https://api.example.test/api/v0", ZEROS_API_TOKEN: "zw2x_fixture", ZEROS_WORKSPACE_ID: FROM, ZEROS_SESSION_ID: "chat" }, writable: true, check, elsewhere: { contextId: CONTEXT }, ...access }),
    handovers: { call, workspaceId: FROM, chatId: "chat" } });
  const run = async (operation: string, input: object = {}, requestId?: string) => JSON.parse((await tools.callTool("CallWorkspaceTool", { operation, input, ...(requestId ? { requestId } : {}) }, new AbortController().signal)).content[0]!.text);
  return { tools, run, asked, check, start: (change: object = {}, requestId = "one") => run("session.create", { ...START, ...change }, requestId) };
}

it("offers the person's computers only where the turn's person has one", async () => {
  const names = (f: ReturnType<typeof agent>) => f.tools.listTools().map(tool => tool.name), says = (f: ReturnType<typeof agent>) => JSON.stringify(f.tools.listTools());
  const has = agent({}), none = agent({}, { elsewhere: undefined });
  expect(names(has)).toEqual(names(none));
  expect([says(has).includes("computer.list"), says(none).includes("computer")]).toEqual([true, false]);
  const listed = async (f: ReturnType<typeof agent>) => JSON.parse((await f.tools.callTool("ListWorkspaceTools", {}, new AbortController().signal)).content[0]!.text).data.operations.filter((row: { name: string }) => ["computer.list", "session.create"].includes(row.name)).length;
  expect([await listed(has), await listed(none)]).toEqual([3, 1]);
  for (const work of [none.run("computer.list"), none.start()]) expect(await work).toMatchObject({ ok: false, error: { code: "USAGE" } });
  expect(none.asked).toEqual([]);
});

it("says in the agent's own instructions how to hand work on, as far as this turn can", () => {
  const brief = (access: object, options: object = {}) => new WorkspaceAgentTools({ assertCurrent: () => {}, terminalOutput: async () => undefined, diff: async () => ({ text: "", truncated: false }),
    coordination: () => ({ env: {}, writable: true, check: () => {}, ...access }), handovers: { call: vi.fn(), workspaceId: FROM, chatId: "chat" }, ...options }).brief;
  expect(brief({})).toMatch(/another Cloud workspace .*"zeros_workspace".* repository\.list, workspace\.create and session\.create/);
  expect([brief({})!.includes("computer.list"), brief({ elsewhere: {} })!.includes("computer.list")]).toEqual([false, true]);
  for (const without of [{ coordination: undefined }, { promptDelivery: () => false }]) expect(brief({ elsewhere: {} }, without)).toBeUndefined();
});

it("sends an agent that names Cloud as a computer to the tools for a Cloud workspace, and asks nobody", async () => {
  const f = agent({});
  expect(await f.start({ computer: "cloud" })).toMatchObject({ ok: false, error: { code: "USAGE", message: expect.stringMatching(/workspace\.create, then session\.create/) } });
  expect(f.asked).toEqual([]);
});

it("points from the list for single commands to the one for agents, only where the turn's person has a computer", async () => {
  const targets = async (access: object) => {
    const tools = new WorkspaceAgentTools({ assertCurrent: () => {}, terminalOutput: async () => undefined, diff: async () => ({ text: "", truncated: false }),
      localCommands: { run: vi.fn(), checkout: "/tmp", targets: async () => [{ kind: "mac", name: "Laptop", platform: "darwin", shell: "posix", reachable: true, isDefault: true }] } as never,
      coordination: () => ({ env: {}, writable: true, check: () => {}, ...access }), handovers: { call: vi.fn(), workspaceId: FROM, chatId: "chat" } });
    return [tools.listTools().find(tool => tool.name === "ListCommandTargets")!.description, (await tools.callTool("ListCommandTargets", {}, new AbortController().signal)).content[0]!.text];
  };
  // Asked for "my computers", an agent looked here and said that no other one could take work.
  for (const said of await targets({ elsewhere: {} })) expect(said).toMatch(/another of the person's computers, use CallWorkspaceTool with computer\.list\.$/);
  for (const said of await targets({})) expect(said).not.toContain("computer.list");
});

it("lists each computer with where its agents may work, and asks only one that is there", async () => {
  const [ready, off, away, silent] = Array.from({ length: 4 }, () => randomUUID());
  const f = agent({ "/computers": [{ computers: [["Studio", ready, "ready", true], ["Office", off, "off", true], ["Laptop", away, "away", false], ["Box", silent, "ready", true]]
    .map(([name, computerId, state, online]) => ({ name, computerId, state, online })) }],
    "/repositories": [body => body.computerId === silent ? refused(503, "computer_not_answering") : { disabled: false, repositories: [{ repositoryId: "web", name: "website", newWorkspaces: true }], agents: ["codex"] }] });
  const nothing = { takesWork: "no", repositories: [], agents: [] };
  expect((await f.run("computer.list")).data).toEqual({ hasMore: false, items: [
    { computer: ready, name: "Studio", online: true, takesWork: "asks", repositories: [{ repository: "web", name: "website", newWorkspaces: true }], agents: ["codex"] },
    { computer: off, name: "Office", online: true, ...nothing }, { computer: away, name: "Laptop", online: false, ...nothing }, { computer: silent, name: "Box", online: false, ...nothing }] });
  expect(f.asked.map(({ route, body }) => [route, body.computerId])).toEqual([["/computers", undefined], ["/repositories", ready], ["/repositories", silent]]);
  for (const { body } of f.asked) expect(body).toMatchObject({ chatId: "chat", contextId: CONTEXT });

  const turnedOff = agent({ "/computers": [{ computers: [{ computerId: ready, name: "Studio", state: "ready", online: true }] }], "/repositories": [{ disabled: true, repositories: [], agents: [] }] });
  expect((await turnedOff.run("computer.list")).data.items).toEqual([{ computer: ready, name: "Studio", online: true, ...nothing }]);
  const over = agent({ "/computers": [refused(409, "actor_changed")] });
  expect(await over.run("computer.list")).toMatchObject({ ok: false, error: { code: "STALE" } });
});

it("waits for the person's yes and gives back a session that names its place", async () => {
  const f = agent({ "": [receipt()], "/one/read": [receipt({ revision: 2, state: "asking" }), receipt({ revision: 2, state: "asking" }), begun()] });
  expect(await f.start({ name: "Bench", model: "default", effort: "high" })).toMatchObject({ ok: true, requestId: "one", data: { sessionId: SESSION, workspaceId: WORKSPACE, name: "Bench", agent: "codex", link: null } });
  const [made, ...reads] = f.asked;
  expect(made!.body).toEqual({ chatId: "chat", contextId: CONTEXT, handoverId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/), computerId: COMPUTER, text: START.text,
    to: { kind: "new-chat", repositoryId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "codex", model: null, effort: "high", name: "Bench" } });
  expect(reads.map(({ body }) => body)).toEqual([1, 2, 2].map(after => ({ chatId: "chat", after, waitMs: 25_000 })));

  const other = agent({ "": [begun()] });
  expect((await other.start({ workspaceId: WORKSPACE, model: "gpt-5.6-sol" })).data).toMatchObject({ name: "Untitled" });
  expect(other.asked[0]!.body.to).toMatchObject({ workspace: { kind: "existing", workspaceId: WORKSPACE }, model: "gpt-5.6-sol", effort: null, name: null });
  await other.start({ baseBranch: "main" }, "two");
  expect(other.asked[1]!.body.to.workspace).toEqual({ kind: "new", name: null, baseBranch: "main" });
  // The same request has the same number, and any other a new one.
  await other.start({}, "two"); await other.start({}, "three");
  const numbers = other.asked.map(({ body }) => body.handoverId);
  expect([numbers[1] === numbers[2], new Set(numbers).size]).toEqual([true, 3]);
});

const ended = (state: string, change = {}) => receipt({ revision: 2, state, leftMs: null, endedAt: 1, ...change });
it.each<[string, Record<string, Answer[]>, string, RegExp, boolean?]>([
  ["the person says no", { "/one/read": [ended("denied")] }, "UNAVAILABLE", /^The user didn't agree to this work on Studio\. Do it here, or say what is open and end your turn\.$/],
  ["nobody answers", { "/one/read": [ended("no-answer")] }, "UNAVAILABLE", /^No answer came in time, so nothing was started on Studio\./],
  ["the computer refuses", { "/one/read": [ended("refused", { refusal: { reason: "disabled", message: "" } })] }, "UNAVAILABLE", /^The person doesn't let agents from elsewhere work there\.$/],
  ["too many work there", { "/one/read": [ended("refused", { refusal: { reason: "busy", message: "" } })] }, "BUSY", /^8 chats of this work/, true],
  ["the person stopped that chat", { "/one/read": [ended("refused", { refusal: { reason: "stopped-by-person", message: "" } })] }, "STOPPED_BY_USER", /^The user stopped that chat/],
  ["a newer computer has another reason", { "/one/read": [ended("refused", { refusal: { reason: "later", message: "Its own words." } })] }, "UNAVAILABLE", /^Its own words\.$/],
  ["it ended before it began", { "/one/read": [ended("dropped")] }, "UNAVAILABLE", /^Studio didn't start this work\. Nothing runs there/],
  ["the computer never said", { "/one/read": [ended("no-answer", { mayHaveStarted: true })] }, "OUTCOME_UNKNOWN", /may have started there\. Tell the user; don't send it again\.$/],
  ["the person lost access after their yes", { "/one/read": [ended("refused", { mayHaveStarted: true, refusal: { reason: "no-access", message: "The person may not run agents there." } })] }, "OUTCOME_UNKNOWN", /may have started there\. Tell the user; don't send it again\.$/],
  ["the computer took it and fell silent", { "/one/read": [receipt({ leftMs: 0, mayHaveStarted: true })] }, "OUTCOME_UNKNOWN", /may have started there/],
  ["the computer isn't there", { "/one/read": [receipt()], "/one/stop": [ended("stopped")] }, "UNAVAILABLE", /^Studio isn't connected right now\. Nothing was started there, so you can send this work again later under a new requestId\.$/],
  ["it comes back as the agent gives up", { "/one/read": [receipt(), ended("stopped", { revision: 3, stop: "ended" })], "/one/stop": [receipt({ revision: 2, state: "asking", stop: "asked" })] }, "UNAVAILABLE", /^Studio didn't start this work/],
])("says what became of work when %s", async (_, answers, code, message, retryable = false) => {
  expect(await agent({ "": [receipt()], ...answers }).start()).toMatchObject({ ok: false, error: { code, message: expect.stringMatching(message), retryable } });
});

it.each<[number, string | undefined, string, RegExp, boolean?]>([
  [404, "computer_not_found", "UNAVAILABLE", /^That computer isn't in the list\. Read computer\.list again\.$/], [400, "invalid_request", "UNAVAILABLE", /^That work can't be handed over like this\.$/],
  [409, "handover_conflict", "REQUEST_CONFLICT", /Use a new one\.$/], [409, "actor_changed", "STALE", /^The turn that asked for this has ended\.$/], [409, "handover_refused", "UNAVAILABLE", /^The server's own words\.$/],
  [401, "worker_unauthorized", "NO_CAPABILITY", /no longer current/], [429, "handovers_limited", "BUSY", /^The server's own words\.$/, true], [429, undefined, "BUSY", /Try again in a moment\.$/, true],
  [503, "remote-access-paused", "UNAVAILABLE", /^The server's own words\.$/], [403, "remote_machines_not_available", "UNAVAILABLE", /^The server's own words\.$/],
])("says why the server doesn't take work: %i %s", async (status, code, expected, message, retryable = false) => {
  const f = agent({ "": [refused(status, code)] });
  expect(await f.start()).toMatchObject({ ok: false, error: { code: expected, message: expect.stringMatching(message), retryable } });
  expect(f.asked).toHaveLength(1);
});

it("sends it again under the same number while the server is away, and in the end says that it may be on its way", async () => {
  const f = agent({ "": [new Error("socket"), refused(502), refused(503, "service_unavailable"), begun()] });
  expect(await f.start()).toMatchObject({ ok: true });
  expect(new Set(f.asked.map(({ body }) => body.handoverId)).size).toBe(1);
  const gone = new CloudElsewhere(async () => { throw new Error("socket"); }, { workspaceId: FROM, chatId: "chat" }, () => {}, 300);
  await expect(gone.run({ operation: "session.create", input: START, requestId: "one" })).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", retryable: true, message: expect.stringContaining("Call again with the same requestId") });
  await expect(gone.run({ operation: "computer.list", input: {}, requestId: "" })).rejects.toMatchObject({ code: "UNAVAILABLE", retryable: true });
  const stop = new AbortController(), waits = gone.run({ operation: "session.create", input: START, requestId: "one" }, stop.signal);
  stop.abort();
  await expect(waits).rejects.toMatchObject({ name: "AbortError" });
});

it("begins and stops nothing for an execution that is no longer the current one", async () => {
  const f = agent({ "": [begun()], "/chat": [{ handovers: [begun()] }], "/one/stop": [ended("stopped", { chat: CHAT })] });
  f.check.mockImplementation((write: boolean) => { if (write) throw Object.assign(new Error("over")); });
  for (const work of [f.start(), f.run("message.send", { sessionId: SESSION, text: "And now?" }, "two"), f.run("session.cancel", { sessionId: SESSION })]) expect((await work).ok).toBe(false);
  expect(f.asked).toEqual([]);
  expect(await f.run("session.status", { sessionId: SESSION })).toMatchObject({ ok: true });
  const reads = agent({}, { writable: false });
  for (const work of [reads.start(), reads.run("message.send", { sessionId: SESSION, text: "And now?" }, "two"), reads.run("session.cancel", { sessionId: SESSION })])
    expect(await work).toMatchObject({ error: { code: "MODE_FORBIDS" } });
});

it("goes on in that session: sends, reads, waits and stops", async () => {
  const done = begun({ state: "done", endedAt: 7_000, result: { text: "Nothing got slower", cut: false } }), runs = begun();
  const waits = begun({ state: "queued" }), f = agent({ "": [waits, waits, begun()], "/one/read": [waits, begun({ revision: 4 })], "/chat": [{ handovers: [done, runs] }] });
  const at = { sessionId: SESSION };
  expect((await f.run("message.send", { ...at, text: "And now?" }, "two")).data).toEqual({ ...at, messageId: expect.any(String), delivery: "queued", note: ELSEWHERE_QUEUED });
  // It was in the queue for a moment only.
  expect((await f.run("message.send", { ...at, text: "And then?" }, "three")).data).toMatchObject({ delivery: "delivered", note: ELSEWHERE_BEGUN });
  expect((await f.run("message.send", { ...at, text: "And last?" }, "four")).data).toMatchObject({ delivery: "delivered" });
  expect(f.asked.map(({ route }) => route)).toEqual(["/chat", "", "/one/read", "/chat", "", "/one/read", "/chat", ""]);
  expect(f.asked[1]!.body).toMatchObject({ computerId: COMPUTER, to: { kind: "chat", ...CHAT }, text: "And now?" });
  expect((await f.run("session.status", at)).data).toMatchObject({ ...at, state: "working", stream: SESSION });
  expect(f.asked.at(-1)).toEqual({ route: "/chat", path: "/chat", body: { chatId: "chat", computerId: COMPUTER, chat: CHAT } });
  expect((await f.run("message.list", at)).data).toEqual({ items: [{ messageId: done.handoverId, role: "agent", text: "Nothing got slower", truncated: false, createdAt: 7_000, senderSessionId: SESSION }], after: done.handoverId, hasMore: false });
  expect((await f.run("message.list", { ...at, after: done.handoverId })).data).toEqual({ items: [], after: done.handoverId, hasMore: false });
  for (const [operation, input] of [["message.get", { ...at, messageId: "x" }], ["artifact.list", at], ["decision.list", at]] as const)
    expect(await f.run(operation, input)).toMatchObject({ error: { code: "NOT_FOUND", message: "That isn't possible with a session on another computer." } });
  const { cursor } = (await f.run("events.subscribe", at)).data;
  expect(await f.run("events.next", { cursor })).toMatchObject({ error: { code: "NOT_FOUND", message: "That isn't possible with a session on another computer." } });
  expect(await f.run("session.status", { sessionId: "remote:not-one" })).toMatchObject({ error: { code: "NOT_FOUND" } });
});

it("reaches no session that this chat didn't start", async () => {
  const f = agent({ "/chat": [refused(404, "not_found")] });
  for (const [operation, input, requestId] of [["message.send", { text: "And now?" }, "one"], ["session.cancel", {}], ["session.status", {}], ["message.list", {}]] as const)
    expect(await f.run(operation, { sessionId: SESSION, ...input }, requestId)).toMatchObject({ error: { code: "NOT_FOUND", message: "That session isn't visible from this chat." } });
  expect(new Set(f.asked.map(({ path }) => path))).toEqual(new Set(["/chat"]));
});

it.each([["running", "working"], ["queued", "working"], ["needs_answer", "needs_answer"], ["done", "idle"], ["stopped", "idle"], ["failed", "error"], ["dropped", "error"]])("shows work that is %s as %s", async (state, shown) => {
  const status = async (...handovers: object[]) => (await agent({ "/chat": [{ handovers }] }).run("session.status", { sessionId: SESSION })).data.state;
  expect(await status(begun({ state }))).toBe(shown);
  // What still runs counts before what ended after it.
  if (state === "needs_answer") expect(await status(begun({ state }), begun({ state: "queued" }))).toBe("needs_answer");
  else expect(await status(begun(), begun({ state }))).toBe("working");
});

it("waits for the oldest work that still runs, and ends as soon as that session does", async () => {
  const over = begun({ state: "done" }), first = begun(), second = begun({ state: "queued" }), end = (row: object) => ({ ...row, state: "done", revision: 9 });
  const f = agent({ "/chat": [{ handovers: [over, first, second] }, { handovers: [over, end(first), second] }, { handovers: [over, end(first), end(second)] }], "/one/read": [begun()] });
  expect((await f.run("session.wait", { sessionId: SESSION, timeoutMs: 0 })).data).toMatchObject({ state: "idle", timedOut: false });
  expect(f.asked.map(({ path }) => path)).toEqual(["/chat", `/${first.handoverId}/read`, "/chat", `/${second.handoverId}/read`, "/chat"]);
  for (const { body } of f.asked.filter(({ route }) => route === "/one/read")) expect(body).toMatchObject({ after: 3, waitMs: 25_000 });
});

it("says of work that stands behind other work that it hasn't started", async () => {
  const waits = begun({ state: "queued" }), at = { sessionId: SESSION };
  const start = async (...answers: Answer[]) => {
    const f = agent({ "": [waits], "/one/read": answers }), { data } = await f.start();
    expect(f.asked.at(-1)!.body).toMatchObject({ after: 3, waitMs: 2_000 });
    return data;
  };
  expect(await start(waits)).toMatchObject({ ...at, note: ELSEWHERE_QUEUED });
  expect(await start(begun({ revision: 4 }))).toHaveProperty("note", ELSEWHERE_BEGUN);
  // It is there, so its session is named whatever comes of the second look.
  expect(await start(refused(429))).toMatchObject({ ...at, note: ELSEWHERE_QUEUED });
  const look = async (...handovers: object[]) => (await agent({ "/chat": [{ handovers }] }).run("session.status", at)).data;
  expect(await look(begun({ state: "done" }), waits)).toMatchObject({ state: "working", note: ELSEWHERE_QUEUED });
  for (const rows of [[begun(), waits], [begun({ state: "done" })]]) expect(await look(...rows)).not.toHaveProperty("note");
});

it("tells the agent that it may end its turn, only where the server says that the answer comes back", async () => {
  const comes = (change = {}) => begun({ comesBack: true, ...change }), silent = begun({ comesBack: false });
  const says = async (row: object) => {
    const f = agent({ "": [row], "/one/read": [row], "/chat": [{ handovers: [row] }] });
    return [(await f.start()).data.note, (await f.run("message.send", { sessionId: SESSION, text: "And now?" }, "two")).data.note];
  };
  expect(await says(comes())).toEqual([ELSEWHERE_COMES_BACK, ELSEWHERE_COMES_BACK]);
  expect(await says(silent)).toEqual([ELSEWHERE_BEGUN, ELSEWHERE_BEGUN]);
  expect(await says(comes({ state: "queued" }))).toEqual([ELSEWHERE_QUEUED, ELSEWHERE_QUEUED]);
});

it("asks once a second at most while the server answers at once and nothing is new", async () => {
  let asked = 0;
  const stop = new AbortController(), row = begun(), elsewhere = new CloudElsewhere(async path => { asked++; return path === "/chat" ? { handovers: [row] } : row; }, { workspaceId: FROM, chatId: "chat" }, () => {});
  const waits = elsewhere.session({ operation: "session.wait", input: { sessionId: SESSION }, requestId: "" }, SESSION, stop.signal);
  setTimeout(() => stop.abort(), 2_500);
  await expect(waits).rejects.toMatchObject({ name: "AbortError" });
  // Two for each time.
  expect(asked).toBeGreaterThanOrEqual(4);
  expect(asked).toBeLessThanOrEqual(6);
});

it("waits through a question there, and hears nothing of one that is answered meanwhile", async () => {
  const [asks, runs, done] = [begun({ state: "needs_answer", revision: 4 }), begun({ revision: 5 }), begun({ state: "done", revision: 6 })];
  const f = agent({ "/chat": [asks, runs, done].map(row => ({ handovers: [row] })), "/one/read": [runs, done] });
  const { data } = await f.run("session.wait", { sessionId: SESSION });
  expect(data).toMatchObject({ state: "idle", timedOut: false });
  expect(data).not.toHaveProperty("note");
  expect(f.asked.filter(({ route }) => route === "/one/read").map(({ body }) => body.after)).toEqual([4, 5]);
});

it.each([["needs_answer", "The person has to answer a question there first. Tell them so, then wait again."], ["running", "It still works. Wait again, or tell the person that it goes on without you."],
  ["running", "It still works. Wait again, or end your turn: you'll be told when it's done.", true]])(
  "says after ten minutes what to do about work that is %s: %s", async (state, note, comesBack = false) => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now), row = begun({ state, comesBack });
    onTestFinished(() => clock.mockRestore());
    const f = agent({ "/chat": [() => { now += 100; return { handovers: [row] }; }], "/one/read": [({ waitMs }) => { now += waitMs; return row; }] });
    expect((await f.run("session.wait", { sessionId: SESSION, timeoutMs: 20_000 })).data).toMatchObject({ state: state === "running" ? "working" : state, timedOut: true, note });
    const held = f.asked.filter(({ route }) => route === "/one/read").map(({ body }) => body.waitMs);
    // The last one holds only for the time that is left.
    expect([now, held.slice(0, -1).every(ms => ms === 25_000), held.at(-1)]).toEqual([600_100, true, 600_000 - 24 * 100 - 23 * 25_000]);
  });

it("stops what runs there, unless the user has written in that chat since", async () => {
  const cancel = (answers: Record<string, Answer[]>) => agent({ "/chat": [{ handovers: [begun({ state: "done" }), begun()] }], ...answers });
  const stops = cancel({ "/one/stop": [begun({ stop: "asked" })], "/one/read": [begun({ stop: "asked" }), begun({ state: "stopped", stop: "ended" })] });
  expect((await stops.run("session.cancel", { sessionId: SESSION })).data).toEqual({ sessionId: SESSION, outcome: "idle" });
  expect(stops.asked.map(({ route }) => route)).toEqual(["/chat", "/one/stop", "/one/read", "/one/read"]);
  expect(await cancel({ "/one/stop": [begun({ stop: "person-since" })] }).run("session.cancel", { sessionId: SESSION })).toMatchObject({ error: { code: "UNAVAILABLE", message: "The person has written in that chat since, so its work goes on, and only they can stop it. Tell them so." } });
  const idle = agent({ "/chat": [{ handovers: [begun({ state: "done" })] }] });
  const over = { sessionId: SESSION, outcome: "idle", note: "That work had already ended. Read the chat for its answer." };
  expect((await idle.run("session.cancel", { sessionId: SESSION })).data).toEqual(over);
  expect(idle.asked).toHaveLength(1);
  // It ended by itself just before the stop.
  expect((await cancel({ "/one/stop": [begun({ state: "done" })] }).run("session.cancel", { sessionId: SESSION })).data).toEqual(over);
});

it("says why work ended that isn't done, beside what the agent there had written, and never parts the two", async () => {
  const refusal = (reason: string) => ({ reason, message: "The server's own words." }), half = { text: "Looking.", cut: false };
  const rows = [begun({ state: "failed", refusal: refusal("no-access"), result: half }), begun({ state: "refused", refusal: refusal("no-access") }), begun({ state: "failed", refusal: refusal("unanswered"), result: { text: "", cut: false } }),
    begun({ state: "refused", refusal: refusal("newer") }), begun({ state: "failed", refusal: refusal("newer"), result: half }), begun({ state: "stopped" }), begun({ state: "dropped", mayHaveStarted: false }), begun({ state: "done", result: { text: "", cut: false } }), begun({ state: "dropped", mayHaveStarted: true })].map((row, endedAt) => ({ ...row, endedAt }));
  const f = agent({ "/chat": [{ handovers: [...rows, begun()] }] }), page = async (input: object = {}) => (await f.run("message.list", { sessionId: SESSION, ...input })).data;
  const all = await page();
  expect(all.items.map(({ messageId, role, text }: { messageId: string; role: string; text: string }) => [rows.findIndex(row => row.handoverId === messageId), role, text])).toEqual([
    [0, "agent", "Looking."], [0, "notice", "This work was ended before it was done, because the person has no access there any more."],
    [1, "notice", "The person may not run agents there."],
    [2, "notice", "This work was ended before it was done. The person didn't answer in time, so nothing was decided. Say what is open and end your turn."],
    [3, "notice", "The server's own words."], [4, "agent", "Looking."], [4, "notice", "This work was cut off there before it was done."],
    [5, "notice", "This work was stopped before it was done."], [6, "notice", "This work was dropped before it began."], [7, "notice", "It ended without an answer."],
    // That computer was removed, or silent for a week. What had begun there may go on.
    [8, "notice", "Zeros doesn't hear from that computer about this work any more. It may still run there."]]);
  expect([all.after, all.hasMore]).toEqual([rows[8]!.handoverId, false]);
  const first = await page({ limit: 1 });
  expect([first.items.length, first.after, first.hasMore]).toEqual([2, rows[0]!.handoverId, true]);
  expect((await page({ limit: 1, after: first.after })).items).toMatchObject([{ messageId: rows[1]!.handoverId, role: "notice" }]);
  // Three pieces of the four that are left, though they fill four rows.
  expect(await page({ limit: 3, after: rows[3]!.handoverId })).toMatchObject({ after: rows[6]!.handoverId, hasMore: true });
});

it("gives long answers a page each, and never loses one", async () => {
  const rows = Array.from({ length: 4 }, (_, n) => begun({ state: "done", endedAt: n, result: { text: String(n).repeat(n === 3 ? 10 : 60_000), cut: n === 0 } }));
  const f = agent({ "/chat": [{ handovers: rows }] }), page = async (after?: string) => (await f.run("message.list", { sessionId: SESSION, ...(after ? { after } : {}) })).data;
  const first = await page(), second = await page(first.after), third = await page(second.after);
  expect([first, second, third].map(({ items, hasMore }) => [items.map((row: { messageId: string }) => row.messageId), hasMore]))
    .toEqual([[[rows[0]!.handoverId], true], [[rows[1]!.handoverId], true], [[rows[2]!.handoverId, rows[3]!.handoverId], false]]);
  expect([first.items[0].truncated, second.items[0].truncated]).toEqual([true, false]);
});

it("keeps an agent's own wait longer than the person may take to answer", () => {
  expect(WORKSPACE_TOOL_TIMEOUT_MS).toBeGreaterThan(AGENT_HANDOVER_SERVER_LIMITS.answerWithinMs + 2 * AGENT_HANDOVER_SERVER_LIMITS.holdMs);
});
