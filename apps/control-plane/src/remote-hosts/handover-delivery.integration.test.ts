import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "../cloud/execution/test-fixture.js";
import { withSystemTx } from "../db.js";
import { directorySigner } from "./directory-signer.js";
import type * as Contract from "./handover-contract.js";
import type { AgentHandover, AgentHandoverAnswer, AgentHandoverItem, AgentHandoverQuestionsReply, AgentHandoverReport } from "./handover-contract.js";
import { AgentHandoverDelivery } from "./handover-delivery.js";
import { createHandoverAppRoutes } from "./handover-routes.js";
import type { AgentHandoverReceipt } from "./handovers.js";
import { createRemoteDirectoryRoute } from "./machine-routes.js";
import { RemoteMachineSignals } from "./machine-signals.js";
import { RemoteMachines } from "./machines.js";
// The real worker is a test oracle; the deployed control plane stays standalone.
import { HybridTransport } from "../../../cloud-worker/src/hybrid-transport.js";
import { WorkspaceAgentTools } from "../../../cloud-worker/src/mcp/agent-tools.js";

type Report = Extract<AgentHandoverReport, { kind: "handover" }>;
/** What a real computer and a real app run (packages/protocol). */
type Protocol = typeof Contract & {
  decideAgentHandover(handover: AgentHandover, here: object): { decision: "yes" | "ask" } | { decision: "no"; reason: NonNullable<Report["reason"]> };
};
let protocol: Protocol;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  protocol = Object.assign({}, ...await Promise.all(["agent-handover.ts", "agent-handover-server.ts"].map(file => import(new URL(file, root).href)))) as Protocol;
});

const id = randomUUID, TEXT = "Run the benchmarks and say what got slower", MINUTE = 60_000;
const NEW_CHAT = { kind: "new-chat", repositoryId: "repository", workspace: { kind: "new", name: null, baseBranch: null }, provider: "codex", model: null, effort: null, name: null };
const CHAT = { workspaceId: randomUUID(), chatId: "there" };
const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, privateKey };
};
const signature = (message: string | Uint8Array, key: KeyObject) => sign(null, Buffer.from(message), key).toString("base64url");

(process.env.TEST_DATABASE_URL ? describe : describe.skip)("work on its way to a computer, and the person's answer", () => {
  let pool: pg.Pool, listening: pg.Pool, signals: RemoteMachineSignals, f: ExecutionFixture, contextId: string, quick: Hono, held: Hono, comeBack: boolean;
  let studio: Computer, phone: App;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 12, statement_timeout: 5000 });
    listening = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  });
  afterAll(async () => { await listening.end(); await pool.end(); });
  afterEach(async () => { await signals.stop(); await f.close(); vi.unstubAllGlobals(); });
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true, agentHandovers: true });
    await f.login(); await f.login(f.viewer); await f.activate();
    expect((await f.hello()).status).toBe(200);
    for (const person of [f.creator, f.viewer])
      person.accountRevision = Number((await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1 RETURNING auth_revision", [person.id])).rows[0].auth_revision);
    contextId = (await f.dispatch(f.prompt(id()), f.viewer)).lease.contextId;
    signals = new RemoteMachineSignals(listening, ["zeros_agent_handover"]);
    await signals.start();
    comeBack = true;
    const service = (options: { holdMs?: number }) => {
      const delivery = new AgentHandoverDelivery(pool, f.keys, signals, { ...options, get comeBack() { return comeBack; } }), app = new Hono();
      app.route("/", createRemoteDirectoryRoute(new RemoteMachines(pool, directorySigner([{ sequence: 1, secret: randomBytes(32) }]), signals), delivery));
      app.use("*", async (c, next) => { c.set("user", { id: c.req.header("x-user")! } as never); await next(); });
      return app.route("/", createHandoverAppRoutes(delivery));
    };
    quick = service({ holdMs: 0 }); held = service({});
    studio = await Computer.enroll("Studio");
    phone = await App.pair(studio);
  });

  // ── The Cloud agent ──
  const ask = async (path: string, body: Record<string, unknown> = {}) => {
    const response = await f.worker(`agent-handovers${path}`, { chatId: "chat", ...body });
    return { status: response.status, body: await response.json() as AgentHandoverReceipt };
  };
  const make = async (computer = studio, change: Record<string, unknown> = {}) => {
    const { status, body } = await ask("", { contextId, handoverId: id(), computerId: computer.hostId, to: NEW_CHAT, text: TEXT, ...change });
    expect(status).toBe(201);
    return body.handoverId;
  };
  const read = async (handoverId: string) => (await ask(`/${handoverId}/read`)).body;
  const stop = async (handoverId: string) => (await ask(`/${handoverId}/stop`)).body;
  const row = async (handoverId: string) => (await pool.query("SELECT * FROM agent_handovers WHERE id=$1", [handoverId])).rows[0];
  const later = (handoverId: string, minutes: number) => pool.query("UPDATE agent_handovers SET deadline=deadline-make_interval(mins=>$2) WHERE id=$1", [handoverId, minutes]);
  const pause = (paused: boolean) => pool.query("INSERT INTO remote_access_pause AS p (paused) VALUES($1) ON CONFLICT (singleton) DO UPDATE SET paused=excluded.paused", [paused]);

  // ── The computer: decides with the protocol's own rule, and keeps no text ──
  type Known = Pick<Report, "state" | "counter" | "challenge"> & { digest: string; askedAt: number; deadline: number; last: Report };
  class Computer {
    readonly known = new Map<string, Known>();
    /** The apps this computer paired with itself, and whether each may run agents here. */
    readonly apps = new Map<string, boolean>();
    readonly started: string[] = [];
    constructor(readonly machineId: string, readonly hostId: string, readonly profileId: string, private readonly privateKey: KeyObject, readonly person: string) {}
    static async enroll(name: string, person = f.viewer.id): Promise<Computer> {
      const machine = id(), host = id(), profile = id(), { key, privateKey } = pair();
      await pool.query("INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,$6,'allowed')", [machine, person, host, profile, key, name]);
      await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [machine, person]);
      const computer = new Computer(machine, host, profile, privateKey, person);
      expect((await computer.asks()).items).toEqual([]);
      return computer;
    }
    async says(path: string, context: string, body: Record<string, unknown>, { app = quick, key = this.privateKey, at = Date.now() } = {}) {
      const payload = JSON.stringify({ version: 1, hostId: this.hostId, profileId: this.profileId, at, ...body });
      return app.request(path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload, keyId: "A".repeat(16), signature: signature(`${context}\0${payload}`, key) }) });
    }
    async asks({ takes = true, ...how }: { takes?: boolean; app?: Hono; key?: KeyObject; at?: number } = {}) {
      const response = await this.says(protocol.AGENT_HANDOVER_SERVER_PATHS.request, protocol.AGENT_HANDOVER_SERVER_CONTEXTS.request, { takes }, how), body = await response.json();
      return { status: response.status, code: body.error?.code, items: response.ok ? protocol.AgentHandoverReplySchema.parse(body).items : [] };
    }
    async reports(report: AgentHandoverReport, how: { key?: KeyObject; at?: number } = {}) {
      const response = await this.says(protocol.AGENT_HANDOVER_SERVER_PATHS.report, protocol.AGENT_HANDOVER_SERVER_CONTEXTS.report, { report }, how);
      return { status: response.status, code: response.status === 204 ? undefined : (await response.json()).error.code };
    }
    /** Its next word on one piece of work. */
    next(handoverId: string, change: Partial<Report>): Report {
      const work = this.known.get(handoverId)!;
      const report: Report = { kind: "handover", handoverId, counter: ++work.counter, state: work.state, challenge: null, refusedAnswer: null, reason: null, chat: null, result: null, stop: null, ...change };
      Object.assign(work, { state: report.state, challenge: report.challenge, last: report });
      return report;
    }
    private decide(handover: AgentHandover) {
      return protocol.decideAgentHandover(handover, { place: { at: "computer", computerId: this.hostId }, accountId: this.person, now: Date.now(), administrator: null, setting: null,
        project: { projectId: "repository", revision: null, runAgents: true, createWorkspace: true }, ownCloud: false, arrived: 0, chainWorking: 0,
        chat: handover.to.kind === "chat" && this.started.length ? { mode: "ask", working: false, answers: false, stoppedByPerson: false } : null });
    }
    /** What it says to an item, or its last word again when it knows the number. */
    takes(item: AgentHandoverItem): AgentHandoverReport {
      if (item.kind === "repositories") return { kind: "repositories", requestId: item.requestId, accountId: item.accountId, disabled: false, repositories: [{ repositoryId: "repository", name: "zeros", newWorkspaces: true }], agents: ["codex"] };
      const handoverId = "handover" in item ? item.handover.handoverId : item.handoverId, work = this.known.get(handoverId);
      if (item.kind === "handover") {
        if (work) return work.last;
        const decision = this.decide(item.handover), now = Date.now();
        this.known.set(handoverId, { state: "waiting", counter: 0, challenge: null, digest: digest(item.handover), askedAt: now, deadline: now + item.leftMs, last: null as never });
        return decision.decision === "no" ? this.next(handoverId, { state: "refused", reason: decision.reason }) : this.next(handoverId, { state: "asking", challenge: randomBytes(32).toString("base64url") });
      }
      if (!work) return { kind: "unknown", handoverId };
      if (item.kind === "state") return work.last;
      if (item.kind === "stop") return this.next(handoverId, { state: "stopped", stop: "ended" });
      if (work.state !== "asking") return work.last;
      const { answer, handover } = item, refused = (reason: "app" | "document" | "time" | "signature") =>
        this.next(handoverId, { state: "asking", challenge: work.challenge, refusedAnswer: { signature: answer.signature, reason } });
      if (!this.apps.get(answer.deviceKey)) return refused("app");
      if (digest(handover) !== work.digest) return refused("document");
      if (!protocol.agentHandoverAnswerInTime(answer.signedAt, work)) return refused("time");
      if (answer.challenge !== work.challenge || !protocol.agentHandoverAnswerSigned(answer, handover)) return refused("signature");
      if (answer.decision === "no") return this.next(handoverId, { state: "denied" });
      this.started.push(handoverId);
      return this.next(handoverId, { state: "running", chat: CHAT });
    }
    /** One round: what is new, and its word on each. */
    async works(): Promise<AgentHandoverItem["kind"][]> {
      const { items } = await this.asks();
      for (const item of items) expect(await this.reports(this.takes(item))).toEqual({ status: 204, code: undefined });
      return items.map(({ kind }) => kind);
    }
  }
  const digest = (handover: AgentHandover) => createHash("sha256").update(protocol.agentHandoverMessage(handover)).digest("hex");

  // ── The person's app ──
  class App {
    constructor(readonly deviceKey: string, private readonly privateKey: KeyObject, readonly person: string) {}
    /** `allowed`: whether this app may run agents there. The server doesn't know that. */
    static async pair(computer: Computer, allowed = true, person = f.viewer.id): Promise<App> {
      const { key, privateKey } = pair();
      await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES($1,$2,$3)", [computer.machineId, person, key]);
      computer.apps.set(key, allowed);
      return new App(key, privateKey, person);
    }
    async sends(path: string, body: unknown) {
      const response = await quick.request(path, { method: "POST", headers: { "content-type": "application/json", "x-user": this.person }, body: JSON.stringify(body) });
      return { status: response.status, body: response.status === 204 ? null : await response.json() };
    }
    async sees(deviceKeys = [this.deviceKey], query = ""): Promise<AgentHandoverQuestionsReply> {
      const { status, body } = await this.sends(protocol.AGENT_HANDOVER_SERVER_PATHS.questions + query, { deviceKeys });
      expect(status).toBe(200);
      return protocol.AgentHandoverQuestionsReplySchema.parse(body);
    }
    signs(decision: "yes" | "no", { handover, challenge }: { handover: AgentHandover; challenge: string }, signedAt = Date.now()): AgentHandoverAnswer {
      const said = { decision, challenge, signedAt };
      return { ...said, deviceKey: this.deviceKey, signature: signature(protocol.agentHandoverAnswerMessage(said, handover), this.privateKey) };
    }
    async answers(handoverId: string, answer: AgentHandoverAnswer) {
      const { status, body } = await this.sends(protocol.AGENT_HANDOVER_SERVER_PATHS.answer, { handoverId, answer });
      return { status, code: body?.error?.code };
    }
    async says(decision: "yes" | "no", question?: AgentHandoverQuestionsReply["questions"][number]) {
      const shown = question ?? (await this.sees()).questions[0]!;
      return this.answers(shown.handover.handoverId, this.signs(decision, shown));
    }
  }
  const asked = async (computer = studio, change: Record<string, unknown> = {}) => {
    const handoverId = await make(computer, change);
    expect(await computer.works()).toEqual(["handover"]);
    return handoverId;
  };
  const running = async (computer = studio, app = phone) => {
    const handoverId = await asked(computer), question = (await app.sees()).questions.find(({ handover }) => handover.handoverId === handoverId)!;
    expect((await app.says("yes", question)).status).toBe(204);
    expect(await computer.works()).toEqual(["answer"]);
    return handoverId;
  };
  const TAKEN = { status: 204, code: undefined };

  // ── The whole way, with the worker's own tools ──

  /** What the agent calls, over the worker's own requests. `hold`: how long one of its reads may wait here. */
  const withTools = async (test: (call: (operation: string, input?: object, requestId?: string, signal?: AbortSignal) => Promise<any>) => Promise<void>, hold = 25_000) => {
    const directory = await mkdtemp(join(tmpdir(), "handover-tools-")), tokenFile = join(directory, "token");
    await writeFile(tokenFile, f.token, { mode: 0o600 });
    const transport = Object.assign(new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: f.workspace.id, runtimeSha256: "b".repeat(64), tokenFile, publicKeys: f.workerPublicKeys, port: 0,
      fetch: async (url, init) => f.app.request(new URL(String(url)).pathname, init) }), { bootId: f.boot });
    const tools = new WorkspaceAgentTools({ assertCurrent: () => {}, terminalOutput: async () => undefined, diff: async () => ({ text: "", truncated: false }),
      coordination: () => ({ env: { ZEROS_API_URL: "https://api.example.test/api/v0", ZEROS_API_TOKEN: "zw2x_fixture", ZEROS_WORKSPACE_ID: f.workspace.id, ZEROS_SESSION_ID: "chat" }, writable: true, check: () => {}, elsewhere: { contextId } }),
      handovers: { workspaceId: f.workspace.id, chatId: "chat", call: (path, body, ms, signal) => transport.agentHandover(path, { ...body, ...("waitMs" in body ? { waitMs: Math.min(hold, body.waitMs as number) } : {}) }, ms, signal) } });
    try {
      await test(async (operation, input = {}, requestId, signal = new AbortController().signal) =>
        JSON.parse((await tools.callTool("CallWorkspaceTool", { operation, input, ...(requestId ? { requestId } : {}) }, signal)).content[0]!.text));
    } finally { await transport.dispose(); await rm(directory, { recursive: true, force: true }); }
  };
  const working = (computer: Computer) => {
    let over = false;
    const loop = (async () => { while (!over) { await computer.works(); await new Promise(resolve => setTimeout(resolve, 20)); } })();
    return async () => { over = true; await loop; };
  };
  const question = () => vi.waitFor(async () => { const { questions: [shown] } = await phone.sees(); expect(shown).toBeDefined(); return shown!; }, { timeout: 5_000 });

  it("lets an agent find a computer, work there after the person's yes, go on in that session, and read what came of it", async () => withTools(async call => {
    const stop = working(studio);
    try {
      expect((await call("computer.list")).data).toEqual({ hasMore: false, items: [{ computer: studio.hostId, name: "Studio", online: true, takesWork: "asks",
        repositories: [{ repository: "repository", name: "zeros", newWorkspaces: true }], agents: ["codex"] }] });
      const start = { computer: studio.hostId, repository: "repository", agent: "codex", text: TEXT, name: "Bench" };
      const starts = call("session.create", start, "one");
      expect((await question()).handover).toMatchObject({ text: TEXT, to: { name: "Bench", mode: "ask" }, from: { chat: { workspaceId: f.workspace.id } } });
      expect(await phone.says("yes")).toEqual(TAKEN);
      const made = await starts, sessionId = `remote:${studio.hostId}:${CHAT.workspaceId}:there`;
      expect(made).toMatchObject({ ok: true, data: { sessionId, workspaceId: CHAT.workspaceId, name: "Bench", agent: "codex" } });
      expect((await call("session.create", start, "one")).data).toEqual(made.data);
      expect(await call("session.create", { ...start, text: "Other work" }, "one")).toMatchObject({ error: { code: "REQUEST_CONFLICT" } });
      expect(studio.started).toHaveLength(1);

      expect((await call("session.status", { sessionId })).data).toMatchObject({ state: "working" });
      const waits = call("session.wait", { sessionId, timeoutMs: 10_000 });
      await studio.reports(studio.next(studio.started[0]!, { state: "done", chat: CHAT, result: { text: "Nothing got slower", cut: false } }));
      expect((await waits).data).toMatchObject({ state: "idle", timedOut: false });
      expect((await call("message.list", { sessionId })).data.items).toMatchObject([{ messageId: studio.started[0], role: "agent", text: "Nothing got slower", senderSessionId: sessionId }]);

      const sends = call("message.send", { sessionId, text: "Now the old version" }, "two");
      expect((await question()).handover).toMatchObject({ to: { kind: "chat", chat: { computerId: studio.hostId, ...CHAT } }, text: "Now the old version" });
      await phone.says("yes");
      expect((await sends).data).toEqual({ sessionId, messageId: studio.started[1], delivery: "delivered", note: expect.stringContaining("session.wait") });
      expect((await call("session.cancel", { sessionId })).data).toEqual({ sessionId, outcome: "idle" });
      expect(await read(studio.started[1]!)).toMatchObject({ state: "stopped" });
    } finally { await stop(); }
  }));

  it("tells an agent the person's no, and takes work back from a computer that isn't there", async () => withTools(async call => {
    const start = { computer: studio.hostId, repository: "repository", agent: "codex", text: TEXT };
    const gone = await call("session.create", start, "one");
    expect(gone).toMatchObject({ error: { code: "UNAVAILABLE", retryable: false, message: expect.stringMatching(/^Studio isn't connected right now\./) } });
    // Nothing of it reaches the computer, or the person, when it comes back.
    expect((await studio.asks()).items).toEqual([]);
    expect(await call("session.create", start, "one")).toMatchObject({ error: { message: expect.stringMatching(/^Studio didn't start this work\. .* under a new requestId\.$/) } });
    const stop = working(studio);
    try {
      const starts = call("session.create", start, "two");
      await question();
      await phone.says("no");
      expect(await starts).toMatchObject({ error: { code: "UNAVAILABLE", message: "The user didn't agree to this work on Studio. Do it here, or say what is open and end your turn." } });
      expect(await call("session.create", { ...start, repository: "another" }, "three")).toMatchObject({ error: { message: "This work is for another place." } });
      expect(studio.started).toEqual([]);
    } finally { await stop(); }
    expect(await call("session.create", { ...start, computer: id() }, "four")).toMatchObject({ error: { message: "That computer isn't in the list. Read computer.list again." } });
    expect(await call("session.status", { sessionId: `remote:${studio.hostId}:${CHAT.workspaceId}:there` })).toMatchObject({ error: { code: "NOT_FOUND" } });
    await pause(true);
    try { expect(await call("computer.list")).toMatchObject({ error: { code: "UNAVAILABLE", message: "Zeros has paused connections between computers. Nothing was removed." } }); } finally { await pause(false); }
  }, 300));

  // ── The way ──

  it("asks the person's own apps whether a chat may go on that has done so too often without them, and takes their word once", async () => {
    const paths = protocol.AGENT_HANDOVER_SERVER_PATHS, done = await running(), chat = { workspaceId: f.workspace.id, chatId: "chat" };
    const write = (what: string) => withSystemTx(pool, async tx => { await tx.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [f.workspace.id]); await tx.query(what, [f.workspace.id]); });
    await write("UPDATE cloud_v2_prompt_outbox SET state='completed',terminal_at=clock_timestamp() WHERE workspace_id=$1");
    await pool.query("UPDATE cloud_v2_prompt_chats SET agent_hand_ons=500 WHERE workspace_id=$1", [f.workspace.id]);
    await pool.query("UPDATE agent_handovers SET state='done',ended_at=clock_timestamp() WHERE id=$1", [done]);
    const asks = async (query: string, app = phone) => (await app.sees(undefined, query)).goOn;
    // Apps from before read only what they know.
    expect([await asks(""), await asks("?results=1")]).toEqual([undefined, undefined]);
    const [question] = (await asks("?results=2"))!;
    expect(question).toEqual({ ...chat, times: 500, since: expect.any(String) });
    const { times: _, ...at } = question!, { key, privateKey } = pair(), other = new App(key, privateKey, f.creator.id);
    expect(await asks("?results=2", other)).toBeUndefined();
    const says = async (app: App, change = {}) => { const { status, body } = await app.sends(paths.goOn, { ...at, yes: true, ...change }); return [status, body?.error?.code]; };
    expect(await says(other)).toEqual([404, "not_found"]);
    expect(await says(phone, { since: "2026-01-01 00:00:00+00" })).toEqual([404, "not_found"]);
    comeBack = false;
    expect([await asks("?results=2"), await says(phone)]).toEqual([undefined, [404, "not_found"]]);
    comeBack = true;
    expect(await says(phone)).toEqual([204, undefined]);
    expect([await asks("?results=2"), await says(phone, { yes: false })]).toEqual([undefined, [404, "not_found"]]);
  });

  it("goes from the agent to the computer, asks the person, and brings back the result", async () => {
    const handoverId = await make();
    expect(await read(handoverId)).toMatchObject({ state: "waiting", mayHaveStarted: false });
    const { items: [arrived] } = await studio.asks();
    expect(arrived).toMatchObject({ kind: "handover", handover: { handoverId, text: TEXT, from: { chat: { workspaceId: f.workspace.id, chatId: "chat" } }, to: { mode: "ask", projectId: "repository" } } });
    expect(await read(handoverId)).toMatchObject({ state: "waiting", mayHaveStarted: true });
    expect(await studio.reports(studio.takes(arrived!))).toEqual(TAKEN);
    expect(await read(handoverId)).toMatchObject({ state: "asking", mayHaveStarted: false });

    const { questions: [question], elsewhere } = await phone.sees();
    expect(elsewhere).toEqual([]);
    expect(question).toEqual({ handover: (arrived as { handover: AgentHandover }).handover, challenge: studio.known.get(handoverId)!.challenge, leftMs: expect.any(Number), refused: null });
    expect(question!.leftMs).toBeGreaterThan(29 * MINUTE);
    // An app from before reads exactly those four, so only one that asks is told more.
    expect((await phone.sees(undefined, "?results=1")).questions).toEqual([{ ...question, leftMs: expect.any(Number), comesBack: true }]);
    comeBack = false;
    expect((await phone.sees(undefined, "?results=1")).questions).toEqual([{ ...question, leftMs: expect.any(Number) }]);
    comeBack = true;
    await pool.query("UPDATE agent_handovers SET returns=false WHERE id=$1", [handoverId]);
    expect((await phone.sees(undefined, "?results=1")).questions).toEqual([{ ...question, leftMs: expect.any(Number) }]);
    expect(await phone.says("yes", question)).toEqual(TAKEN);
    expect((await phone.sees()).questions).toEqual([]);
    expect(await studio.works()).toEqual(["answer"]);
    expect(await read(handoverId)).toMatchObject({ state: "running", chat: CHAT, leftMs: null });

    for (const state of ["needs_answer", "running", "needs_answer", "running"] as const) {
      expect(await studio.reports(studio.next(handoverId, { state, chat: CHAT }))).toEqual(TAKEN);
      expect((await read(handoverId)).state).toBe(state);
    }
    expect(await studio.reports(studio.next(handoverId, { state: "done", chat: CHAT, result: { text: "Nothing got slower", cut: false } }))).toEqual(TAKEN);
    expect(await read(handoverId)).toMatchObject({ state: "done", chat: CHAT, result: { text: "Nothing got slower", cut: false }, mayHaveStarted: false });
    expect(studio.started).toEqual([handoverId]);
    const kept = await row(handoverId);
    expect(kept).toMatchObject({ document: null, answer: null, challenge: null, refused_answers: [] });
    for (const said of [TEXT, "Nothing got slower"]) expect(JSON.stringify(kept)).not.toContain(said);
    expect(await studio.reports({ kind: "unknown", handoverId })).toEqual(TAKEN);
    expect(await read(handoverId)).toMatchObject({ state: "done", result: { text: "Nothing got slower" } });
  });

  it("ends with the person's no, and with what the computer itself refuses", async () => {
    const denied = await asked();
    expect(await phone.says("no")).toEqual(TAKEN);
    expect(await studio.works()).toEqual(["answer"]);
    expect(await read(denied)).toMatchObject({ state: "denied", mayHaveStarted: false, chat: null });
    const refused = await asked(studio, { to: { ...NEW_CHAT, repositoryId: "another" } });
    expect(await read(refused)).toMatchObject({ state: "refused", refusal: { reason: "elsewhere", message: "This work is for another place." } });
    expect((await studio.asks()).items).toEqual([]);
    expect(studio.started).toEqual([]);
  });

  it("tells the agent where a person's agents may work there, for one question", async () => {
    const answer = ask("/repositories", { contextId, computerId: studio.hostId });
    const { items } = await studio.asks({ app: held });
    expect(items).toEqual([{ kind: "repositories", requestId: expect.any(String), accountId: f.viewer.id }]);
    const said = studio.takes(items[0]!), other = await Computer.enroll("Laptop");
    expect(await other.reports(said)).toMatchObject({ status: 404 });
    expect(await studio.reports({ ...said, accountId: f.creator.id } as AgentHandoverReport)).toMatchObject({ status: 404 });
    expect(await studio.reports(said)).toEqual(TAKEN);
    expect(await answer).toEqual({ status: 200, body: { disabled: false, repositories: [{ repositoryId: "repository", name: "zeros", newWorkspaces: true }], agents: ["codex"] } });
    expect(await studio.reports(said)).toMatchObject({ status: 404 });
  });

  it("wakes a computer that waits for work, an answer and a stop, and a newer question ends the older one", async () => {
    const waits = () => studio.asks({ app: held });
    const older = waits();
    await vi.waitFor(() => expect((signals as unknown as { waiting: Map<string, unknown> }).waiting.size).toBe(1));
    const document = waits();
    expect((await older).items).toEqual([]);
    const handoverId = await make(), { items: [arrived] } = await document;
    expect(arrived).toMatchObject({ kind: "handover", handover: { handoverId } });
    await studio.reports(studio.takes(arrived!));
    const answer = waits();
    await phone.says("yes");
    const { items: [yes] } = await answer;
    expect(yes).toMatchObject({ kind: "answer", handover: { handoverId } });
    await studio.reports(studio.takes(yes!));
    const end = waits();
    expect(await stop(handoverId)).toMatchObject({ state: "running", stop: "asked" });
    expect((await end).items).toEqual([{ kind: "stop", handoverId }]);
  });

  // ── What gets lost ──

  it("offers the document until the computer has spoken, and begins it once", async () => {
    const handoverId = await make(), first = await studio.asks(), again = await studio.asks();
    expect(again.items).toMatchObject([{ kind: "handover", handover: { handoverId } }]);
    const said = studio.takes(first.items[0]!);
    expect(studio.takes(again.items[0]!)).toEqual(said);
    for (let times = 0; times < 2; times++) expect(await studio.reports(said)).toEqual(TAKEN);
    expect((await studio.asks()).items).toEqual([]);
    expect(await phone.says("yes")).toEqual(TAKEN);
    const yes = await studio.asks(), twice = await studio.asks();
    expect(twice.items).toEqual(yes.items);
    const began = studio.takes(yes.items[0]!);
    expect(studio.takes(twice.items[0]!)).toEqual(began);
    expect(await studio.reports(began)).toEqual(TAKEN);
    expect((await studio.asks()).items).toEqual([]);
    expect(studio.started).toEqual([handoverId]);
  });

  it("takes only a higher report, never a step back, and no other one under the same number", async () => {
    const handoverId = await asked(), asking = studio.known.get(handoverId)!.last;
    expect(await studio.reports({ ...asking, challenge: randomBytes(32).toString("base64url") })).toEqual({ status: 409, code: "handover_conflict" });
    await phone.says("yes");
    await studio.works();
    expect(await studio.reports(asking)).toEqual(TAKEN);
    for (const change of [{ state: "asking", challenge: asking.challenge }, { state: "refused", reason: "busy" }, { state: "queued", chat: CHAT }] as Partial<Report>[])
      expect(await studio.reports({ ...asking, challenge: null, counter: 9, ...change })).toEqual({ status: 409, code: "handover_conflict" });
    expect(await read(handoverId)).toMatchObject({ state: "running" });
    expect(await studio.reports({ ...asking, handoverId: id() })).toMatchObject({ status: 404 });
  });

  it.each(["no-access", "unanswered"] as const)("keeps why work failed there when its computer says %s", async reason => {
    const handoverId = await running();
    expect(await studio.reports(studio.next(handoverId, { state: "failed", chat: CHAT, reason }))).toEqual(TAKEN);
    expect(await read(handoverId)).toMatchObject({ state: "failed", refusal: { reason, message: protocol.AGENT_HANDOVER_REFUSALS[reason] }, chat: CHAT, result: null });
  });

  it("asks a computer that was away where each piece of work stands, and never offers it as new", async () => {
    const handoverId = await running();
    const away = () => pool.query("UPDATE agent_handover_computers SET asked_at=clock_timestamp()-interval '3 minutes' WHERE machine_id=$1", [studio.machineId]);
    expect((await studio.asks()).items).toEqual([]);
    await away();
    for (let lost = 0; lost < 2; lost++) expect((await studio.asks()).items).toEqual([{ kind: "state", handoverId }]);
    expect(await studio.works()).toEqual(["state"]);
    expect((await studio.asks()).items).toEqual([]);
    expect(studio.started).toEqual([handoverId]);

    studio.known.clear();
    await away();
    expect(await studio.works()).toEqual(["state"]);
    expect(await read(handoverId)).toMatchObject({ state: "failed", mayHaveStarted: false, chat: CHAT, result: null });
    expect((await studio.asks()).items).toEqual([]);
  });

  it("says that work may have begun when the computer had it, didn't answer in time and knows nothing of it", async () => {
    const document = await make();
    await studio.asks();
    await later(document, 31);
    expect((await studio.asks()).items).toEqual([{ kind: "state", handoverId: document }]);
    expect(await read(document)).toMatchObject({ state: "waiting", mayHaveStarted: true, leftMs: 0 });
    expect(await studio.works()).toEqual(["state"]);
    expect(await read(document)).toMatchObject({ state: "no-answer", mayHaveStarted: true });
    expect((await studio.asks()).items).toEqual([]);
  });

  it("ends a yes with its half hour too: then only the computer can say whether it began", async () => {
    const confirmed = await asked();
    await phone.says("yes");
    const { items: [yes] } = await studio.asks();
    await later(confirmed, 31);
    expect((await studio.asks()).items).toEqual([{ kind: "state", handoverId: confirmed }]);
    expect(await read(confirmed)).toMatchObject({ state: "asking", mayHaveStarted: true });
    await studio.reports(studio.takes(yes!));
    expect(await read(confirmed)).toMatchObject({ state: "running" });
    const denied = await asked();
    await phone.says("no");
    await later(denied, 31);
    expect(await read(denied)).toMatchObject({ state: "denied", mayHaveStarted: false });
  });

  // ── The answer ──

  it("takes an answer once: the same again is the same, another one comes too late", async () => {
    const handoverId = await asked(), tablet = await App.pair(studio), question = (await phone.sees()).questions[0]!;
    const yes = phone.signs("yes", question), no = tablet.signs("no", question);
    const both = await Promise.all([phone.answers(handoverId, yes), tablet.answers(handoverId, no)]);
    expect(both.map(({ status }) => status).sort()).toEqual([204, 409]);
    const [first, second] = both[0]!.status === 204 ? [() => phone.answers(handoverId, yes), () => tablet.answers(handoverId, no)] : [() => tablet.answers(handoverId, no), () => phone.answers(handoverId, yes)];
    expect(await first()).toEqual(TAKEN);
    expect(await second()).toEqual({ status: 409, code: "handover_answered" });
    await studio.works();
    expect(await first()).toMatchObject({ status: 404 });
  });

  it("takes no answer to something else, from somebody else or from another time", async () => {
    const handoverId = await asked(), question = (await phone.sees()).questions[0]!, { handover, challenge } = question;
    const laptop = await Computer.enroll("Laptop"), elsewhere = await App.pair(laptop), stranger = pair(), foreign = new App(stranger.key, stranger.privateKey, f.viewer.id);
    const good = phone.signs("yes", question), wrong: [string, AgentHandoverAnswer, number, string][] = [
      ["another text", phone.signs("yes", { handover: { ...handover, text: `${TEXT}!` }, challenge }), 403, "approver_proof_invalid"],
      ["another decision", { ...good, decision: "no" }, 403, "approver_proof_invalid"],
      ["another app's signature", { ...foreign.signs("yes", question), deviceKey: phone.deviceKey }, 403, "approver_proof_invalid"],
      ["an app that this computer doesn't know", foreign.signs("yes", question), 403, "approver_proof_invalid"],
      ["an app of another computer", elsewhere.signs("yes", question), 403, "approver_proof_invalid"],
      ["another question", phone.signs("yes", { handover, challenge: randomBytes(32).toString("base64url") }), 404, "not_found"],
      ["a clock that is behind", phone.signs("yes", question, Date.now() - 6 * MINUTE), 409, "machine_clock_wrong"],
      ["a clock that is ahead", phone.signs("yes", question, Date.now() + 36 * MINUTE), 409, "machine_clock_wrong"],
    ];
    for (const [what, answer, status, code] of wrong) expect([what, await phone.answers(handoverId, answer)]).toEqual([what, { status, code }]);
    expect(await new App(phone.deviceKey, stranger.privateKey, f.creator.id).answers(handoverId, good)).toMatchObject({ status: 404 });
    expect((await row(handoverId)).answer).toBeNull();
    await pool.query("DELETE FROM remote_machine_devices WHERE device_key=$1", [phone.deviceKey]);
    expect(await phone.answers(handoverId, good)).toEqual({ status: 403, code: "approver_proof_invalid" });
    expect((await studio.asks()).items).toEqual([]);
  });

  it("leaves a question open that the computer didn't take an answer to, and tells only that app why", async () => {
    const kiosk = await App.pair(studio, false), handoverId = await asked(), question = (await kiosk.sees()).questions[0]!, refused = kiosk.signs("yes", question);
    expect(await kiosk.answers(handoverId, refused)).toEqual(TAKEN);
    expect(await studio.works()).toEqual(["answer"]);
    const reason = async (app: App, keys?: string[]) => (await app.sees(keys)).questions[0]!.refused;
    expect([await reason(kiosk), await reason(phone), await reason(phone, [phone.deviceKey, kiosk.deviceKey])]).toEqual(["app", null, "app"]);
    expect((await studio.asks()).items).toEqual([]);
    expect(await kiosk.answers(handoverId, refused)).toEqual({ status: 409, code: "handover_answered" });
    expect(await kiosk.answers(handoverId, kiosk.signs("yes", question, Date.now() + 1))).toEqual(TAKEN);
    await studio.works();
    expect((await row(handoverId)).refused_answers).toHaveLength(1);
    expect(await phone.says("yes", question)).toEqual(TAKEN);
    await studio.works();
    expect(await read(handoverId)).toMatchObject({ state: "running" });
    expect(studio.started).toEqual([handoverId]);
  });

  it("can't make up a yes: the computer takes none from a key that it doesn't know itself", async () => {
    const handoverId = await asked(), made = pair(), server = new App(made.key, made.privateKey, f.viewer.id);
    await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES($1,$2,$3)", [studio.machineId, f.viewer.id, made.key]);
    expect(await server.says("yes")).toEqual(TAKEN);
    expect(await studio.works()).toEqual(["answer"]);
    expect(await read(handoverId)).toMatchObject({ state: "asking" });
    const good = phone.signs("yes", (await phone.sees()).questions[0]!);
    for (const change of [{ deviceKey: phone.deviceKey, signature: server.signs("yes", (await phone.sees()).questions[0]!).signature }, { signedAt: good.signedAt + 1 }]) {
      await pool.query("UPDATE agent_handovers SET answer=$2 WHERE id=$1", [handoverId, JSON.stringify({ ...good, ...change })]);
      expect(await studio.works()).toEqual(["answer"]);
    }
    expect((await phone.sees()).questions[0]!.refused).toBe("signature");
    expect(studio.started).toEqual([]);
  });

  it("asks anew when the computer does: no answer to the old question counts for the new one", async () => {
    const handoverId = await asked(), kiosk = await App.pair(studio, false);
    await kiosk.says("yes"); await studio.works();
    const old = (await phone.sees()).questions[0]!;
    expect(await phone.says("yes", old)).toEqual(TAKEN);
    expect(await studio.reports(studio.next(handoverId, { state: "asking", challenge: randomBytes(32).toString("base64url") }))).toEqual(TAKEN);
    expect((await studio.asks()).items).toEqual([]);
    expect((await kiosk.sees()).questions).toMatchObject([{ refused: null }]);
    expect(await phone.says("yes", old)).toMatchObject({ status: 404 });
    expect(await phone.says("yes")).toEqual(TAKEN);
  });

  // ── Who sees what ──

  it("shows an app what its own computers ask, and of the others only which chat waits for which", async () => {
    const laptop = await Computer.enroll("Laptop\u202E"), beside = await App.pair(laptop);
    const here = await asked(), there = await asked(laptop), more = await asked(laptop), chat = (computer: string) => ({ workspaceId: f.workspace.id, chatId: "chat", computer });
    expect(await phone.sees()).toMatchObject({ questions: [{ handover: { handoverId: here } }], elsewhere: [chat("Laptop"), chat("Laptop")] });
    expect((await beside.sees()).questions.map(({ handover }) => handover.handoverId)).toEqual([there, more]);
    expect((await phone.sees([phone.deviceKey, beside.deviceKey])).elsewhere).toEqual([]);
    const nothing = await phone.sees([]);
    expect(nothing).toEqual({ questions: [], elsewhere: [chat("Studio"), chat("Laptop"), chat("Laptop")] });
    expect(JSON.stringify(nothing)).not.toContain(TEXT);
    expect(await new App(phone.deviceKey, pair().privateKey, f.creator.id).sees()).toEqual({ questions: [], elsewhere: [] });
    expect((await phone.sends(protocol.AGENT_HANDOVER_SERVER_PATHS.questions, { deviceKeys: [phone.deviceKey, phone.deviceKey] })).status).toBe(400);
  });

  it("keeps two computers apart", async () => {
    const laptop = await Computer.enroll("Laptop"), handoverId = await make();
    expect((await laptop.asks()).items).toEqual([]);
    const { items: [item] } = await studio.asks(), said = studio.takes(item!);
    expect(await laptop.reports(said)).toMatchObject({ status: 404 });
    expect(await laptop.reports({ kind: "unknown", handoverId })).toMatchObject({ status: 404 });
    expect(await read(handoverId)).toMatchObject({ state: "waiting" });
    expect(await studio.reports(said)).toEqual(TAKEN);
  });

  it("listens only to the computer's own key, of now, while it is enrolled", async () => {
    await make();
    const { items: [item] } = await studio.asks(), said = studio.takes(item!), { handover } = item as { handover: AgentHandover }, old = Date.now() - 6 * MINUTE;
    for (const speaks of [(how: object) => studio.asks(how), (how: object) => studio.reports(said, how)]) {
      expect(await speaks({ key: pair().privateKey })).toMatchObject({ status: 403, code: "machine_proof_invalid" });
      expect(await speaks({ at: old })).toMatchObject({ status: 409, code: "machine_clock_wrong" });
    }
    expect((await studio.says(protocol.AGENT_HANDOVER_SERVER_PATHS.report, protocol.AGENT_HANDOVER_SERVER_CONTEXTS.request, { report: said })).status).toBe(403);
    expect((await studio.says(protocol.AGENT_HANDOVER_SERVER_PATHS.request, protocol.AGENT_HANDOVER_SERVER_CONTEXTS.request, { takes: true, more: 1 })).status).toBe(400);
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [f.viewer.id]);
    for (const refused of [await studio.asks(), await studio.reports(said)]) expect(refused).toMatchObject({ status: 403, code: "remote_machines_not_available" });
    expect(await phone.answers(id(), phone.signs("yes", { handover, challenge: "A".repeat(43) }))).toMatchObject({ status: 403, code: "remote_machines_not_available" });
    await pool.query("UPDATE remote_machines SET released_at=clock_timestamp(),name=NULL WHERE id=$1", [studio.machineId]);
    for (const refused of [await studio.asks(), await studio.reports(said)]) expect(refused).toMatchObject({ status: 410, code: "machine_released" });
  });

  // ── What ends it ──

  it.each<[string, () => Promise<unknown>, string, string, string | null]>([
    ["the person's role", () => pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [f.viewer.id]), "failed", "refused", "no-access"],
    ["the person's place in the organization", () => pool.query("DELETE FROM organization_members WHERE user_id=$1", [f.viewer.id]), "failed", "refused", "no-access"],
    ["the chat", () => pool.query("UPDATE cloud_v2_chats SET deleted_at=clock_timestamp() WHERE workspace_id=$1", [f.workspace.id]), "dropped", "dropped", null],
    ["the person's place on that computer", () => pool.query("DELETE FROM remote_machine_people WHERE machine_id=$1 AND user_id=$2", [studio.machineId, f.viewer.id]), "failed", "refused", "no-access"],
  ])("goes no further without %s, wherever it is on its way", async (what, end, ran, waited, reason) => {
    await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [studio.machineId, f.creator.id]);
    const begun = await running(), answered = await asked();
    await phone.says("yes");
    const document = await make(), { items } = await studio.asks();
    expect(items.map(({ kind }) => kind)).toEqual(["answer", "handover"]);
    await studio.reports(studio.takes(items[1]!));
    const question = (await phone.sees()).questions[0]!, waits = await make();
    await end();
    if (what !== "the person's role") expect(await phone.sees()).toEqual({ questions: [], elsewhere: [] });
    expect((await phone.says("yes", question)).status).toBe(what === "the person's role" ? 403 : 404);
    expect((await studio.asks()).items).toEqual([]);
    expect((await pool.query("SELECT id,state,reason,document,may_have_started FROM agent_handovers ORDER BY created_at")).rows).toEqual([
      { id: begun, state: ran, reason, document: null, may_have_started: true }, { id: answered, state: waited, reason, document: null, may_have_started: true },
      ...[document, waits].map(each => ({ id: each, state: waited, reason, document: null, may_have_started: false })),
    ]);
    const word = studio.next(begun, { state: "done", chat: CHAT, result: { text: "Late", cut: false } });
    expect(await studio.reports(word)).toEqual(TAKEN);
    expect(await row(begun)).toMatchObject({ state: ran, reason, result: null });
  });

  it("carries nothing while connections are paused, and goes on where it was afterwards", async () => {
    const begun = await running(), open = await asked(), question = (await phone.sees()).questions[0]!, waits = await make();
    const word = studio.next(begun, { state: "needs_answer", chat: CHAT });
    await pause(true);
    for (const refused of [await studio.asks(), await studio.reports(word), await phone.says("yes", question)]) expect(refused).toMatchObject({ status: 503, code: "remote-access-paused" });
    await pool.query("UPDATE agent_handover_computers SET asked_at=clock_timestamp()-interval '3 minutes' WHERE machine_id=$1", [studio.machineId]);
    await pause(false);
    expect((await studio.asks()).items.map(({ kind }) => kind)).toEqual(["state", "handover"]);
    expect(await studio.reports(word)).toEqual(TAKEN);
    expect(await phone.says("yes", question)).toEqual(TAKEN);
    expect((await studio.asks()).items.map(({ kind }) => kind)).toEqual(["answer", "handover"]);
    expect([(await read(begun)).state, (await read(open)).state, (await read(waits)).state]).toEqual(["needs_answer", "asking", "waiting"]);
  });

  it("ends a question that a pause begins during", async () => {
    const waiting = studio.asks({ app: held });
    await vi.waitFor(() => expect((signals as unknown as { waiting: Map<string, unknown> }).waiting.size).toBe(1));
    await pause(true);
    expect(await waiting).toMatchObject({ status: 503, code: "remote-access-paused" });
  });

  it("gives a computer that takes nothing no new work, but its stops, and refuses what still waited", async () => {
    const begun = await running(), arrived = await make();
    await studio.asks();
    const waits = await make();
    await stop(begun);
    expect((await studio.asks({ takes: false })).items).toMatchObject([{ kind: "stop", handoverId: begun }, { kind: "handover", handover: { handoverId: arrived } }]);
    expect(await read(waits)).toMatchObject({ state: "refused", refusal: { reason: "administrator" }, mayHaveStarted: false });
    expect(await ask("", { contextId, handoverId: id(), computerId: studio.hostId, to: NEW_CHAT, text: TEXT })).toMatchObject({ status: 409 });
    expect((await studio.asks({ takes: true })).items).toMatchObject([{ kind: "stop" }, { kind: "handover" }]);
    await make();
  });

  it("stops at the computer what has begun there, unless a person wrote in that chat since", async () => {
    const ended = await running();
    expect(await stop(ended)).toMatchObject({ state: "running", stop: "asked" });
    for (let lost = 0; lost < 2; lost++) expect((await studio.asks()).items).toEqual([{ kind: "stop", handoverId: ended }]);
    expect(await studio.works()).toEqual(["stop"]);
    expect(await read(ended)).toMatchObject({ state: "stopped", stop: "ended" });

    const kept = await running();
    await stop(kept);
    expect(await studio.reports(studio.next(kept, { state: "running", chat: CHAT, stop: "person-since" }))).toEqual(TAKEN);
    expect((await studio.asks()).items).toEqual([]);
    expect(await studio.reports(studio.next(kept, { state: "done", chat: CHAT }))).toEqual(TAKEN);
    expect(await read(kept)).toMatchObject({ state: "done", stop: "person-since" });
  });

  it("offers no document and no yes once the work was stopped", async () => {
    const answered = await asked();
    await phone.says("yes");
    const document = await make();
    expect((await studio.asks()).items.map(({ kind }) => kind)).toEqual(["answer", "handover"]);
    for (const each of [answered, document]) expect(await stop(each)).toMatchObject({ mayHaveStarted: true, stop: "asked" });
    expect(await studio.works()).toEqual(["stop", "stop"]);
    expect(await read(answered)).toMatchObject({ state: "stopped", mayHaveStarted: false });
    expect(await read(document)).toMatchObject({ state: "stopped", mayHaveStarted: true });
    expect(studio.started).toEqual([]);
  });

  it("fills an answer to a computer up to its limit, and gives the rest with the next one", async () => {
    const text = "☃".repeat(16_384), all: string[] = [];
    for (let n = 0; n < 24; n++) all.push(await make(studio, { text }));
    const seen: string[] = [];
    for (const least of [15, 1]) {
      const { items } = await studio.asks();
      expect(items.length).toBeGreaterThanOrEqual(least);
      expect(Buffer.byteLength(JSON.stringify({ items }))).toBeLessThanOrEqual(protocol.AGENT_HANDOVER_SERVER_LIMITS.replyBodyBytes);
      for (const item of items) { seen.push((item as { handover: AgentHandover }).handover.handoverId); await studio.reports(studio.takes(item)); }
    }
    expect(seen).toEqual(all);
    const longest = { text: "\u0001".repeat(64 * 1024), cut: true };
    await phone.says("yes"); await studio.works();
    expect(await studio.reports(studio.next(all[0]!, { state: "done", chat: CHAT, result: longest }))).toEqual(TAKEN);
    expect((await read(all[0]!)).result).toEqual(longest);
  });

  it("is part of what the person's apps are told to look at, and changes when a question does", async () => {
    const devices = f.cp.routes.localDevices!.devices, waiting = () => withSystemTx(pool, tx => devices.alsoWaiting!(tx, f.viewer.id));
    const states = [await waiting()], kiosk = await App.pair(studio, false);
    await asked(); states.push(await waiting());
    await kiosk.says("yes"); states.push(await waiting());
    await studio.works(); states.push(await waiting());
    expect([states[0], states[2]]).toEqual(["", ""]);
    expect(new Set([states[0], states[1], states[3]]).size).toBe(3);
  });

  it("tells the apps of nothing during a pause or without the person's role, and of the same question afterwards", async () => {
    const devices = f.cp.routes.localDevices!.devices, waiting = () => withSystemTx(pool, tx => devices.alsoWaiting!(tx, f.viewer.id));
    await asked();
    const open = await waiting(), { rows: [{ staff_role: role }] } = await pool.query("SELECT staff_role FROM users WHERE id=$1", [f.viewer.id]);
    await pause(true);
    expect(await waiting()).toBe("");
    await pause(false);
    expect(await waiting()).toBe(open);
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [f.viewer.id]);
    expect(await waiting()).toBe("");
    await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [f.viewer.id, role]);
    expect([open, await waiting()]).toEqual([expect.stringMatching(/./), open]);
  });
});
