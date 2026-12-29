// One real host process and one desktop controller, over a direct attachment
// or a local Relay, for tests of what is left when something fails partway
// through a write. The controller is the app's own service over its own files.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect as tcp, createServer, type AddressInfo, type Socket } from "node:net";
import { join, relative } from "node:path";
import Database from "better-sqlite3";
import { createServer as http } from "node:http";
import { createInterface } from "node:readline";
import { expect, onTestFinished } from "vitest";
import type { RemoteCapability, RemoteDestination } from "@zeros/protocol/remote-host";
import { mf, start as startRelay } from "../../../../../apps/relay/test/harness";
import { relayIssuer } from "../../../../control-plane/src/remote-hosts/relay-issuer";
import { accountVault } from "../../../src/cli-vault";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import { manageBubblewrap } from "../../../src/engine/host/bubblewrap-setting";
import { HostControllers } from "../../../src/engine/host/controllers";
import { runInternalHost } from "../../../src/engine/host/internal-launch";
import { hostProfileLayout, hostStateDbFile } from "../../../src/engine/host/profile";
import { runRelayHost } from "../../../src/engine/host/relay-host";
import { RemoteHostController, type AdmittedChannel } from "../controller";
import { controllerResources } from "../direct-controller";
import { DevControllerRelay } from "../controller-relay";
import { openHostAt } from "../local-carrier";
import { RemoteHostsService } from "../service";
import { fixtureSealing } from "./controller-fixtures";

export type Route = "direct" | "relay";
export const KINDS = ["create", "edit", "commit", "terminal", "prompt"] as const;
export type Kind = (typeof KINDS)[number];

const LEASE = "zd-1/0123456789ab";
const PHRASE = "host phrase for tests";
const CLI_PHRASE = "cli phrase for tests";
const CHILD = join(__dirname, "fixtures/recovery-host-child.ts");
const bun = process.env.ZEROS_TEST_RECOVERY_BUN;
const binary = process.env.ZEROS_TEST_RECOVERY_BINARY;
const program = binary || bun || process.execPath;
const args = binary ? [] : bun ? [CHILD] : ["--import", "tsx", CHILD];

const CAPABILITIES: RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "run-agent", "terminal"];
export const bubblewrap = process.env.ZEROS_TEST_BWRAP;
/** Terminals need the host's Linux sandbox. */
export const kinds = KINDS.filter(kind => kind !== "terminal" || !!bubblewrap);
const caller = { contents: 1, document: 1, appWindow: true };

// The window's own reading of an uncertain send. Named at run time: the renderer's types don't belong in Electron's type check.
const window: string = "../../../src/renderer/features/remote-hosts/remote-uncertain-sends";
type Card = { state: string; actions: string[]; duplicateWarning: boolean };
const { remoteUncertainCard } = await import(window) as { remoteUncertainCard(send: { operationId: string }, hasOriginal: boolean): Card };

type Prompt = { requestId: string; resolverEpoch: number; turnId: string; kind: string; workspaceId: string; chatId: string };
type Reply = { ok: boolean; reason?: string; operationId?: string; result?: unknown };

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync("/tmp"), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seeded(at: string) {
  mkdirSync(at);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: at, encoding: "utf8", env: { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  // Git tidies up in the background after a commit, and what it leaves would look like a change.
  git("config", "maintenance.auto", "false");
  writeFileSync(join(at, "README.md"), "x\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "seed");
  return git;
}

/** Every file below a folder with its content's digest: what "nothing was written here" is checked against. */
function contents(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else out[relative(root, at)] = createHash("sha256").update(entry.isFile() ? readFileSync(at) : String(lstatSync(at).ino)).digest("hex");
    }
  };
  walk(root);
  return out;
}

/** The staging Relay behind a port that stays the same, so it can go away and come back as one address. */
export async function localRelay({ minutes = 10, answering = true } = {}) {
  const issuer = relayIssuer(randomBytes(32), "staging");
  const boot = async () => {
    await mf.dispose();
    await startRelay("1", "staging", {
      ...(process.env.ZEROS_TEST_PACE_PAIRING && { MANY_DEVICES: "1", MANY_PASSES: "1" }),
      ISSUER_KEY: issuer.publicKeys.request, TICKET_PUBLIC_KEY: issuer.publicKeys.ticket, RUN_UNTIL: String(Date.now() + minutes * 60_000),
    });
    return Number((await mf.ready).port);
  };
  let port: number | null = answering ? await boot() : null;
  const open = new Set<Socket>();
  let patchyUntil = 0, turn = 0;
  const front = createServer(client => {
    if (port === null || (Date.now() < patchyUntil && turn++ % 2)) return client.destroy();
    const upstream = tcp(port, "127.0.0.1");
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      open.add(from);
      from.on("error", () => to.destroy()).on("close", () => { open.delete(from); to.destroy(); }).pipe(to);
    }
  });
  await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>(resolve => { for (const socket of open) socket.destroy(); front.close(() => resolve()); }));
  return {
    issuer, origin: `http://127.0.0.1:${(front.address() as AddressInfo).port}`,
    /** Every connection ends and the Relay's process state goes; its rooms stay on disk, as on a deployment. */
    async stop() {
      port = null;
      for (const socket of open) socket.destroy();
      // On a busy machine its own server is already closed by then. It is stopped all the same.
      await mf.dispose().catch(error => { if ((error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") throw error; });
    },
    /** `patchyMs`: at first only every other connection is answered, as while a deployment spreads. */
    async start(patchyMs = 0) { port = await boot(); patchyUntil = Date.now() + patchyMs; },
  };
}

/** The signed-in control plane's part in reserving a room, over the real issuer. */
function account(home: string, issuer: ReturnType<typeof relayIssuer>) {
  const id = randomUUID();
  mkdirSync(home, { mode: 0o700 });
  const vault = accountVault(home, LEASE.replace("/", "-"));
  vault.save(CLI_PHRASE, { account: id, session: { accessToken: "access", refreshToken: "refresh", providerSubject: "subject", sessionId: "session", expiresAt: Date.now() + 3_600_000 } });
  vault.release();
  const owner = issuer.owner(id);
  return {
    home, secret: async () => CLI_PHRASE,
    send: async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace(/^\/p\/zd-1\/0123456789ab/, "");
      if (path === "/v1/me") return Response.json({ user: { id } });
      const body = JSON.parse(String(init.body));
      if (path.endsWith("/reserve")) return Response.json({ request: issuer.request("reserve", owner, body.roomId, body.roomKey) });
      if (path.endsWith("/ticket")) return Response.json({ ticket: issuer.ticket(owner, body), expiresAt: body.issuedAt + 600_000 });
      return new Response(null, { status: 404 });
    },
  };
}

// The Bun connector has its own process. Only the test account and ticket
// issuer remain here. No account header crosses this loopback connection.
async function accountOrigin(login: ReturnType<typeof account>) {
  const server = http(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const answer = await login.send("http://localhost" + req.url, { body });
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(await answer.text());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function recoveryWorld(route: Route, shared?: { controllerDir: string; sealing: ReturnType<typeof fixtureSealing> }) {
  // Short: the host's sockets sit below its profile.
  const dir = tempDir("zrec-"), root = join(dir, "p"), repo = join(dir, "repo"), control = join(dir, "control");
  mkdirSync(control);
  const plan = join(control, "hold");
  const git = seeded(repo);
  const quiet = { out: () => {}, err: () => {} };
  const phrases = [PHRASE, PHRASE];
  expect(await runInternalHost(["init", "--profile", root], { secret: async () => phrases.shift()!, io: quiet })).toBe(0);
  let sandbox: string | undefined;
  if (bubblewrap) {
    sandbox = join(dir, "bwrap");
    writeFileSync(sandbox, readFileSync(bubblewrap), { mode: 0o755 });
    const sha256 = createHash("sha256").update(readFileSync(sandbox)).digest("hex");
    expect(await manageBubblewrap(["set", "--profile", root, "--executable", sandbox, "--sha256", sha256], { io: quiet })).toBe(0);
  }
  const relay = route === "relay" ? await localRelay() : null;
  const login = relay && account(join(dir, "home"), relay.issuer);
  const plane = bun && login ? await accountOrigin(login) : null;
  const relayArgs = relay ? ["--relay", relay.origin, "--profile", root, "--preview", LEASE, ...(sandbox ? ["--terminal"] : [])] : [];
  const env = { ZEROS_TEST_RECOVERY_DIR: control, ZEROS_TEST_RECOVERY_PHRASE: PHRASE };
  const log: string[] = [];

  let ended: Promise<unknown> = Promise.resolve();
  let stop: () => Promise<unknown> = async () => undefined;
  /** Starts the host as its owner would and waits until it can be reached. */
  async function startHost() {
    if (relay && login && plane) {
      const from = log.length;
      const child = spawn(program, [...args, "connector", plane, login.home, ...relayArgs], {
        env: { ...process.env, ...env, ZEROS_TEST_CLI_PHRASE: CLI_PHRASE }, stdio: ["ignore", "pipe", "inherit"],
      });
      createInterface({ input: child.stdout }).on("line", line => log.push(line));
      const done = ended = new Promise(resolve => child.once("exit", resolve));
      stop = () => { child.kill("SIGTERM"); return done; };
      await expect.poll(() => log.slice(from).some(line => line.startsWith("Host ") && line.includes("online")), { timeout: 30_000 }).toBe(true);
    } else if (relay && login) {
      const from = log.length, abort = new AbortController();
      const saved = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
      // The Relay host forks its own child, which reads where to look for a pause from this environment.
      Object.assign(process.env, env);
      const done = runRelayHost(relayArgs, {
        secret: async () => PHRASE, out: line => log.push(line), err: line => log.push(line), signal: abort.signal,
        // Nobody types at this terminal: its owner answers through the admin channel.
        lines: { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(() => {}) }) },
        unlockStore: { platform: "linux", exists: () => false }, account: login, launch: { file: CHILD, execArgv: ["--import", "tsx"] },
      });
      ended = done;
      stop = () => { abort.abort(); return done; };
      await expect.poll(() => log.slice(from).some(line => line.startsWith("Host ") && line.includes("online")), { timeout: 30_000 }).toBe(true);
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    } else {
      const child: ChildProcess = spawn(program, [...args, "direct", root, ...(sandbox ? [sandbox] : [])], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
      child.stderr!.on("data", chunk => log.push(String(chunk)));
      const done = ended = new Promise(resolve => child.once("exit", resolve));
      stop = () => { child.kill("SIGTERM"); return done; };
      await expect.poll(() => callHostAdmin(root, { op: "status" }).then(reply => reply.ok, () => { if (child.exitCode !== null) throw new Error(log.join("")); return false; }), { timeout: 30_000 }).toBe(true);
    }
  }
  onTestFinished(async () => { lift(); await stop(); });
  await startHost();
  expect(await callHostAdmin(root, { op: "repositories.approve", repositoryId: "web", root: repo })).toMatchObject({ ok: true });
  const status = await callHostAdmin(root, { op: "status" }) as { status: { hostId: string; profileId: string } };
  const { hostId, profileId } = status.status;

  // ── The controller's own machine ──
  const desktop = shared?.controllerDir ?? tempDir("zapp-");
  const lookalike = join(desktop, "repo");
  if (!shared) seeded(lookalike);
  const untouched = contents(lookalike);
  const sealing = shared?.sealing ?? fixtureSealing();
  const userData = join(desktop, "userData");
  const resources = controllerResources(userData, "account", sealing);
  let channel: AdmittedChannel | null = null;
  let dropOperate = false;
  const controller = new RemoteHostController({
    ...resources, localOwner: undefined, timeoutMs: 30_000,
    openLocal: () => {
      const opened = openHostAt(root);
      return channel = {
        ...opened,
        send(bytes) {
          if (dropOperate && Buffer.from(bytes).includes('"type":"operate"')) return;
          opened.send(bytes);
        },
      };
    },
    ...(relay ? { relay: new DevControllerRelay({ account: { origin: relay.origin }, enabled: true, keys: resources.keys, store: resources.store, sealing }) } : {}),
  });
  onTestFinished(() => controller.shutdown());
  const service = new RemoteHostsService({
    controller: () => controller, identity: () => ({ account: "account", session: "session" }), authorizer: { entitled: () => true }, emit: () => {},
  });
  expect(service.setEnabled(caller, true)).toEqual({ enabled: true });

  /** Pairs this controller, with the owner approving at the host. A revoked pairing is forgotten first. */
  async function pair() {
    controller.forget(hostId);
    let code = "";
    const confirmCode = async (view: { code: string }) => { code = view.code; return true; };
    let paired: ReturnType<typeof controller.pair>;
    const grant = { repositories: { web: CAPABILITIES } };
    if (relay) {
      const invited = await callHostAdmin(root, { op: "relay.invite" }) as unknown as { invitation: never };
      paired = controller.pairRelay({ invitation: invited.invitation, label: "Host", source: "copied-text", controllerName: "Desktop", confirmCode });
      const offered = async () => (await callHostAdmin(root, { op: "relay.review" }) as { offer: { confirmed?: boolean; pairingId?: string } | null }).offer;
      await expect.poll(async () => (await offered())?.confirmed, { timeout: 15_000 }).toBe(true);
      expect(await callHostAdmin(root, { op: "relay.approve", pairingId: (await offered())!.pairingId!, code, ...grant })).toMatchObject({ ok: true });
    } else {
      paired = controller.pair({ carrier: "local", profileId, controllerName: "Desktop", confirmCode });
      const waiting = async () => (await callHostAdmin(root, { op: "pairing.pending" }) as { pairings: Array<{ pairingId: string; state: string; comparisonCode: string }> }).pairings[0];
      await expect.poll(async () => (await waiting())?.state, { timeout: 15_000 }).toBe("confirmed");
      const { pairingId, comparisonCode } = (await waiting())!;
      expect(comparisonCode).toBe(code);
      expect(await callHostAdmin(root, { op: "pairing.approve", pairingId, ...grant })).toMatchObject({ ok: true });
    }
    const outcome = await paired;
    if (!outcome.ok) throw new Error(outcome.reason);
    return outcome.host.controllerId;
  }
  /** Connects as the app does, no faster than a person would press Connect: Relay limits how often a pass may dial. */
  async function connect() {
    const from = Date.now();
    for (;;) {
      const reply = await service.connect(caller, hostId) as Reply;
      if (reply.ok) return;
      if (Date.now() - from > 60_000) throw new Error(`${JSON.stringify(reply)}\n${log.join("\n")}`);
      await new Promise(resolve => setTimeout(resolve, 3_000));
    }
  }

  // ── Pausing the host partway through a write ──
  const hold = (point: "claimed" | "ran") => writeFileSync(plan, point);
  function lift() { rmSync(plan, { force: true }); }
  const heldAt = (point: "claimed" | "ran") => readdirSync(control).filter(name => name.startsWith(`${point}-`));

  const worktrees = () => git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice(9)).filter(at => at !== repo);
  const recorded = <T>(sql: string, ...params: unknown[]): T[] => {
    const db = new Database(hostStateDbFile(hostProfileLayout(root)), { readonly: true });
    try { return db.prepare(sql).all(...params) as T[]; } finally { db.close(); }
  };
  const operate = (operation: string, destination: RemoteDestination, params: Record<string, unknown>) => service.operate(caller, hostId, operation, destination, params) as Promise<Reply>;
  const done = async <T>(reply: Promise<Reply>): Promise<T> => {
    const answer = await reply;
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    return answer.result as T;
  };

  /** A workspace ready for one write of each kind, and what each leaves on the host's disk: 0 before, 1 once it ran, 2 if it ever ran twice. */
  async function prepared() {
    const before = worktrees();
    const { workspaceId } = await done<{ workspaceId: string }>(operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {}));
    const dest: RemoteDestination = { kind: "workspace", hostId, workspaceId };
    const tree = worktrees().find(at => !before.includes(at))!;
    await done(operate("checkout.create", dest, { path: "edit.txt", text: "before\n" }));
    await done(operate("checkout.create", dest, { path: "commit.txt", text: "commit me\n" }));
    await done(operate("git.stage", dest, { paths: ["commit.txt"] }));
    const { indexFingerprint } = (await service.read(caller, hostId, "git.status", dest, {}) as Reply).result as { indexFingerprint: string };
    const { digest } = (await service.read(caller, hostId, "checkout.read", dest, { path: "edit.txt" }) as Reply).result as { digest: string };
    const chatId = randomUUID(), text = `work ${randomUUID()}`;
    await done(operate("chats.upsert", dest, { chat: { chatId, agentId: "fixture" } }));
    const terminalId = bubblewrap ? (await done<{ terminalId: string }>(operate("PTY_CREATE", dest, { cols: 80, rows: 24 }))).terminalId : "";
    const existing = worktrees().length, commits = Number(git("-C", tree, "rev-list", "--count", "HEAD"));
    const edited = join(tree, "edit.txt"), first = statSync(edited, { bigint: true });
    let written: bigint | undefined;
    const writes: Record<Kind, [string, RemoteDestination, Record<string, unknown>]> = {
      create: ["workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {}],
      edit: ["checkout.write", dest, { path: "edit.txt", text: "after\n", expectedDigest: digest }],
      commit: ["git.commit", dest, { message: "from the desktop", expectedIndexFingerprint: indexFingerprint }],
      terminal: ["PTY_WRITE", dest, { terminalId, data: "echo hit >> hits\r" }],
      prompt: ["AGENT_PROMPT", dest, { chatId, prompt: text }],
    };
    const effect: Record<Kind, () => number> = {
      create: () => worktrees().length - existing,
      edit: () => {
        const file = openSync(edited, "r");
        try {
          const now = fstatSync(file, { bigint: true });
          if (now.mtimeNs === first.mtimeNs && now.ino === first.ino) return 0;
          written ??= now.mtimeNs;
          return readFileSync(file, "utf8") === "after\n" && now.mtimeNs === written ? 1 : 2;
        } finally { closeSync(file); }
      },
      commit: () => Number(git("-C", tree, "rev-list", "--count", "HEAD")) - commits,
      terminal: () => existsSync(join(tree, "hits")) ? readFileSync(join(tree, "hits"), "utf8").split("\n").filter(Boolean).length : 0,
      prompt: () => recorded("SELECT 1 FROM host_transcript WHERE chat_id = ? AND kind = 'user' AND body = ?", chatId, text).length,
    };
    const effects = () => Object.fromEntries(kinds.map(kind => [kind, effect[kind]()]));
    return { dest, tree, chatId, text, writes, effects };
  }
  type Work = Awaited<ReturnType<typeof prepared>>;

  /** Sends one write of each kind and waits until the host holds every one of them at that point. */
  async function inFlight(work: Work, point: "claimed" | "ran") {
    for (const name of readdirSync(control)) rmSync(join(control, name));
    hold(point);
    const replies = kinds.map(kind => operate(...work.writes[kind]));
    await expect.poll(() => heldAt(point).length, { timeout: 15_000, interval: 20 }).toBe(kinds.length);
    await expect.poll(work.effects, { timeout: 10_000 }).toEqual(each(point === "ran" ? 1 : 0));
    const pid = Number(readFileSync(join(control, heldAt(point)[0]!), "utf8"));
    return { replies: () => Promise.all(replies), pid };
  }

  /** What the window lists, by operation: the state it shows and what it lets its owner do. */
  const known = (controller as unknown as { uncertain: Map<string, { status: string }> }).uncertain;
  const seen = new Map<string, { status: string }>();
  const cards = () => {
    for (const [id, send] of known) seen.set(id, send);
    const answer = service.uncertain(caller, hostId) as { ok: true; result: { sends: Array<{ operationId: string }> } };
    return Object.fromEntries(answer.result.sends.map(send => [send.operationId, remoteUncertainCard(send, true)]));
  };
  const receipts = (ids: string[]) => ids.map(id => recorded<{ state: string }>("SELECT state FROM remote_receipts WHERE operation_id = ?", id)[0]?.state ?? "none");

  return {
    async restartRelay() {
      const from = log.length;
      await relay!.start();
      await expect.poll(() => log.slice(from).includes("Reconnected to Relay."), { timeout: 30_000 }).toBe(true);
    },
    route, hostId, profileId, root, repo, log, controller, service, relay, desktop, sealing, startHost, pair, connect, prepared, inFlight, operate, cards, receipts, lift, worktrees,
    /** Replaces the device's grant under a new epoch, as the host's administration would. No command does it to a running host. */
    replaceGrant() {
      const db = new Database(hostStateDbFile(hostProfileLayout(root)));
      try {
        const controllers = new HostControllers(db, { hostId, profileId });
        return controllers.regrant(controllers.activeControllerIds()[0]!, { repositories: { web: CAPABILITIES } });
      } finally { db.close(); }
    },
    admin: (op: Parameters<typeof callHostAdmin>[1]) => callHostAdmin(root, op),
    checkStatus: (id: string) => service.checkStatus(caller, hostId, id) as Promise<Reply & { result?: { state: string; turnId?: string } }>,
    retry: (id: string) => service.retry(caller, hostId, id) as Promise<Reply>,
    /** As if the app had wrongly taken it for a send that never arrived: the same request goes out again, whole. */
    resend: (id: string) => {
      known.set(id, { ...seen.get(id)!, status: "unconfirmed" });
      return service.retry(caller, hostId, id) as Promise<Reply & { replayed?: true }>;
    },
    dismiss: (id: string) => service.dismiss(caller, hostId, id),
    read: (operation: string, destination: RemoteDestination | undefined, params: Record<string, unknown> = {}) => service.read(caller, hostId, operation, destination, params) as Promise<Reply>,
    pending: async () => ((await service.pending(caller, hostId) as Reply).result as { requests: Prompt[] }).requests,
    answer: ({ requestId, resolverEpoch, turnId, kind, workspaceId }: Prompt) =>
      service.answer(caller, hostId, { destination: { hostId, workspaceId }, requestId, resolverEpoch, turnId, kind } as never, { decision: "allow" }) as Promise<Reply>,
    hostState: () => service.hosts(caller).hosts.find(host => host.hostId === hostId)?.state,
    /** The controller's connection ends, with whatever was on its way to it. */
    cut: () => { channel?.close(); (controller as unknown as { sessions: Map<string, { close(): void }> }).sessions.get(hostId)?.close(); },
    /** The next writes leave the app and never arrive. */
    losing: async <T>(work: () => Promise<T>): Promise<T> => { dropOperate = true; try { return await work(); } finally { dropOperate = false; } },
    async kill(pid: number) { process.kill(pid, "SIGKILL"); await ended; lift(); },
    stopHost: () => stop(),
    /** Nothing of a host's work is on the controller's machine: its own copy of the repository is as it was, and the app's files hold no host content. */
    expectControllerUntouched(...secrets: string[]) {
      expect(contents(lookalike)).toEqual(untouched);
      const kept = Object.keys(contents(desktop)).filter(name => !name.startsWith("repo/"));
      expect(kept.filter(name => !/^userData\/remote-hosts\//.test(name) && !name.startsWith("userData/"))).toEqual([]);
      const text = kept.map(name => readFileSync(join(desktop, name), "latin1")).join("\n");
      for (const secret of ["after\n", "echo hit", "from the desktop", repo, root, ...secrets]) expect(text).not.toContain(secret);
    },
  };
}
export const each = <T>(value: T) => Object.fromEntries(kinds.map(kind => [kind, value]));
