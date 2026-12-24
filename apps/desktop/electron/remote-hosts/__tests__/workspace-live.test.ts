// The rehearsal of a command in another Cloud workspace on one machine: the
// clicks of the live run (workspace-live-app.ts) in the app's real dialogs,
// Zeros' own routes over a test PostgreSQL, and both workers' own parts for
// these commands. Imitated: the sign-in, the agent and the machines that sleep.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import type { LocalCommandDevice, LocalCommandResult } from "@zeros/protocol/local-commands";
import { WORKSPACE_COMMAND_APPROVALS_FEATURE, type WorkspaceCommandRun } from "@zeros/protocol/workspace-commands";
import { rehearsalWindow } from "./connect-live-window";
import { commandInOtherWorkspace } from "./workspace-live-app";

const DATABASE = process.env.TEST_DATABASE_URL, FEATURES = "prompt-outbox-v1,local-commands-v1,device-commands-v1,workspace-commands-v1";
type Pool = { query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }>; end(): Promise<void> };
type Headers = Record<string, string>;
interface Fixture {
  owner: { id: string; authentication: { sessionId: string } }; workspaceId: string; organizationId: string; signals: { close(): Promise<void> }; workspaces: unknown;
  requests: { advertise(token: string, boot: string, enabled: boolean, handoff: undefined, tx: undefined, workspaces: boolean): Promise<unknown> };
  store: { rotateWorkerToken(id: string): Promise<string>; beginWorkerHello(token: string, boot: string): Promise<unknown>; acceptWorkerHello(token: string, boot: string): Promise<unknown>;
    createWorkspace(input: object): Promise<{ id: string }>; transition(id: string, from: string[], to: string): Promise<unknown> };
  app: { route(path: string, routes: unknown): void; request(path: string, init: object): Response | Promise<Response> };
  call(path: string, method?: string, body?: unknown, headers?: Headers): Response | Promise<Response>;
  register(device: string, user: unknown, request: string, name: string, features: string): Promise<{ headers: Headers; device: LocalCommandDevice }>;
  prompt(): unknown; submit(prompt: unknown, headers: Headers): Response | Promise<Response>;
}
type Call = (method: "GET" | "POST", path: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal) => Promise<Record<string, unknown>>;
interface Commands { hint(): void; dispose(): Promise<void> }
const { Pool } = createRequire(resolve("apps/control-plane/package.json"))("pg") as { Pool: new (options: object) => Pool };
// Compiled with their own packages' settings, never with the desktop's.
const from = <T>(file: string) => import(pathToFileURL(resolve("apps", file)).href) as Promise<T>;

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_WORKSPACE_LIVE === "1" && !!DATABASE)("runs a command in another workspace after a yes in the app, never after a no or Stop", async () => {
  const { localCommandsFixture } = await from<{ localCommandsFixture(pool: Pool, options: object): Promise<Fixture> }>("control-plane/src/cloud/local-commands/test-fixture.ts");
  const { createCloudV2WorkerRoutes } = await from<{ createCloudV2WorkerRoutes(deps: object): unknown }>("control-plane/src/cloud/worker-routes.ts");
  const { requestLocalCommand } = await from<{ requestLocalCommand(call: Call, request: object, signal: AbortSignal): Promise<{ result: LocalCommandResult }> }>("cloud-worker/src/local-commands/client.ts");
  const { WorkspaceCommands } = await from<{ WorkspaceCommands: new (options: object) => Commands }>("cloud-worker/src/local-commands/workspace-commands.ts");
  const { runCommand } = await from<{ runCommand(command: object, options: object): Promise<unknown> }>("cloud-worker/src/local-commands/runner.ts");
  const pool = new Pool({ connectionString: DATABASE, max: 8 });
  onTestFinished(() => pool.end());
  const f = await localCommandsFixture(pool, { deviceCommands: true, workspaceCommands: true, teamSharing: true });
  onTestFinished(() => f.signals.close());
  const unused = async () => { throw new Error("unused"); };
  f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true, localCommands: { requests: f.requests, signals: f.signals, workspaces: f.workspaces }, config: unused, githubToken: unused }));
  const root = mkdtempSync(join(realpathSync("/tmp"), "zworkspace-")), folder = join(root, "other"), appHome = join(root, "app"), session = f.owner.authentication.sessionId, as = { "x-test-actor": f.owner.id, "x-test-session": session };
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [folder, appHome]) mkdirSync(path, { mode: 0o700 });

  /** A worker's calls, once it said hello as the hello route has it. */
  const boot = async (workspaceId: string): Promise<Call> => {
    const token = await f.store.rotateWorkerToken(workspaceId), id = randomUUID();
    await f.store.beginWorkerHello(token, id);
    await f.requests.advertise(token, id, true, undefined, undefined, true);
    await f.store.acceptWorkerHello(token, id);
    return async (method, path, body, _timeoutMs, signal) => {
      const reply = await f.app.request(`/v2/cloud/worker/${path}`, { method, ...(signal ? { signal } : {}), ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
        headers: { ...(method === "POST" ? { "content-type": "application/json" } : {}), authorization: `Bearer ${token}`, "x-zeros-worker-boot": id, "x-zeros-worker-features": FEATURES } });
      if (reply.status >= 400) throw Object.assign(new Error("refused"), { status: reply.status });
      return reply.status === 204 ? {} : await reply.json() as Record<string, unknown>;
    };
  };
  const mac = await f.register(randomUUID(), f.owner, randomUUID(), "Fixture Mac", WORKSPACE_COMMAND_APPROVALS_FEATURE);
  await f.submit(f.prompt(), { ...mac.headers, ...as });
  const asker = await boot(f.workspaceId);
  const { id: other } = await f.store.createWorkspace({ id: randomUUID(), organizationId: f.organizationId, creatorUserId: f.owner.id, name: "Other", repository: "example/other", sourceRepositoryId: "43", branch: "work", baseBranch: "main", computerBuildId: null });
  await pool.query("UPDATE cloud_v2_workspaces SET title=CASE WHEN id=$1 THEN 'Fix export' ELSE 'Fix login' END WHERE org_id=$2", [other, f.organizationId]);
  await f.store.transition(other, ["creating"], "running");

  // The other workspace's machine: it stops and starts as Zeros wants it.
  let commands: Commands | undefined, pull: Call | undefined, over = false, wakes = 0;
  const ran: string[] = [];
  const machine = (async () => {
    while (!over) {
      const { state } = (await pool.query<{ state: string }>("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [other])).rows[0]!;
      if (state === "stopping") {
        await commands?.dispose();
        commands = pull = undefined;
        await f.store.transition(other, ["stopping"], "stopped");
      } else if (state === "starting") {
        wakes++;
        // Long enough to see the row and to press Stop.
        await new Promise(resolve => setTimeout(resolve, 3_000));
        const call = pull = await boot(other);
        commands = new WorkspaceCommands({ call, admit: () => () => {}, changed: () => {}, run: (command: WorkspaceCommandRun, signal: AbortSignal) => {
          ran.push(command.command);
          return runCommand({ ...command, cwd: folder }, { signal, env: { PATH: process.env.PATH }, redact: (text: string) => text });
        } });
      }
      if (pull && (await pull("POST", "prompts/pull", { waitMs: 0 })).commands) commands!.hint();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  })();
  onTestFinished(async () => { over = true; await machine; await commands?.dispose(); });

  let turn = new AbortController();
  const page = await rehearsalWindow({ person: { user: f.owner.id, session, organization: f.organizationId, workspace: f.workspaceId, title: "Fix login", other }, device: mac.device, folder: appHome,
    zeros: async (path, init) => f.app.request(path, { ...init, headers: { ...init.headers, ...as } }),
    stopAgent: () => turn.abort(),
    agent: async prompt => {
      const asked = /^Call RunLocalCommand exactly once, with workspace "(.+?)" and this exact command, unchanged: (.+?) Set no working directory\. .* one line only: (\S+) /.exec(prompt)!;
      turn = new AbortController();
      const { result } = await requestLocalCommand(asker, { chatId: "chat", executionId: "native-execution", input: { command: asked[2]!, workspace: asked[1]! } }, turn.signal);
      const row = `outcome: ${result.outcome}\nworkspace: ${asked[1]}\n${"code" in result ? `exit code: ${result.code}\n` : ""}`;
      return { row, said: result.outcome === "completed" ? `${asked[3]} ${result.stdout!.trim().split("\n").at(-1)}` : "It did not run." };
    } });
  const pictures = process.env.ZEROS_TEST_CONNECT_PICTURES;
  const outcome = await commandInOtherWorkspace({ page, workspace: "Fix login", other: "Fix export", stage: step => console.error(`[workspace-live] ${step}`),
    picture: async name => { if (pictures) await page.screenshot({ path: join(pictures, `workspace ${name}.png`) }); } });
  expect(outcome).toEqual({ ok: true, step: "done" });
  expect(ran.map(command => command.slice(0, 5))).toEqual(["echo ", "echo "]);
  expect(wakes).toBe(2);
  expect(readdirSync(folder)).toEqual([]);
}, 5 * 60_000);
