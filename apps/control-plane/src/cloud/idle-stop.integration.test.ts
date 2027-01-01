import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CLOUD_V2_IDLE_STOP_MS, CLOUD_V2_QUIET_STOP_MS, cloudV2LifecycleDue } from "./lifecycle.js";
import { CloudV2Store } from "./store.js";
import { hashCloudV2Token } from "./tokens.js";

const features = (file: string) => (JSON.parse(readFileSync(new URL(`../client-contracts/${file}.json`, import.meta.url), "utf8")) as
  { headers: Record<string, string> }).headers["X-Zeros-Worker-Features"]!;
const NOW = features("worker-next"), QUIET = "quiet-report-v1";
/** Every kept release whose worker doesn't say that yet, and today's worker without it, for when none of them is left. */
const OLDER = [...readdirSync(new URL("../client-contracts/released/", import.meta.url)).flatMap(name => {
  const version = /^worker-(.+)\.json$/.exec(name)?.[1];
  return version ? [[version, features(`released/worker-${version}`)] as const] : [];
}), [`today without ${QUIET}`, NOW.split(",").filter(feature => feature !== QUIET).join(",")] as const]
  .filter(([, offered]) => !offered.split(",").includes(QUIET));

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("when a cloud machine goes to sleep", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  type Way = "https" | "relay";
  let offered = NOW, way: Way = "https";
  async function running(options: { features?: string; way?: Way; personal?: boolean } = {}) {
    offered = options.features ?? NOW; way = options.way ?? "https";
    f = await executionFixture(pool, { agentProgress: true, programActivity: true, live: true, ...(options.personal ? { personal: true } : {}) });
    await f.login();
    if (!options.personal) await f.activate();
    expect((await f.hello(offered)).status).toBe(200);
    // The fixture only just booted. Its setup is over.
    await pool.query("UPDATE cloud_v2_execution_contexts SET expires_at=now() WHERE workspace_id=$1 AND kind='bootstrap'", [f.workspace.id]);
  }
  /** What the worker says, on the way it really takes. */
  async function says(word: "busy" | "nothing") {
    if (way === "https") {
      expect((await f.worker("activity", { idle: word === "nothing" }, { features: offered })).status).toBe(200);
      return;
    }
    const row = (await pool.query("SELECT worker_boot_id,access_epoch FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
    expect(await f.cp.store.relayActivity({ workspaceId: f.workspace.id, bootId: row.worker_boot_id, accessEpoch: row.access_epoch,
      workerTokenHash: hashCloudV2Token(f.token).toString("hex") }, word === "nothing", undefined, offered.split(",").includes(QUIET))).not.toBeNull();
  }
  const seconds = (clock: string) => clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  /** Whether the machine would be stopped this long after its last sign of life, asked from the probe, the list and the final stop. */
  async function stopsAt(clock: string): Promise<boolean> {
    await pool.query("UPDATE cloud_v2_workspaces SET active_at=clock_timestamp()-make_interval(secs => $2),updated_at=clock_timestamp()-interval '3 hours' WHERE id=$1",
      [f.workspace.id, seconds(clock)]);
    const now = new Date(), before = new Date(+now - CLOUD_V2_IDLE_STOP_MS), id = f.workspace.id;
    const probe = (await withSystemTx(pool, tx => tx.query(`SELECT ${cloudV2LifecycleDue(now, true, false, true).text} AS due`))).rows[0].due;
    const listed = (await f.cp.store.idleSince(before)).some(row => row.id === id);
    const client = await pool.connect();
    try {
      // The real stop on its own connection, taken back afterwards, so a later moment can be asked too.
      await client.query("BEGIN");
      const inside = Object.create(client, { release: { value: () => {} }, query: { value: (text: string, values?: unknown[]) => {
        const rest = text.replace(/^(BEGIN|COMMIT)[^;]*;?/, "");
        return rest ? client.query(rest, values) : Promise.resolve({ rows: [], rowCount: 0 });
      } } });
      await new CloudV2Store({ connect: async () => inside } as unknown as pg.Pool, undefined, undefined, undefined, true, false, true).stopIdle(id, before);
      const state = (await client.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].state;
      expect({ probe, listed, stopped: state === "stopping" }).toEqual({ probe: listed, listed, stopped: listed });
    } finally { await client.query("ROLLBACK"); client.release(); }
    return listed;
  }
  async function turn(state: "accepted" | "completed" = "accepted") {
    const sent = await f.dispatch();
    expect((await f.worker("turn-lease", sent.lease)).status).toBe(200);
    const { userMessageId, dispatchId } = sent.begin;
    expect((await f.worker("prompts/outcome", { userMessageId, dispatchId, state: "accepted" })).status).toBe(200);
    const end = async () => expect((await f.worker("prompts/outcome", { userMessageId, dispatchId, state: "completed" })).status).toBe(200);
    if (state === "completed") await end();
    return { ...sent, end };
  }

  it("counts five minutes after the machine's own word, and fifteen without it", () => {
    expect([CLOUD_V2_QUIET_STOP_MS, CLOUD_V2_IDLE_STOP_MS]).toEqual([5 * 60_000, 15 * 60_000]);
  });

  describe.each<Way>(["https", "relay"])("told over %s", way => {
    it.each([false, true])("sleeps five minutes after the last activity once nothing is going on (personal=%s)", async personal => {
      await running({ way, personal });
      await says("busy"); await says("nothing");
      expect(await stopsAt("4:59")).toBe(false);
      expect(await stopsAt("5:01")).toBe(true);
    });

    it("never takes a machine at work for a sleeping one: background work, setup, typing or an upload", async () => {
      await running({ way });
      await says("nothing"); await says("busy");
      // The next report comes after five minutes. One or two of them may get lost.
      for (const clock of ["4:59", "5:01", "10:01", "14:59"]) expect(await stopsAt(clock)).toBe(false);
      expect(await stopsAt("15:01")).toBe(true);
      await says("busy"); await says("nothing");
      expect(await stopsAt("5:01")).toBe(true);
    });

    it("keeps today's fifteen minutes until the first word, as during a long first clone", async () => {
      await running({ way });
      for (const clock of ["4:59", "5:01", "14:59"]) expect(await stopsAt(clock)).toBe(false);
      expect(await stopsAt("15:01")).toBe(true);
    });

    it.each(OLDER)("keeps today's fifteen minutes for a worker of %s, which reports less exactly", async (_version, features) => {
      await running({ way, features });
      await says("busy"); await says("nothing");
      for (const clock of ["4:59", "5:01", "14:59"]) expect(await stopsAt(clock)).toBe(false);
      expect(await stopsAt("15:01")).toBe(true);
    });
  });

  it("never stops a turn that waits quietly for its tool, whatever was said before", async () => {
    await running();
    const running_ = await turn();
    await says("nothing");
    for (const clock of ["4:59", "5:01", "15:01", "2:00:00"]) expect(await stopsAt(clock)).toBe(false);
    await running_.end();
    expect(await stopsAt("4:59")).toBe(false);
    expect(await stopsAt("5:01")).toBe(true);
  });

  it("stays awake for an open question until the worker ends it after its own fifteen minutes", async () => {
    await running();
    const asked = await turn();
    expect((await f.worker("activity", { idle: true, waiting: { seq: 1, chats: [asked.input.chatId] } }, { features: offered })).status).toBe(200);
    expect((await pool.query("SELECT awaiting_input FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [f.workspace.id])).rows).toEqual([{ awaiting_input: true }]);
    for (const clock of ["4:59", "5:01", "14:59", "15:01"]) expect(await stopsAt(clock)).toBe(false);
    await asked.end();
    expect(await stopsAt("5:01")).toBe(true);
  });

  it("starts the five minutes again with a person's input, and with a message that waits not at all", async () => {
    await running();
    await says("nothing");
    expect(await stopsAt("5:01")).toBe(true);
    const { access_epoch: epoch } = (await pool.query("SELECT access_epoch FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
    await f.cp.store.markMachinePersonActivity(f.workspace.id, epoch);
    expect((await f.cp.store.idleSince(new Date(Date.now() - CLOUD_V2_IDLE_STOP_MS))).some(row => row.id === f.workspace.id)).toBe(false);
    expect((await f.send()).status).toBeLessThan(300);
    expect(await stopsAt("5:01")).toBe(false);
  });

  it("stays awake for a program at work beyond the word, and sleeps five minutes after its last report", async () => {
    await running();
    await says("nothing");
    expect((await f.worker("program-activity", {})).status).toBe(200);
    for (const clock of ["5:01", "15:01"]) expect(await stopsAt(clock)).toBe(false);
    await pool.query("UPDATE cloud_v2_machine_activity SET program_at=clock_timestamp()-interval '5 minutes 1 second' WHERE workspace_id=$1", [f.workspace.id]);
    expect(await stopsAt("4:59")).toBe(false);
    expect(await stopsAt("5:01")).toBe(true);
  });

  it("doesn't pass the word on to another program start on the machine", async () => {
    await running();
    await says("nothing");
    await pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, randomUUID()]);
    expect(await stopsAt("5:01")).toBe(false);
    expect(await stopsAt("15:01")).toBe(true);
  });

  it("writes the word once, not with every pulse", async () => {
    await running();
    const row = async () => (await pool.query("SELECT xmin,quiet_boot_id FROM cloud_v2_machine_activity WHERE workspace_id=$1", [f.workspace.id])).rows;
    await says("busy");
    expect(await row()).toEqual([]);
    await says("nothing");
    const first = await row();
    expect(first).toEqual([{ xmin: expect.any(String), quiet_boot_id: f.boot }]);
    await says("nothing");
    way = "relay"; await says("nothing");
    expect(await row()).toEqual(first);
    await says("busy");
    const work = await row();
    expect(work[0].quiet_boot_id).toBeNull();
    await says("busy");
    expect(await row()).toEqual(work);
  });
});
