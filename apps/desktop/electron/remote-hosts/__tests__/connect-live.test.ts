// The rehearsal of `zeros connect` on one machine: the installed release in a
// real terminal, and Zeros' own routes over a test PostgreSQL. The sign-in is
// imitated, and the agent is the worker's calls. The app answers twice: once by
// its own code without a window (the Dev approver), once by the clicks of the
// live run in its real dialogs (connect-live-window.ts).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { expect, it, onTestFinished } from "vitest";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { runDevApprover, type ApproverAccount } from "../../../src/cli-dev-approver";
import { connectFromCloudChat } from "./connect-live-app";
import { rehearsalWindow } from "./connect-live-window";
import { signIn, toApp, toComputer, type Said, type Told } from "./connect-live-handover";
import { deviceSignIn } from "./fixtures/device-sign-in";
import { handover } from "./relay-journey-handover";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), DATABASE = process.env.TEST_DATABASE_URL;
type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
type Person = { id: string; email: string; identity: { subject: string }; authentication: { sessionId: string } };
type Headers = Record<string, string>;
interface Fixture {
  owner: Person; workspaceId: string; organizationId: string; requests: unknown; signals: { close(): Promise<void> };
  store: { rotateWorkerToken(id: string): Promise<string>; acceptWorkerHello(token: string, boot: string): Promise<unknown> };
  app: { route(path: string, routes: unknown): void; request(path: string, init: object): Response | Promise<Response> };
  call(path: string, method?: string, body?: unknown, headers?: Headers): Response | Promise<Response>;
  register(): Promise<{ headers: Headers; device: LocalCommandDevice }>; prompt(): unknown; submit(prompt: unknown, headers: Headers): Response | Promise<Response>;
}
const { Pool } = createRequire(resolve("apps/control-plane/package.json"))("pg") as { Pool: new (options: object) => Pool };
// Compiled with the control plane's own settings, never with the desktop's.
const server = <T>(file: string) => import(pathToFileURL(resolve("apps/control-plane/src/cloud", file)).href) as Promise<T>;

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_CONNECT_LIVE === "1" && !!DATABASE).each(["the app's own code", "clicks in its window"])("serves one computer's commands from a real terminal, answered there and by %s", async by => {
  const { localCommandsFixture } = await server<{ localCommandsFixture(pool: Pool, options: object): Promise<Fixture> }>("local-commands/test-fixture.ts");
  const { createCloudV2WorkerRoutes } = await server<{ createCloudV2WorkerRoutes(deps: object): unknown }>("worker-routes.ts");
  const pool = new Pool({ connectionString: DATABASE, max: 8 });
  onTestFinished(() => pool.end());
  const f = await localCommandsFixture(pool, { deviceCommands: true });
  onTestFinished(() => f.signals.close());
  f.app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: "a".repeat(64), promptOutbox: true, localCommands: { requests: f.requests, signals: f.signals },
    config: async () => { throw new Error("unused"); }, githubToken: async () => { throw new Error("unused"); } }));
  const { owner } = f, session = owner.authentication.sessionId, as = { "x-test-actor": owner.id, "x-test-session": session };

  // The terminal's own sign-in, beside the app's.
  const cli = `session_${randomUUID()}`, atTerminal = { ...as, "x-test-session": cli };
  await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
    VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '1 day')`, [cli, owner.identity.subject, owner.id]);
  const signIns = deviceSignIn<"owner">(() => ({ subject: owner.identity.subject, email: owner.email, sessionId: cli })), at = `/preview/p/${LEASE}`;
  const preview = createServer((request, response) => void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString(), gone = new AbortController();
    response.once("close", () => gone.abort());
    let reply = await signIns.answer(request.url!, body);
    if (!reply) {
      const route = request.url!.slice(at.length), known = signIns.tokens.has(request.headers.authorization?.slice(7) ?? "");
      if (!known) reply = Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      else if (route === "/v1/me") reply = Response.json({ user: { id: owner.id, staffRole: null }, capabilities: { createOrganization: false, remoteMachines: true } });
      else if (route === "/v1/auth/sessions/end-current") reply = new Response(null, { status: 204 });
      else {
        const headers = Object.fromEntries(Object.entries(request.headers).flatMap(([key, value]) => typeof value === "string" && !["host", "connection", "content-length", "transfer-encoding"].includes(key) ? [[key, value]] : []));
        reply = await f.app.request(route, { method: request.method!, signal: gone.signal, headers: { ...headers, ...atTerminal }, ...(body && { body }) });
      }
    }
    response.writeHead(reply.status, Object.fromEntries(reply.headers));
    if (reply.body) Readable.fromWeb(reply.body as never).on("error", () => response.destroy()).pipe(response); else response.end();
  })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); }));
  preview.listen(0, "127.0.0.1");
  await once(preview, "listening");
  onTestFinished(() => { preview.closeAllConnections(); preview.close(); });

  const root = mkdtempSync(join(realpathSync("/tmp"), "zconnect-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string) => { const path = join(root, name); mkdirSync(path, { mode: 0o700 }); return path; };
  const home = folder("home"), shared = folder("shared"), appHome = folder("app"), files = handover(shared), signal = AbortSignal.timeout(9 * 60_000);
  const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "connect-live-computer.ts"), "--name", "linux", "--preview", LEASE, "--handover", shared, "--wait-minutes", "8"],
    { cwd: resolve("."), stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, HOME: home, NODE_OPTIONS: `--import=${PRELOAD}`, ZEROS_JOURNEY_PRELOAD: PRELOAD,
      ZEROS_JOURNEY_PREVIEW: `http://127.0.0.1:${(preview.address() as AddressInfo).port}` } });
  onTestFinished(() => { child.kill("SIGKILL"); });
  let printed = "";
  child.stdout.on("data", (chunk: Buffer) => { printed += chunk; });
  const ended = once(child, "exit");

  const tell = (told: Told) => files.write(toComputer("linux"), told);
  const heard = async () => { const said = await files.take<Said>(toApp("linux"), signal); if (said.failed) throw new Error(said.failed); return said; };
  const { code: entered } = await files.take<{ code: string }>(signIn("linux"), signal);
  signIns.approve(entered, "owner");
  const machine = (await heard()).ready!;
  expect(machine).toBe(hostname());

  const mac = await f.register();
  await f.submit(f.prompt(), { ...mac.headers, ...as });
  const token = await f.store.rotateWorkerToken(f.workspaceId), boot = randomUUID();
  await f.store.acceptWorkerHello(token, boot);
  await pool.query("UPDATE cloud_v2_workspaces SET local_command_boot_ids=ARRAY[$2::uuid] WHERE id=$1", [f.workspaceId, boot]);
  const worker = async (suffix: string, method = "GET", body?: unknown) => (await f.call(`/v2/cloud/worker/local-commands${suffix}`, method, body,
    { authorization: `Bearer ${token}`, "x-zeros-worker-boot": boot, "x-zeros-worker-features": "local-commands-v1,device-commands-v1" })).json() as Promise<{ state: string; result?: { outcome: string } }>;
  const run = async (command: string) => {
    const requestId = randomUUID();
    expect(await worker("", "POST", { requestId, chatId: "chat", executionId: "native-execution", input: { command, device: machine } })).toMatchObject({ state: "pending" });
    return { requestId, async outcome() {
      for (;;) { const read = await worker(`/${requestId}?waitMs=5000`); if (read.state === "terminal") return read.result!.outcome; signal.throwIfAborted(); }
    } };
  };
  const ask = async () => {
    const text = randomUUID().replaceAll("-", ""), file = `zeros-live-${text}.txt`, command = `echo ${text} > ${file}`;
    return { ...await run(command), one: { command, file, text } };
  };

  const inWindow = async () => {
    const pictures = process.env.ZEROS_TEST_CONNECT_PICTURES;
    const page = await rehearsalWindow({ person: { user: owner.id, session, organization: f.organizationId, workspace: f.workspaceId, title: "Fix login" }, device: mac.device, folder: appHome,
      zeros: async (path, init) => f.app.request(path, { ...init, headers: { ...init.headers, ...as } }),
      agent: async prompt => {
        const asked = /^Call RunLocalCommand exactly once, with device "(.+?)" and this exact command, unchanged: (echo \S+ > \S+) .* one word only: (\S+)$/.exec(prompt)!;
        expect(asked[1]).toBe(machine);
        // A real agent answers a refusal in its own words.
        return await (await run(asked[2]!)).outcome() === "denied" ? { row: "Denied", said: "It was declined." } : { said: asked[3]! };
      } });
    files.write(toApp("linux"), { ready: machine } satisfies Said);
    const outcomes = await connectFromCloudChat({ page, files, computers: ["linux"], workspace: "Fix login", stage: step => console.error(`[connect-live app] ${step}`),
      picture: async name => { if (pictures) await page.screenshot({ path: join(pictures, `${name}.png`) }); } });
    expect(outcomes).toEqual([{ name: "linux", ok: true, step: "done" }]);
  };
  const inCode = async () => {
    const login: ApproverAccount = { accountId: owner.id, sessionId: session, base: `https://dev-api.zeros.build/p/${LEASE}`, async approverRequest(method, path, body, device) {
      const reply = await f.call(path, method, body, { ...as, ...(device && { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId }) });
      const data = reply.status === 204 ? undefined : await reply.json() as { error?: { code: string } };
      return { status: reply.status, data, ...(data?.error && { code: data.error.code }) } as never;
    } };
    const app = async (args: string[], out: (line: string) => void, prompt?: () => Promise<string>) =>
      expect(await runDevApprover(args, LEASE, LEASE.replace("/", "-"), login, { out, home: appHome, pollMs: 200, approverStore: { platform: "linux", systemdCreds: () => null } as never, ...(prompt && { prompt }) })).toBe(0);
    let compared = "";
    await app(["pair", "--workspace", f.workspaceId, "--chat", "chat"], line => {
      const code = /zeros connect (zc-\S+)/.exec(line)?.[1];
      if (code) tell({ do: "connect", line: `zeros connect ${code}` });
      compared = /^Comparison code: (.+)$/.exec(line)?.[1] ?? compared;
    }, async () => {
      const same = (await heard()).code === compared;
      tell({ do: "compared", same });
      return same ? "yes" : "no";
    });
    expect((await heard()).serving).toBe(machine);
    const [{ id: machineId }] = (await pool.query("SELECT machine_id AS id FROM cloud_v2_machine_links WHERE workspace_id=$1", [f.workspaceId])).rows as [{ id: string }];

    const inTerminal = async (answer: "yes" | "no") => {
      const asked = await ask();
      tell({ do: "answer", with: answer, ...asked.one });
      await heard();
      expect(await asked.outcome()).toBe(answer === "yes" ? "completed" : "denied");
    };
    const inApp = async (verb: "approve" | "always") => {
      const asked = await ask();
      tell({ do: "watch", for: verb === "always" ? "always" : "yes", ...asked.one });
      expect(await heard()).toEqual({ asked: true });
      await app([verb, asked.requestId], () => {}, async () => verb === "always" ? "always" : "yes");
      expect(await heard()).toEqual({ done: true });
      expect(await asked.outcome()).toBe("completed");
    };
    await inTerminal("yes");
    await inApp("approve");
    await inApp("always");
    const alone = await ask();
    tell({ do: "watch", for: "always", ...alone.one });
    expect(await heard()).toEqual({ done: true });
    expect(await alone.outcome()).toBe("completed");
    const listed = async () => (await (await f.call("/v1/cloud-v2/machines", "GET", undefined, { ...as, "x-zeros-client-features": "machine-presence-v1,machine-always-allow-v1" })).json() as { machines: { alwaysAllowed?: boolean }[] }).machines[0];
    await expect.poll(async () => (await listed())?.alwaysAllowed, { timeout: 20_000 }).toBe(true);
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}/ask-each-time`, "POST", {}, as)).status).toBeLessThan(300);
    await expect.poll(async () => (await listed())?.alwaysAllowed ?? false, { timeout: 20_000 }).toBe(false);
    const linked = `/v1/cloud-v2/workspaces/${f.workspaceId}/machines/${machineId}`;
    expect((await f.call(linked, "DELETE", undefined, as)).status).toBe(204);
    expect((await f.call(`${linked}/connect`, "POST", {}, as)).status).toBe(200);
    await inTerminal("no");
    tell({ do: "restart" });
    await heard();
    await inTerminal("yes");
    expect((await f.call(`/v1/cloud-v2/machines/${machineId}`, "DELETE", undefined, as)).status).toBe(204);
    tell({ do: "removed" });
    await heard();
  };
  await (by === "clicks in its window" ? inWindow : inCode)();
  await ended;
  expect(JSON.parse(printed)).toMatchObject({ ok: true, step: "done", ran: 5, declined: 1, unasked: 1, forgotten: true, signedOut: true, cleaned: true });
  expect(readdirSync(shared)).toEqual([]);
}, 10 * 60_000);
