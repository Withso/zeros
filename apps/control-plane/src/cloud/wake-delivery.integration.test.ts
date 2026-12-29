import { generateKeyPairSync, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import type { CloudV2Compute } from "./boat.js";
import { CloudV2Lifecycle } from "./lifecycle.js";
import { CloudV2Store } from "./store.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const pin = "b".repeat(64), sandbox = "bx_wake1234";

/** One machine: a sign-in file, and a program that reads it at every start and says hello with a new boot. */
class Machine {
  token: string | null = null; boot: string | null = null;
  readonly calls: string[] = [];
  /** Commands Boat accepted and still holds; their answers were lost. */
  readonly held: string[] = [];
  holdDeliveries = false;
  constructor(private readonly store: CloudV2Store) {}
  run(command: string): string {
    const sent = [...command.matchAll(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/g)].map(match => Buffer.from(match[1]!, "base64").toString("utf8")).find(value => value.startsWith("zw2w_"));
    if (sent) { this.token = sent; this.boot = randomUUID(); }
    return "";
  }
  runHeld(): void { this.run(this.held.at(-1)!); this.held.length = 0; }
  /** The program's hello: whether the server took it. `accept` also lets it finish its configuration. */
  async hello(accept = true): Promise<boolean> {
    const session = await this.store.beginWorkerHello(this.token!, this.boot!);
    if (!session) return false;
    return !accept || Boolean(await this.store.acceptWorkerHello(this.token!, this.boot!, session));
  }
  readonly compute = {
    resume: async () => { this.calls.push("resume"); },
    exec: async (_id: string, command: string) => {
      const delivers = command.includes("systemctl restart zeros-worker.service");
      this.calls.push(delivers ? "deliver" : "exec");
      if (delivers && this.holdDeliveries) { this.held.push(command); throw new Error("the answer got lost"); }
      return { exitCode: 0, stdout: this.run(command), timedOut: false };
    },
    execLong: async () => ({ exitCode: 0, stdout: "", timedOut: false }),
    hostPort: async () => { this.calls.push("host"); return { url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" }; },
  } as unknown as CloudV2Compute;
}

database("sign-in delivery on a wake", () => {
  let pool: pg.Pool, store: CloudV2Store, machine: Machine, lifecycle: CloudV2Lifecycle;
  const id = randomUUID(), org = randomUUID(), user = randomUUID();
  const publicKeys = [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, `${user}@example.test`]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,false,true)", [org, `org-${org}`, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    store = new CloudV2Store(pool);
    machine = new Machine(store);
    lifecycle = new CloudV2Lifecycle({ store, compute: machine.compute, publicKeys, sleep: async () => {}, logger: { warn: () => {} },
      runtime: { sha256: pin, url: async () => "https://example.test/runtime.tar.gz" },
      sealPortToken: () => ({ encrypted: true }), stopWorker: async () => true, bootEnv: () => ({ ZEROS_WORKSPACE_ID: id }), sandboxName: () => "fixture" });
    await store.createWorkspace({ id, organizationId: org, creatorUserId: user, name: "Fixture", repository: "fixture/app", branch: "topic", baseBranch: "main", computerBuildId: null });
    await store.transition(id, ["creating"], "running", { boatSandboxId: sandbox });
    await store.transition(id, ["running"], "stopping");
    await store.transition(id, ["stopping"], "stopped", { revoke: true });
    await store.transition(id, ["stopped"], "starting");
  });
  /** The next look, as if its wait had passed. */
  const look = async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET next_attempt_at=clock_timestamp() WHERE id=$1 AND state='starting'", [id]);
    await lifecycle.tick(); await lifecycle.drain?.();
  };
  const state = async () => (await store.get(id, user)).state;
  /** A first delivery Boat holds, whose answers are lost; then a second one that arrives. */
  const lostThenDelivered = async () => {
    machine.holdDeliveries = true; await look();
    expect(machine.held.length).toBeGreaterThan(0);
    machine.holdDeliveries = false; await look();
  };

  it("replaces a dead sign-in that a held command put back before the program signed in", async () => {
    await lostThenDelivered();
    machine.runHeld();
    expect(await machine.hello()).toBe(false);
    machine.calls.length = 0;
    await look();
    expect(machine.calls).toContain("deliver");
    expect(await machine.hello()).toBe(true);
    expect(await state()).toBe("running");
  });

  it.each([["signed in and is still configuring", false], ["is running", true]] as const)("replaces it after the program %s", async (_name, accept) => {
    await lostThenDelivered();
    expect(await machine.hello(accept)).toBe(true);
    machine.runHeld();
    expect(await machine.hello()).toBe(false);
    machine.calls.length = 0;
    await look();
    expect(machine.calls).toContain("deliver");
    expect(await machine.hello()).toBe(true);
    expect(await state()).toBe("running");
  });
});
