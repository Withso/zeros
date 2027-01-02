import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { expect, it, onTestFinished, vi } from "vitest";
import { relayIssuer, type RelayIssuer } from "../../../../control-plane/src/remote-hosts/relay-issuer";
import { mf, start } from "../../../../../apps/relay/test/harness";
import * as relayVersions from "@zeros/protocol/relay/credentials";
import { runHostCli } from "../../../src/engine/host/cli";
import { accountVault } from "../../../src/cli-vault";
import { hostSigned } from "../../../src/engine/host/named-room";
import { inviteMachine } from "../../../src/engine/host/machine-invite";
import { newSealKey, openForWish, REMOTE_ADDING_CONTEXTS } from "@zeros/protocol/remote-adding";
import * as services from "../../../src/engine/host/service-inventory";
import * as running from "../../../src/engine/host/direct-registration";
import { hostServiceLabel } from "../../../src/engine/host/service-definition";
import { callHostAdmin, HostNotRunningError } from "../../../src/engine/host/admin-channel";
import { readHostIdentity } from "../../../src/engine/host/host-db";
import { readHostDeviceKey } from "../../../src/engine/host/device-key-store";
import { loopbackDirectory } from "../../../src/engine/host/__tests__/directory-fixtures";
import { loopbackHandovers } from "../../../src/engine/host/__tests__/handover-fixtures";
import { madeProfileRoot, onWindows } from "../../../src/engine/host/__tests__/profile-fixtures";
import { HANDOVER_PROBLEM_TEXT } from "../../../src/engine/host/handover-requests";
import { HostDirectoryStore } from "../../../src/engine/host/directory-store";
import { runInternalHost } from "../../../src/engine/host/internal-launch";
import {
  inviteRelayDevice, RELAY_HOST_USAGE, RELAY_INVITE_USAGE, RELAY_REMOVE_USAGE, RELAY_ROOM_GONE_EXIT, removeRelayRoom, runRelayHost,
} from "../../../src/engine/host/relay-host";
import { openHostProfile } from "../../../src/engine/host/start";
import { SERVICE_EXIT } from "../../../src/engine/host/service-exit";
import { manageUnlockKey } from "../../../src/engine/host/unlock-cli";
import { HOST_UNLOCK_FILE, type HostUnlockStoreDeps } from "../../../src/engine/host/unlock-store";
import type { CliAccountDependencies } from "../../../src/cli-account";
import { accountControllerProfile, sealedPairingKeys } from "../controller-identity";
import { DevControllerRelay } from "../controller-relay";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { RemoteHostController } from "../controller";
import { controllerResources, directController } from "../direct-controller";
import { localHostOwner } from "../local-attachment";
import { openHostAt } from "../local-carrier";
import { internalController } from "../internal-controller";
import { PairedHostStore } from "../paired-hosts";
import { RemoteHostsService } from "../service";
import type { TestRelayTarget } from "../relay-target";
import { fixtureSealing } from "./controller-fixtures";
import { olderRelease } from "./older-release";

const LEASE = "zd-1/0123456789ab";
const HOST_PHRASE = "host phrase for tests";
const CLI_PHRASE = "cli phrase for tests";
const source = join(__dirname, "../../../src/internal-host-entry.ts");
// A Linux machine without systemd-creds: a stored unlock key goes to the user-only file. Windows keeps it its own way.
const STORE: HostUnlockStoreDeps = onWindows ? {} : { platform: "linux", exists: () => false };
/** With the app's own half, which keeps its keys in a folder only a Mac or Linux can check. */
const withApp = it.skipIf(onWindows);
const never = async (): Promise<string> => { throw new Error("asked for a phrase"); };

/** The typed lines a person enters at the host terminal. */
function terminal() {
  const queued: string[] = [];
  let wake: (() => void) | undefined;
  return {
    type(line: string) { queued.push(line); wake?.(); },
    lines: { async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queued.length) yield queued.shift()!;
        await new Promise<void>(resolve => { wake = resolve; });
      }
    } },
  };
}

// A Dev preview issues staging tickets, so the local Relay runs the staging
// environment with that issuer's keys and a run window. `live` is a staging
// Worker already serving this issuer's keys.
async function setup(live?: { issuer: RelayIssuer; origin: string }, of: Pick<Awaited<ReturnType<typeof olderRelease>>, "runInternalHost" | "runRelayHost"> = { runInternalHost, runRelayHost }) {
  const issuer = live?.issuer ?? relayIssuer(randomBytes(32), "staging");
  let origin = live?.origin;
  if (!live) {
    await mf.dispose();
    await start("1", "staging", { ISSUER_KEY: issuer.publicKeys.request, TICKET_PUBLIC_KEY: issuer.publicKeys.ticket,
      RUN_UNTIL: String(Date.now() + 10 * 60_000) });
    origin = "http://127.0.0.1:" + Number((await mf.ready).port);
  }
  const target: TestRelayTarget = { account: { origin: origin! } };
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "relay-host-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, ...(onWindows && { maxRetries: 40, retryDelay: 100 }) }));
  const root = join(dir, "profile"), repo = join(dir, "repo"), home = join(dir, "home");
  mkdirSync(home, { mode: 0o700 });
  const init = async (folder: string) => {
    const answers = [HOST_PHRASE, HOST_PHRASE];
    expect(await of.runInternalHost(["init", "--profile", folder], { secret: async () => answers.shift()!, io: { out: () => {}, err: () => {} } })).toBe(0);
  };
  await init(root);
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "README.md"), "initial");
  git("add", "README.md");
  git("-c", "commit.gpgsign=false", "commit", "-m", "seed");

  const accountId = randomUUID();
  const vault = accountVault(home, LEASE.replace("/", "-"));
  vault.save(CLI_PHRASE, { account: accountId, session: { accessToken: "access", refreshToken: "refresh",
    providerSubject: "subject", sessionId: "session", expiresAt: Date.now() + 3_600_000 } });
  vault.release();
  const calls: string[] = [], relayed: Array<Record<string, string>> = [];
  let latest: { roomId: string; slot: string } | undefined;
  /** As the person's other computer does after a removal. */
  const free = async () => {
    const { body, proof } = issuer.request("remove", issuer.owner(accountId), latest!.roomId, latest!.slot);
    expect((await fetch(origin + "/issuer/remove", { method: "POST", body, headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": proof } })).status).toBe(204);
  };
  let staff = true;
  // The account whose rooms the preview signs for; another login holds other rooms.
  let signer: string = accountId;
  // The preview control plane: the real issuer module behind the routes the CLI calls.
  const send = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/p\/zd-1\/0123456789ab/, "");
    calls.push(path);
    if (new Headers(init.headers).get("authorization") !== "Bearer access") return new Response(null, { status: 401 });
    if (path === "/v1/me") return Response.json({ user: { id: accountId } });
    if (!staff) return Response.json({ ok: false }, { status: 403 });
    const body = JSON.parse(String(init.body));
    const owner = issuer.owner(signer);
    if (!path.endsWith("/remove")) relayed.push({ ...body });
    if (body.slot) latest = body;
    delete body.machine;
    if (path === "/v1/remote-hosts/relay/reserve") return Response.json({ request: issuer.request("reserve", owner, body.roomId, body.roomKey) });
    if (path === "/v1/remote-hosts/relay/ticket") return Response.json({ ticket: issuer.ticket(owner, body), expiresAt: body.issuedAt + 600_000 });
    if (path === "/v1/remote-hosts/relay/remove") return Response.json({ request: issuer.request("remove", owner, body.roomId, body.slot) });
    return new Response(null, { status: 404 });
  };
  const errors: string[] = [], output: string[] = [];
  // With --stored-unlock nothing may ask for a phrase.
  const phrases = (args: string[], phrase: string) => args.includes("--stored-unlock") ? never : async () => phrase;
  function run(args: string[], options: { phrase?: string; lines?: AsyncIterable<string>; file?: string; sleeps?: (line: string) => void;
    client?: CliAccountDependencies["client"] } = {}) {
    const stop = new AbortController();
    const done = of.runRelayHost(args, {
      secret: phrases(args, options.phrase ?? HOST_PHRASE), out: line => output.push(line), err: line => errors.push(line),
      lines: options.lines ?? terminal().lines, signal: stop.signal, unlockStore: STORE,
      account: { home, secret: async () => CLI_PHRASE, send, ...(options.client && { client: options.client }) },
      launch: { file: options.file ?? source, execArgv: ["--import", "tsx"] }, sleeps: options.sleeps,
    });
    return { done, stop: () => { stop.abort(); return done; } };
  }
  const base = ["--relay", origin!, "--profile", root];
  const remove = (args: string[]) => removeRelayRoom(args, {
    secret: phrases(args, HOST_PHRASE), out: line => output.push(line), err: line => errors.push(line), unlockStore: STORE,
    account: { home, secret: async () => CLI_PHRASE, send },
  });
  const storeUnlock = async () => expect(await manageUnlockKey(["store", "--profile", root], {
    io: { out: () => {}, err: line => errors.push(line) }, secret: async () => HOST_PHRASE, store: STORE })).toBe(0);
  // A login whose access token is about to lapse, so the first Relay request renews it.
  const expiring = () => {
    const vault = accountVault(home, LEASE.replace("/", "-"));
    vault.save(CLI_PHRASE, { account: accountId, session: { accessToken: "access", refreshToken: "refresh",
      providerSubject: "subject", sessionId: "session", expiresAt: Date.now() + 30_000 } });
    vault.release();
  };
  // Fills the account's other room slots directly, as another of its hosts would.
  const reserveElsewhere = async () => {
    const request = issuer.request("reserve", issuer.owner(accountId), randomBytes(16).toString("base64url"),
      generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!);
    const reply = await fetch(origin + "/issuer/reserve", { method: "POST", body: request.body,
      headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": request.proof } });
    expect(await reply.json()).toMatchObject({ status: "issued" });
  };
  return { origin: origin!, target, dir, root, repo, base, init, run, remove, reserveElsewhere, calls, relayed, free, errors, output, storeUnlock, expiring,
    setStaff: (value: boolean) => { staff = value; }, signAs: (id: string) => { signer = id; }, accountId };
}

/** Provision, pair, edit, refuse a mismatched code, then resume without the login. */
async function pairAndResume(w: Awaited<ReturnType<typeof setup>>) {
  const owner = terminal();
  const first = w.run([...w.base, "--preview", LEASE, "--repository", "web=" + w.repo,
    "--grant", "read,edit,create-workspace"], { lines: owner.lines });
  onTestFinished(async () => { await first.stop(); });
  await expect.poll(() => w.output.find(line => line.startsWith("{")), { timeout: 30_000 }).toBeTruthy();
  expect(w.output).toContain("Reserved a Relay room for this host.");
  expect(w.calls.filter(path => path.startsWith("/v1/remote-hosts/relay/"))).toEqual(
    ["/v1/remote-hosts/relay/reserve", "/v1/remote-hosts/relay/ticket"]);
  const saved = readFileSync(join(w.root, "relay-room"));
  expect(saved.toString("latin1")).not.toContain("roomId");

  const invitation = JSON.parse(w.output.find(line => line.startsWith("{"))!);
  const sealing = fixtureSealing();
  const controller = internalController(join(w.dir, "peer"), "peer", sealing, w.target);
  onTestFinished(() => controller.shutdown());
  let code = "";
  const pairing = controller.pairRelay({ invitation, label: "Host", source: "copied-text", controllerName: "Peer",
    confirmCode: async view => { code = view.code; return true; } });
  await expect.poll(() => w.output.some(line => line.startsWith('Pairing request from "Peer"')), { timeout: 15_000 }).toBe(true);
  owner.type(code);
  const paired = await pairing;
  if (!paired.ok) throw new Error(paired.reason);
  const { hostId } = paired.host;
  const direct = directController(join(w.dir, "peer"), "peer", sealing);
  try {
    expect(direct.paired()).toMatchObject([{ hostId, carrier: "relay" }]);
    expect(await direct.connect(hostId)).toMatchObject({ ok: false, reading: { state: "unreachable", cause: "not-available" } });
  } finally {
    direct.shutdown();
  }
  const session = await controller.connect(hostId);
  if (!session.ok) throw new Error(session.reading.state);
  const created = await session.session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" });
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  const destination = { kind: "workspace" as const, hostId, workspaceId };
  expect(await session.session.operate("checkout.create", destination, { path: "sample.txt", text: "from peer" }))
    .toMatchObject({ ok: true });

  // Each outcome prints a fresh invitation. A code that does not match refuses the pairing.
  const invitations = () => w.output.filter(line => line.startsWith("{"));
  await expect.poll(() => invitations().length, { timeout: 15_000 }).toBe(2);
  const other = internalController(join(w.dir, "other"), "other", fixtureSealing(), w.target);
  onTestFinished(() => other.shutdown());
  const refused = other.pairRelay({ invitation: JSON.parse(invitations()[1]!), label: "Host", source: "copied-text",
    controllerName: "Other", confirmCode: async () => true });
  await expect.poll(() => w.output.some(line => line.startsWith('Pairing request from "Other"')), { timeout: 15_000 }).toBe(true);
  owner.type(code === "000000" ? "111111" : "000000");
  expect(await refused).toMatchObject({ ok: false });
  expect(w.errors.some(line => line.startsWith("Pairing refused: the code did not match"))).toBe(true);
  await expect.poll(() => invitations().length, { timeout: 15_000 }).toBe(3);
  expect(await first.stop()).toBe(0);

  const calls = w.calls.length, before = w.output.length;
  const second = w.run(w.base);
  onTestFinished(async () => { await second.stop(); });
  await expect.poll(async () => {
    // Each offline dial spends two requests from the same pass's ten-per-minute allowance.
    if (!session.session.closed || !w.output.slice(before).some(line => line.startsWith(`Host ${hostId} is online through Relay.`)))
      return { state: "waiting-for-restart" };
    const again = await controller.connect(hostId);
    if (!again.ok) return again.reading;
    const reply = await again.session.read("checkout.read", destination, { path: "sample.txt" });
    return { ...reply, restarted: again.session.bootId !== session.session.bootId };
  }, { timeout: 30_000, interval: 1000 }).toMatchObject({ ok: true, restarted: true, result: { text: "from peer" } });
  expect(w.calls.length).toBe(calls);
  expect(await second.stop()).toBe(0);
}

withApp("asks about a full terminal in the step that takes the typed code, on an enrolled host", async () => {
  const w = await setup(), owner = terminal();
  const opened = openHostProfile({ root: w.root });
  try {
    new HostDirectoryStore(opened.hostDb).enroll({ machineId: randomUUID(), personalOwner: randomUUID(), origin: "http://127.0.0.1:1",
      trust: { sequence: 1, key: generateDeviceKey().signer.publicKey } }, Date.now());
  } finally { opened.release(); }
  const running = w.run([...w.base, "--preview", LEASE, "--repository", "web=" + w.repo, "--grant", "read,edit,terminal"], { lines: owner.lines });
  onTestFinished(async () => { await running.stop(); });
  const pair = async (name: string, answer: string) => {
    const before = w.output.length;
    const invitation = await vi.waitFor(() => { const line = w.output.slice(before ? before - 1 : 0).find(row => row.startsWith("{")); if (!line) throw new Error("no invitation"); return JSON.parse(line); },
      { timeout: 30_000, interval: 50 });
    const controller = internalController(join(w.dir, name), name, fixtureSealing(), w.target);
    onTestFinished(() => controller.shutdown());
    let code = "";
    const pairing = controller.pairRelay({ invitation, label: "Host", source: "copied-text", controllerName: name, confirmCode: async view => { code = view.code; return true; } });
    await expect.poll(() => w.output.some(line => line.startsWith(`Pairing request from "${name}"`)), { timeout: 15_000 }).toBe(true);
    owner.type(code);
    expect((await pairing).ok).toBe(true);
    await expect.poll(() => w.output.slice(before).some(line => line.startsWith(`"${name}" could run any command as you`)), { timeout: 15_000 }).toBe(true);
    owner.type(answer);
    await expect.poll(() => w.output.slice(before).some(line => line === "Allowed a full terminal." || line === "Kept limited."), { timeout: 15_000 }).toBe(true);
  };
  await pair("first", "yes");
  await pair("second", "");
  const grants = await callHostAdmin(w.root, { op: "grants.list" });
  expect(grants.ok && "grants" in grants && grants.grants.map(grant => !!grant.fullTerminal)).toEqual([true, false]);
}, 90_000);

withApp("brings a signed-in host online through Relay, pairs a controller and resumes without the login", async () => {
  await pairAndResume(await setup());
}, 120_000);

/** A checkout of an older release with its dependencies installed, which makes and runs its own host. */
const olderCheckout = process.env.ZEROS_TEST_OLDER_CHECKOUT;
it.runIf(olderCheckout).each(["without", "with"])("works on an older release's host over Relay as before, %s asking for the pass that outlives a room", async asking => {
  const w = await setup(undefined, await olderRelease(olderCheckout!)), owner = terminal(), sealing = fixtureSealing();
  // That release's own host program, with its offline fixture as the agent.
  const olderHost = join(w.dir, "older-host.mts"), engine = pathToFileURL(join(olderCheckout!, "apps/desktop/src/engine/host")).href;
  writeFileSync(olderHost, `import { RealHostEnginePort } from "${engine}/engine-port.ts";
    import { runInstalledRelay } from "${engine}/installed-relay.ts";
    const port = RealHostEnginePort.prototype;
    for (const name of ["startTurn", "upsertChatIfOwnedOrAbsent"]) {
      const original = port[name];
      port[name] = function (...args) { Object.assign(this, { textTurns: undefined }); return original.apply(this, args); };
    }
    process.exit(await runInstalledRelay());`);
  const args = [...w.base, "--preview", LEASE, "--repository", "web=" + w.repo, "--grant", "read,edit,create-workspace,run-agent"];
  const first = w.run(args, { lines: owner.lines, file: olderHost });
  onTestFinished(async () => { await first.stop(); });
  await expect.poll(() => w.output.find(line => line.startsWith("{")), { timeout: 30_000 }).toBeTruthy();
  const controller = internalController(join(w.dir, "app"), "account", sealing, w.target), connect = controller.connect.bind(controller);
  onTestFinished(() => controller.shutdown());
  const accepted: unknown[] = [];
  vi.spyOn(controller, "connect").mockImplementation(async (id, options) => {
    const announce = options!.announce!.filter(name => asking === "with" || name !== "relay-recovery");
    expect(announce).toHaveLength(asking === "with" ? 7 : 6);
    const outcome = await connect(id, { ...options, announce });
    accepted.push(outcome.ok && outcome.session.agentSessions);
    return outcome;
  });
  let code = "";
  const pairing = controller.pairRelay({ invitation: JSON.parse(w.output.find(line => line.startsWith("{"))!), label: "Host", source: "copied-text",
    controllerName: "App", confirmCode: async view => { code = view.code; return true; } });
  await expect.poll(() => w.output.some(line => line.startsWith('Pairing request from "App"')), { timeout: 15_000 }).toBe(true);
  owner.type(code);
  const paired = await pairing;
  if (!paired.ok) throw new Error(paired.reason);
  const { hostId } = paired.host, caller = { contents: 1, document: 1, appWindow: true };
  const service = new RemoteHostsService({ controller: () => controller, identity: () => ({ account: "account", session: "session" }), authorizer: { entitled: () => true }, emit: () => {} });
  service.setEnabled(caller, true);
  const online = () => expect.poll(() => service.connect(caller, hostId), { timeout: 30_000, interval: 3_000 }).toEqual({ ok: true });
  await online();
  const created = await service.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
  expect(created).toMatchObject({ ok: true });
  const { workspaceId } = (created as { result: { workspaceId: string } }).result, at = { kind: "workspace" as const, hostId, workspaceId }, chatId = randomUUID();
  const listed = () => service.read(caller, hostId, "workspace.list", undefined, {});
  expect(await listed()).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });
  expect(await service.operate(caller, hostId, "chats.upsert", at, { chat: { chatId } })).toMatchObject({ ok: true });
  expect(await service.operate(caller, hostId, "AGENT_PROMPT", at, { chatId, prompt: "hello" })).toMatchObject({ ok: true, result: { turnId: expect.any(String) } });
  expect(await first.stop()).toBe(0);
  const second = w.run(w.base, { file: olderHost });
  onTestFinished(async () => { await second.stop(); });
  await online();
  expect(await listed()).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });
  expect(accepted).not.toContain(true);
}, 100_000);

it.each(["its list of devices", "Relay"])("ends for good when its owner removes the computer and it hears of that from %s first", async first => {
  const w = await setup(), opened = openHostProfile({ root: w.root }), device = generateDeviceKey().signer.publicKey;
  let plane!: Awaited<ReturnType<typeof loopbackDirectory>>;
  try {
    const { hostId, profileId } = readHostIdentity(opened.hostDb)!, machineId = randomUUID(), owner = randomUUID();
    plane = await loopbackDirectory({ hostId, profileId, hostKey: readHostDeviceKey(opened.hostDb)! }, {
      revision: 1, maxAgeMs: null, projects: [], machine: { machineId, kind: "personal", ownerId: owner, trustedPeople: false, offlineHistory: "prohibited" },
      members: [{ accountId: owner, name: "Owner", role: "member", trusted: false, fullTerminal: false, git: null, devices: [device], projects: [] }],
    });
    onTestFinished(() => plane.close());
    new HostDirectoryStore(opened.hostDb).enroll({ machineId, personalOwner: owner, origin: plane.origin, trust: plane.trust }, Date.now());
  } finally { opened.release(); }
  plane.rooms("kept");
  const args = [...w.base, "--preview", LEASE], running = w.run(args);
  onTestFinished(async () => { await running.stop(); });
  await expect.poll(() => w.output.some(line => line.includes("is online through Relay")), { timeout: 30_000 }).toBe(true);
  // Before it had a room, and once it serves in one.
  await expect.poll(() => plane.named, { timeout: 15_000 }).toEqual([null, { roomId: expect.any(String), slot: expect.any(String) }]);
  expect(w.relayed.map(body => "machine" in body)).toEqual([true, true]);
  plane.rooms("removed");
  const gone = "This computer was removed from your Zeros account. Run zeros host release --this-computer-only, then enroll it again.";
  if (first === "Relay") await w.free();
  else plane.publish({ members: plane.facts.members.map(member => ({ ...member, devices: [] })) });
  expect([await running.done, w.errors.at(-1)]).toEqual([SERVICE_EXIT.ended, gone]);
  expect(w.errors.join("\n")).not.toContain("Relay room expired");
  // A service started again by hand, and the owner with a login: neither brings it back.
  for (const again of [w.base, args]) expect([await w.run(again).done, w.errors.at(-1)]).toEqual([SERVICE_EXIT.ended, gone]);
}, 90_000);

it("asks the Zeros it was enrolled with for work that agents hand over right after each start, and writes nothing while Zeros has none", async () => {
  const w = await setup(), opened = openHostProfile({ root: w.root }), device = generateDeviceKey().signer.publicKey;
  let plane!: Awaited<ReturnType<typeof loopbackDirectory>>, server!: Awaited<ReturnType<typeof loopbackHandovers>>;
  try {
    const { hostId, profileId } = readHostIdentity(opened.hostDb)!, hostKey = readHostDeviceKey(opened.hostDb)!, machineId = randomUUID(), owner = randomUUID();
    plane = await loopbackDirectory({ hostId, profileId, hostKey }, {
      revision: 1, maxAgeMs: null, projects: [], machine: { machineId, kind: "personal", ownerId: owner, trustedPeople: false, offlineHistory: "prohibited" },
      members: [{ accountId: owner, name: "Owner", role: "member", trusted: false, fullTerminal: false, git: null, devices: [device], projects: [] }],
    });
    onTestFinished(() => plane.close());
    server = await loopbackHandovers(() => ({ hostId, profileId, hostKey }));
    onTestFinished(() => server.close());
    new HostDirectoryStore(opened.hostDb).enroll({ machineId, personalOwner: owner, origin: plane.origin, trust: plane.trust }, Date.now());
  } finally { opened.release(); }
  plane.rooms("kept");
  const args = [...w.base, "--preview", LEASE], lines = Object.values(HANDOVER_PROBLEM_TEXT);
  // Zeros without that switch on answers 404: asked at the start, once more for the list it hears then, and not again for an hour.
  const off = w.run(args);
  onTestFinished(async () => { await off.stop(); });
  await expect.poll(() => w.output.some(line => line.includes("is online through Relay")) && plane.handoversAsked.length > 0, { timeout: 30_000 }).toBe(true);
  expect(await off.stop()).toBe(0);
  expect([plane.handoversAsked.length <= 2, w.errors.filter(line => lines.includes(line))]).toEqual([true, []]);
  // Its switch goes on: a restart is enough.
  plane.handovers(server.origin);
  const on = w.run(args);
  onTestFinished(async () => { await on.stop(); });
  await expect.poll(() => server.questions.length, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(w.errors.filter(line => lines.includes(line))).toEqual([]);
}, 90_000);

withApp("tells a device over Relay why an enrolled host refuses it", async () => {
  const w = await setup(), owner = terminal();
  const opened = openHostProfile({ root: w.root });
  try {
    new HostDirectoryStore(opened.hostDb).enroll({ machineId: randomUUID(), personalOwner: randomUUID(), origin: "http://127.0.0.1:1",
      trust: { sequence: 1, key: generateDeviceKey().signer.publicKey } }, Date.now());
  } finally { opened.release(); }
  const running = w.run([...w.base, "--preview", LEASE, "--repository", "web=" + w.repo], { lines: owner.lines });
  onTestFinished(async () => { await running.stop(); });
  await expect.poll(() => w.output.find(line => line.startsWith("{")), { timeout: 30_000 }).toBeTruthy();
  const controller = internalController(join(w.dir, "peer"), "peer", fixtureSealing(), w.target);
  onTestFinished(() => controller.shutdown());
  let code = "";
  const pairing = controller.pairRelay({ invitation: JSON.parse(w.output.find(line => line.startsWith("{"))!), label: "Host", source: "copied-text",
    controllerName: "Peer", confirmCode: async view => { code = view.code; return true; } });
  await expect.poll(() => w.output.some(line => line.startsWith('Pairing request from "Peer"')), { timeout: 15_000 }).toBe(true);
  owner.type(code);
  const paired = await pairing;
  if (!paired.ok) throw new Error(paired.reason);
  // The host's own words, not how the connection it then ended looked from here.
  expect(await controller.connect(paired.host.hostId, { announce: ["authority"] })).toEqual({ ok: false, reading: { state: "unreachable", cause: "directory-required" } });
}, 60_000);

// The operator CLI deploys the staging Worker's ordinary entry with a fresh
// issuer's public keys and republishes it disabled when stopped. Needs the
// operator's access and duration reading in the environment.
it.skipIf(process.env.ZEROS_TEST_RELAY_ACCOUNT !== "1")("does the same through the staging Worker's account entry", async () => {
  const issuer = relayIssuer(randomBytes(32), "staging");
  const stage = spawn(process.execPath, ["--import", "tsx", join(__dirname, "../../../../relay/test/staging-cli.ts"), "--account"], {
    env: { ...process.env, RELAY_STAGING_ISSUER_REQUEST_KEY: issuer.publicKeys.request,
      RELAY_STAGING_ISSUER_TICKET_KEY: issuer.publicKeys.ticket },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise<number | null>(resolve => stage.once("exit", resolve));
  const lines = createInterface({ input: stage.stdout! })[Symbol.asyncIterator]();
  try {
    const started = await lines.next();
    const { origin } = JSON.parse(started.done ? "{}" : started.value) as { origin?: string };
    if (!origin) throw new Error("The staging Worker did not start.");
    const w = await setup({ issuer, origin });
    await pairAndResume(w);
    expect(await w.remove([...w.base, "--preview", LEASE])).toBe(0);
  } finally {
    stage.kill("SIGINT");
    expect(await exited).toBe(0);
  }
  const done = await lines.next();
  expect(done.done ? null : JSON.parse(done.value)).toEqual({ disabled: true });
}, 600_000);

withApp("pairs a controller with an empty host through Relay, which brings a repository and works in it", async () => {
  const w = await setup();
  const owner = terminal();
  const folder = join(w.dir, "code"), source = pathToFileURL(w.repo).href;
  madeProfileRoot(folder);
  const run = w.run([...w.base, "--preview", LEASE, "--prepare", source, "--prepare-folder", folder, "--grant", "read,create-workspace"], { lines: owner.lines });
  onTestFinished(async () => { await run.stop(); });
  await expect.poll(() => w.output.find(line => line.startsWith("{")), { timeout: 30_000 }).toBeTruthy();
  expect(w.errors).toEqual([]);
  const controller = internalController(join(w.dir, "peer"), "peer", fixtureSealing(), w.target);
  onTestFinished(() => controller.shutdown());
  let code = "";
  const pairing = controller.pairRelay({ invitation: JSON.parse(w.output.find(line => line.startsWith("{"))!), label: "Host", source: "copied-text",
    controllerName: "Peer", confirmCode: async view => { code = view.code; return true; } });
  await expect.poll(() => w.output.some(line => line.startsWith('Pairing request from "Peer"')), { timeout: 15_000 }).toBe(true);
  expect(w.output.find(line => line.startsWith("Pairing request"))).toContain(`for repositories it brings from ${source} (read, create-workspace).`);
  owner.type(code);
  const paired = await pairing;
  if (!paired.ok) throw new Error(paired.reason);
  const { hostId } = paired.host;
  expect(paired.host.grant.repositories).toEqual({});
  const connected = await controller.connect(hostId, { announce: ["repository-preparation", "grant-updates"] });
  if (!connected.ok) throw new Error(connected.reading.state);
  const prepared = await connected.session.operate("repository.prepare", { kind: "host", hostId }, { source });
  expect(prepared).toMatchObject({ ok: true, result: { state: "ready", origin: "cloned" } });
  const { repositoryId } = prepared.result as { repositoryId: string };
  expect(readdirSync(folder)).toEqual([repositoryId]);
  const created = await connected.session.operate("workspace.create", { kind: "repository", hostId, repositoryId }, {});
  expect(created).toMatchObject({ ok: true });
  // The owner allows more while it is connected: the same session may edit at once.
  expect(await callHostAdmin(w.root, { op: "preparation.allow", controllerId: paired.host.controllerId,
    preparation: { sources: [source], capabilities: ["read", "create-workspace", "edit"] } })).toMatchObject({ ok: true, grant: { epoch: 1 } });
  await expect.poll(() => connected.session.grant.repositories[repositoryId]).toContain("edit");
  expect(await connected.session.operate("checkout.create", { kind: "workspace", hostId, workspaceId: (created.result as { workspaceId: string }).workspaceId },
    { path: "allowed.txt", text: "now" })).toMatchObject({ ok: true });
  expect(await run.stop()).toBe(0);
}, 120_000);

// Builds and launches a release, which needs Node 24. CI's build job runs this file with it.
it.runIf(process.platform === "linux" && process.versions.node.startsWith("24."))("serves from an installed release, whose own lock its Relay process meets", async () => {
  const w = await setup();
  const reserved = w.run([...w.base, "--preview", LEASE]);
  onTestFinished(async () => { await reserved.stop(); });
  await expect.poll(() => w.output.some(line => line.includes("is online through Relay")), { timeout: 30_000 }).toBe(true);
  expect(await reserved.stop()).toBe(0);
  await w.storeUnlock();
  const release = join(w.dir, "release"), installed = join(w.dir, "installed"), home = join(w.dir, "installed-home");
  mkdirSync(home, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home };
  execFileSync(process.execPath, ["scripts/build-internal-release.mjs", "1", release], { env, timeout: 60_000, stdio: ["pipe", "ignore", "inherit"],
    input: generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) });
  execFileSync(process.execPath, [join(release, "manager.cjs"), "install", installed, release], { env, timeout: 60_000, stdio: "ignore" });
  const host = spawn(process.execPath, ["--no-global-search-paths", join(installed, "zeros.cjs"), "host", "start", ...w.base, "--stored-unlock"],
    { env, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  for (const stream of [host.stdout, host.stderr]) stream.on("data", chunk => { said += String(chunk); });
  const exited = new Promise<number | null>(resolve => host.once("exit", resolve));
  onTestFinished(() => { host.kill("SIGKILL"); });
  await Promise.race([exited, expect.poll(() => said, { timeout: 30_000 }).toContain("is online through Relay")]);
  expect(said).toContain("is online through Relay");
  host.kill("SIGTERM");
  expect(await exited).toBe(0);
}, 180_000);

it("needs host init, the profile's phrase, a preview login and a staff account before reserving", async () => {
  const w = await setup();
  expect(await w.run(["--relay", w.origin]).done).toBe(2);
  expect(w.errors.pop()).toBe(RELAY_HOST_USAGE);
  for (const args of [["--relay", "https://example.com"], ["--relay", "http://localhost:1"], ["--grant", "everything"],
    ["--repository", "web=relative"], ["--preview", "zd-1/short"], ["--terminal", "--terminal"], ["--own-workspaces", "--own-workspaces"],
    ["--prepare", "git@git.example:org/web"], ["--prepare", "https://git.example/org"], ["--prepare-folder", "/code"]])
    expect(await w.run([...w.base, ...args]).done).toBe(2);
  expect(await w.run([...w.base.slice(0, 2), "--profile", join(w.dir, "missing")]).done).toBe(1);
  expect(await w.run(w.base, { phrase: "not the host phrase" }).done).toBe(1);
  expect(await w.run(w.base).done).toBe(SERVICE_EXIT.needsAttention);
  expect(w.errors.pop()).toContain("--preview");
  w.setStaff(false);
  expect(await w.run([...w.base, "--preview", LEASE]).done).toBe(SERVICE_EXIT.needsAttention);
  expect(w.errors.pop()).toBe("This Zeros login cannot reserve a Relay room.");
  expect(w.calls.filter(path => path === "/v1/remote-hosts/relay/ticket")).toEqual([]);
}, 60_000);

it("frees the account's room only while the host is stopped", async () => {
  const w = await setup();
  const first = w.run([...w.base, "--preview", LEASE]);
  onTestFinished(async () => { await first.stop(); });
  await expect.poll(() => w.output.some(line => line.startsWith("Host ") && line.includes("online")), { timeout: 30_000 }).toBe(true);
  // The running host holds its profile: neither a second run nor a removal can use the room.
  expect(await w.run(w.base).done).toBe(SERVICE_EXIT.retryLater);
  expect(w.errors.pop()).toBe("This host is already running. Stop it first.");
  expect(await w.remove([...w.base, "--preview", LEASE])).toBe(SERVICE_EXIT.retryLater);
  expect(w.errors.pop()).toBe("This host is already running. Stop it first.");
  expect(await first.stop()).toBe(0);
  // A child that exits before it answers ends the run instead of leaving it waiting.
  const crashed = join(w.dir, "crash.mjs");
  writeFileSync(crashed, "process.exit(3);\n");
  expect(await w.run(w.base, { file: crashed }).done).toBe(1);
  expect(w.errors.pop()).toBe("The host refused start.");
  // That this computer may sleep goes to the terminal, or to whoever wants to say it only once.
  writeFileSync(crashed, 'process.send({ channel: "host-sleeps", line: "It may sleep." }, () => process.exit(3));\n');
  const sleeps: string[] = [], before = w.errors.length;
  const shown = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try { expect(await w.run(w.base, { file: crashed }).done).toBe(1); expect(shown).toHaveBeenCalledWith("It may sleep.\n"); } finally { shown.mockRestore(); }
  expect(w.errors.splice(before)).toEqual(["The host refused start."]);
  expect(await w.run(w.base, { file: crashed, sleeps: line => sleeps.push(line) }).done).toBe(1);
  expect([sleeps, w.errors.splice(before)]).toEqual([["It may sleep."], ["The host refused start."]]);

  const other = join(w.dir, "other");
  await w.init(other);
  const otherBase = ["--relay", w.origin, "--profile", other, "--preview", LEASE];
  for (let other = 1; other < 200; other++) await w.reserveElsewhere();
  expect(await w.run(otherBase).done).toBe(SERVICE_EXIT.needsAttention);
  expect(w.errors.pop()).toBe("You can't connect more computers. Remove one in Settings › Machines first.");

  expect(await w.remove(w.base)).toBe(2);
  expect(w.errors.pop()).toBe(RELAY_REMOVE_USAGE);
  expect(await w.remove([...w.base, "--preview", LEASE])).toBe(0);
  expect(w.output.pop()).toBe("Removed this host's Relay room. Devices paired through it can no longer reach this host.");
  expect(w.calls).toContain("/v1/remote-hosts/relay/remove");
  expect(await w.remove([...w.base, "--preview", LEASE])).toBe(SERVICE_EXIT.needsAttention);
  expect(w.errors.pop()).toBe("This profile has no Relay room.");
  expect(await w.run(w.base).done).toBe(SERVICE_EXIT.needsAttention);
  expect(w.errors.pop()).toContain("--preview");

  const freed = w.run(otherBase);
  onTestFinished(async () => { await freed.stop(); });
  await expect.poll(() => w.output.filter(line => line.startsWith("Host ") && line.includes("online")).length,
    { timeout: 30_000 }).toBe(2);
  expect(await freed.stop()).toBe(0);
}, 120_000);

it("registers the same room again after Relay forgets it, and frees a room Relay already forgot", async () => {
  const w = await setup();
  const invitations = () => w.output.filter(line => line.startsWith("{")).map(line => JSON.parse(line) as { roomId: string });
  const pairing = [...w.base, "--preview", LEASE, "--repository", "web=" + w.repo];
  const first = w.run(pairing);
  onTestFinished(async () => { await first.stop(); });
  await expect.poll(() => invitations().length, { timeout: 30_000 }).toBe(1);
  const { roomId } = invitations()[0]!;
  expect(await first.stop()).toBe(0);
  // Ages the stopped host's room past its 30 idle days; with no paired device, nothing else retains it.
  const forget = async () => {
    const rooms = await mf.getDurableObjectNamespace("ROOMS");
    await (rooms.get(rooms.idFromName(roomId)) as unknown as { age(ms: number): Promise<void> }).age(31 * 86_400_000);
    const probe = Buffer.from(JSON.stringify({ roomId })).toString("base64url");
    await expect.poll(async () => (await fetch(w.origin + "/certificate", { headers: { Authorization: "Bearer " + probe } })).status,
      { timeout: 15_000 }).toBe(410);
  };
  await forget();

  // The host stops for good instead of retrying, and asks for nothing until it is started with a login.
  const calls = w.calls.length, lines = w.output.length;
  expect(await w.run(w.base).done).toBe(RELAY_ROOM_GONE_EXIT);
  expect(w.errors.pop()).toMatch(/^This host's Relay room expired after a long time offline, or was removed\. Start the host again with --preview/);
  expect(w.output.slice(lines)).toEqual([]);
  expect(await w.run(w.base).done).toBe(RELAY_ROOM_GONE_EXIT);
  expect(w.errors.pop()).toMatch(/^This host's Relay room expired/);
  // Unattended, even a --preview does not reserve the room again: that asks for the login's phrase.
  await w.storeUnlock();
  expect(await w.run([...w.base, "--preview", LEASE, "--stored-unlock"]).done).toBe(RELAY_ROOM_GONE_EXIT);
  expect(w.errors.pop()).toMatch(/^This host's Relay room expired/);
  expect(w.calls.length).toBe(calls);

  const again = w.run(pairing);
  onTestFinished(async () => { await again.stop(); });
  await expect.poll(() => invitations().length, { timeout: 30_000 }).toBe(2);
  expect(w.output).toContain("Registered this host's Relay room again.");
  expect(invitations()[1]!.roomId).toBe(roomId);
  expect(w.calls.slice(calls).filter(path => path.startsWith("/v1/remote-hosts/relay/"))).toEqual(
    ["/v1/remote-hosts/relay/reserve", "/v1/remote-hosts/relay/ticket"]);
  expect(await again.stop()).toBe(0);

  // Another login holds no such room, but Relay still knows it: the record is kept.
  w.signAs(randomUUID());
  expect(await w.remove([...w.base, "--preview", LEASE])).toBe(SERVICE_EXIT.needsAttention);
  expect(w.errors.pop()).toBe("Relay keeps this room for another Zeros login. Sign in with the account that reserved it.");
  expect(existsSync(join(w.root, "relay-room"))).toBe(true);
  w.signAs(w.accountId);
  await forget();
  expect(await w.remove([...w.base, "--preview", LEASE, "--stored-unlock"])).toBe(0);
  expect(w.output.pop()).toBe("Relay no longer had this host's room, so this profile no longer records it.");
  expect(existsSync(join(w.root, "relay-room"))).toBe(false);
}, 120_000);

it("starts unattended from the stored unlock key, and gives an ended or lapsed login its service code", async () => {
  const w = await setup();
  const online = () => w.output.filter(line => line.startsWith("Host ") && line.includes("online")).length;
  expect(await w.run([...w.base, "--stored-unlock", "--stored-unlock"]).done).toBe(2);
  expect(w.errors.pop()).toBe(RELAY_HOST_USAGE);
  // Nothing stored yet: a permanent refusal, and nothing is asked.
  expect(await w.run([...w.base, "--stored-unlock"]).done).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(w.errors.pop()).toMatch(/^No unlock key is stored/);
  await w.storeUnlock();
  // A database that cannot answer yet, as at boot, keeps the key and retries later.
  const prepare = Database.prototype.prepare;
  const busy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
    if (sql.includes("FROM host_sealed_keys")) throw new Database.SqliteError("database is locked", "SQLITE_BUSY");
    return prepare.call(this, sql);
  });
  try { expect(await w.run([...w.base, "--stored-unlock"]).done).toBe(SERVICE_EXIT.retryLater); } finally { busy.mockRestore(); }
  expect(existsSync(join(w.root, HOST_UNLOCK_FILE))).toBe(true);
  // A profile folder that is not there may be a disk not mounted yet.
  renameSync(w.root, w.root + ".away");
  expect(await w.run([...w.base, "--stored-unlock"]).done).toBe(SERVICE_EXIT.retryLater);
  renameSync(w.root + ".away", w.root);
  // No room yet: reserving one asks for the login's phrase, so an unattended start waits for the owner.
  expect(await w.run([...w.base, "--preview", LEASE, "--stored-unlock"]).done).toBe(SERVICE_EXIT.needsAttention);
  expect(w.errors.pop()).toMatch(/^This host has no Relay room yet\. Start it once in a terminal/);
  expect(w.calls).toEqual([]);

  // The login renews as it opens, then again before the first Relay request.
  const session = (ms: number) => ({ accessToken: "access", refreshToken: "refresh", providerSubject: "subject",
    sessionId: "session", expiresAt: Date.now() + ms });
  const client = (then: unknown) => {
    let calls = 0;
    return { verifyIssuedSession: never, refresh: async () => calls++ ? then : { status: "active", session: session(5_000) } } as
      unknown as NonNullable<CliAccountDependencies["client"]>;
  };
  const reserving = [...w.base, "--preview", LEASE];
  // Signed out elsewhere: only a new zeros login continues.
  w.expiring();
  expect(await w.run(reserving, { client: client({ status: "terminal", reason: "invalid_grant" }) }).done)
    .toBe(SERVICE_EXIT.needsSignIn);
  expect(w.errors.pop()).toBe("Login expired. Run zeros login again.");
  // The token lapsed before renewal answered: retried later, never given up.
  w.expiring();
  expect(await w.run(reserving, { client: client({ status: "transient", reason: "network" }) }).done)
    .toBe(SERVICE_EXIT.retryLater);
  expect(w.errors.pop()).toBe("The Zeros login could not be renewed yet. Retry later.");
  expect(w.calls.filter(path => path.startsWith("/v1/remote-hosts/relay/"))).toEqual([]);

  const renewed = { status: "active", session: session(3_600_000) };
  const first = w.run(reserving, { client: client(renewed) });
  onTestFinished(async () => { await first.stop(); });
  await expect.poll(online, { timeout: 30_000 }).toBe(1);
  expect(await first.stop()).toBe(0);
  const calls = w.calls.length;
  const unattended = w.run([...w.base, "--stored-unlock"]);
  onTestFinished(async () => { await unattended.stop(); });
  await expect.poll(online, { timeout: 30_000 }).toBe(2);
  expect(await unattended.stop()).toBe(0);
  expect(w.calls.length).toBe(calls);

  // Windows seals it for its account, so nobody can write another one in its place.
  if (onWindows) return;
  // Only a key the profile refuses is removed.
  const entry = JSON.parse(readFileSync(join(w.root, HOST_UNLOCK_FILE), "utf8"));
  writeFileSync(join(w.root, HOST_UNLOCK_FILE), JSON.stringify({ ...entry, key: randomBytes(32).toString("hex") }), { mode: 0o600 });
  expect(await w.run([...w.base, "--stored-unlock"]).done).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(existsSync(join(w.root, HOST_UNLOCK_FILE))).toBe(false);
}, 120_000);

it("holds an update that nobody asked for back while an invitation is open, and no other", async () => {
  const w = await setup(), run = w.run([...w.base, "--preview", LEASE, "--repository", "web=" + w.repo]);
  onTestFinished(async () => { await run.stop(); });
  // It prints one as it comes online.
  await expect.poll(() => w.output.some(line => line.startsWith("{")), { timeout: 30_000 }).toBe(true);
  const status = await callHostAdmin(w.root, { op: "status" });
  if (!status.ok || !("status" in status)) throw new Error("no status");
  const stop = (byItself?: true) => callHostAdmin(w.root, { op: "stop-if-idle", bootId: status.status.bootId, ...(byItself && { byItself }) });
  expect(await stop(true)).toEqual({ ok: false, reason: "not-available" });
  expect(await callHostAdmin(w.root, { op: "status" })).toMatchObject({ ok: true });
  expect(await stop()).toEqual({ ok: true, stopping: true });
  await run.done;
}, 60_000);

withApp("lets a paired device back in with a re-entry invitation once the room is registered again", async () => {
  const w = await setup();
  const invite = (args: string[]) => inviteRelayDevice(args, { out: line => w.output.push(line), err: line => w.errors.push(line) });
  const reentry = ["--reentry", "--profile", w.root];
  expect(await invite(["--profile", w.root])).toBe(2);
  expect(w.errors.pop()).toBe(RELAY_INVITE_USAGE);
  expect(await invite(reentry)).toBe(1);
  expect(w.errors.pop()).toBe("No Relay host is running for this profile. Start it with host start --relay first.");

  const pairing = [...w.base, "--preview", LEASE, "--repository", "web=" + w.repo];
  const first = w.run(pairing);
  onTestFinished(async () => { await first.stop(); });
  await expect.poll(() => w.output.some(line => line.startsWith("Host ") && line.includes("online")), { timeout: 30_000 }).toBe(true);
  const invited = await callHostAdmin(w.root, { op: "relay.invite" });
  if (!invited.ok || !("invitation" in invited)) throw new Error("no invitation");
  const { roomId } = invited.invitation as { roomId: string };
  const controller = internalController(join(w.dir, "peer"), "peer", fixtureSealing(), w.target);
  onTestFinished(() => controller.shutdown());
  let code = "";
  const paired = controller.pairRelay({ invitation: invited.invitation, label: "Host", source: "copied-text", controllerName: "Peer",
    confirmCode: async view => { code = view.code; return true; } });
  const offer = async () => {
    const reviewed = await callHostAdmin(w.root, { op: "relay.review" });
    return reviewed.ok && "offer" in reviewed && reviewed.offer?.state === "connected" && reviewed.offer.confirmed ? reviewed.offer : null;
  };
  await expect.poll(offer, { timeout: 15_000 }).toBeTruthy();
  expect(await callHostAdmin(w.root, { op: "relay.approve", pairingId: (await offer())!.pairingId, code,
    repositories: { web: ["read", "create-workspace"] } }))
    .toMatchObject({ ok: true });
  const result = await paired;
  if (!result.ok) throw new Error(result.reason);
  const { hostId } = result.host;
  const readable = async () => {
    const session = await controller.connect(hostId);
    return session.ok ? (await session.session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" })).ok : false;
  };
  expect(await readable()).toBe(true);
  expect(await first.stop()).toBe(0);

  // Relay forgets the room, and the host registers the same room again with a new epoch.
  const room = await mf.getDurableObjectNamespace("ROOMS");
  await (room.get(room.idFromName(roomId)) as unknown as { expireRun(): Promise<void> }).expireRun();
  const probe = Buffer.from(JSON.stringify({ roomId })).toString("base64url");
  await expect.poll(async () => (await fetch(w.origin + "/certificate", { headers: { Authorization: "Bearer " + probe } })).status,
    { timeout: 15_000 }).toBe(410);
  expect(await w.run(w.base).done).toBe(RELAY_ROOM_GONE_EXIT);
  expect(w.errors.pop()).toMatch(/host invite --reentry/);
  const again = w.run([...w.base, "--preview", LEASE]);
  onTestFinished(async () => { await again.stop(); });
  await expect.poll(() => w.output.filter(line => line.startsWith("Host ") && line.includes("online")).length, { timeout: 30_000 }).toBe(2);
  expect(w.output).toContain("Registered this host's Relay room again.");
  expect(await readable()).toBe(false);

  // A re-entry invitation needs no approval: only a device this host already knows can use it, with its own grant.
  expect(await invite(reentry), w.errors.join("\n")).toBe(0);
  const text = w.output.pop()!;
  expect(w.output.pop()).toMatch(/^Re-entry invitation for a device already paired with this host, valid for 10 minutes/);
  expect(JSON.parse(text)).toMatchObject({ mode: "reentry", roomId, hostId });
  const stranger = internalController(join(w.dir, "stranger"), "stranger", fixtureSealing(), w.target);
  onTestFinished(() => stranger.shutdown());
  expect(await stranger.pairRelay({ invitation: JSON.parse(text), label: "Host", source: "copied-text", controllerName: "Stranger",
    confirmCode: async () => true })).toMatchObject({ ok: false });
  expect(await controller.pairRelay({ invitation: JSON.parse(text), label: "Host", source: "copied-text", controllerName: "Peer",
    confirmCode: async () => true })).toMatchObject({ ok: true });
  await expect.poll(readable, { timeout: 30_000, interval: 1000 }).toBe(true);
  const grants = await callHostAdmin(w.root, { op: "grants.list" });
  expect(grants.ok && "grants" in grants ? grants.grants.map(g => g.controllerId) : []).toEqual([result.host.controllerId]);

  // A device the owner revoked stays out: the host still knows its key, but its grant has ended.
  expect(await callHostAdmin(w.root, { op: "grants.revoke", controllerId: result.host.controllerId })).toMatchObject({ ok: true });
  expect(await invite(reentry)).toBe(0);
  const after = JSON.parse(w.output.pop()!);
  const ended = await controller.pairRelay({ invitation: after, label: "Host", source: "copied-text", controllerName: "Peer",
    confirmCode: async () => true });
  expect(ended).toEqual({ ok: false, reason: "revoked" });
  expect(await readable()).toBe(false);
  const listed = await callHostAdmin(w.root, { op: "grants.list" });
  expect(listed.ok && "grants" in listed ? listed.grants.map(g => g.revokedAt !== undefined) : []).toEqual([true]);
  expect(await again.stop()).toBe(0);
}, 180_000);

withApp("lets a paired device back in through its recovery pass once the room is registered again, never a copy of it or a revoked device", async () => {
  const w = await setup();
  const pairing = [...w.base, "--preview", LEASE, "--repository", "web=" + w.repo];
  const online = () => w.output.filter(line => line.startsWith("Host ") && line.includes("online")).length;
  const first = w.run(pairing);
  onTestFinished(async () => { await first.stop(); });
  await expect.poll(online, { timeout: 30_000 }).toBe(1);
  const invited = await callHostAdmin(w.root, { op: "relay.invite" });
  if (!invited.ok || !("invitation" in invited)) throw new Error("no invitation");
  const { roomId } = invited.invitation as { roomId: string };
  const sealing = fixtureSealing();
  const controller = internalController(join(w.dir, "peer"), "peer", sealing, w.target);
  onTestFinished(() => controller.shutdown());
  let code = "";
  const paired = controller.pairRelay({ invitation: invited.invitation, label: "Host", source: "copied-text", controllerName: "Peer",
    confirmCode: async view => { code = view.code; return true; } });
  const offer = async () => {
    const reviewed = await callHostAdmin(w.root, { op: "relay.review" });
    return reviewed.ok && "offer" in reviewed && reviewed.offer?.state === "connected" && reviewed.offer.confirmed ? reviewed.offer : null;
  };
  await expect.poll(offer, { timeout: 15_000 }).toBeTruthy();
  expect(await callHostAdmin(w.root, { op: "relay.approve", pairingId: (await offer())!.pairingId, code,
    repositories: { web: ["read"] } })).toMatchObject({ ok: true });
  const result = await paired;
  if (!result.ok) throw new Error(result.reason);
  const { hostId, controllerId } = result.host;
  const profile = accountControllerProfile(join(w.dir, "peer"), "peer");
  const held = () => readdirSync(profile.root).filter(name => /^recovery-zeros-.+\.sealed$/.test(name));
  const readable = async () => {
    const session = await controller.connect(hostId, { announce: ["relay-recovery"] });
    return session.ok ? (await session.session.read("workspace.list")).ok : false;
  };
  // A session that negotiates it keeps a recovery pass, sealed beside the pair; the next session keeps the same one.
  expect(held()).toEqual([]);
  expect(await readable()).toBe(true);
  await expect.poll(() => held().length, { timeout: 15_000 }).toBe(1);
  const sealed = readFileSync(join(profile.root, held()[0]!));
  // What a copy of this profile's sealed files would hold now.
  const stolen = { dir: mkdtempSync(join(w.dir, "stolen-")), pair: readFileSync(profile.hosts, "utf8") };
  for (const name of readdirSync(profile.root).filter(name => name === "hosts.json" || name.endsWith(".sealed"))) {
    copyFileSync(join(profile.root, name), join(stolen.dir, name));
    chmodSync(join(stolen.dir, name), 0o600);
  }
  expect(await first.stop()).toBe(0);

  // Relay forgets the room, and the host registers the same room again with a new epoch.
  const registerAgain = async () => {
    const room = await mf.getDurableObjectNamespace("ROOMS");
    await (room.get(room.idFromName(roomId)) as unknown as { expireRun(): Promise<void> }).expireRun();
    const probe = Buffer.from(JSON.stringify({ roomId })).toString("base64url");
    await expect.poll(async () => (await fetch(w.origin + "/certificate", { headers: { Authorization: "Bearer " + probe } })).status,
      { timeout: 15_000 }).toBe(410);
    expect(await w.run(w.base).done).toBe(RELAY_ROOM_GONE_EXIT);
    const before = online();
    const run = w.run([...w.base, "--preview", LEASE]);
    onTestFinished(async () => { await run.stop(); });
    await expect.poll(online, { timeout: 30_000 }).toBe(before + 1);
    return run;
  };
  const again = await registerAgain();

  // The device itself is let back in through its recovery pass once the host restored it, and keeps that pass.
  await expect.poll(readable, { timeout: 30_000, interval: 1000 }).toBe(true);
  expect(held()).toHaveLength(1);
  expect(readFileSync(join(profile.root, held()[0]!))).toEqual(sealed);
  expect(readFileSync(profile.hosts, "utf8")).not.toBe(stolen.pair);

  // A copy of every sealed pass it held before, presented with another device key, reaches the host through
  // the restored recovery pass and gets no welcome.
  const thief = new PairedHostStore(join(stolen.dir, "hosts.json"));
  const recoveryPass = thief.recoveryPass.bind(thief);
  let tried = 0;
  thief.recoveryPass = async (...args) => { tried++; return recoveryPass(...args); };
  const relay = new DevControllerRelay({ ...w.target, enabled: true, keys: sealedPairingKeys(profile, sealing), store: thief, sealing });
  const attempt = await relay.admit({ host: thief.get(hostId)!, signer: generateDeviceKey().signer, signal: new AbortController().signal,
    mayAct: () => true });
  expect(attempt.ok).toBe(false);
  expect(tried).toBe(1);
  expect(readFileSync(join(stolen.dir, "hosts.json"), "utf8")).toBe(stolen.pair);

  // A revoked device's recovery pass is not restored into the next registration: the room refuses it, so the
  // device never reaches the host to be told its access ended.
  expect(await callHostAdmin(w.root, { op: "grants.revoke", controllerId })).toMatchObject({ ok: true });
  expect(await again.stop()).toBe(0);
  const last = await registerAgain();
  expect(await controller.connect(hostId, { announce: ["relay-recovery"] }))
    .toEqual({ ok: false, reading: { state: "unreachable", cause: "relay-pass-revoked" } });
  expect(await last.stop()).toBe(0);
}, 240_000);

withApp("takes pairing, workspace and stop commands from another terminal while the Relay host runs", async () => {
  const w = await setup();
  const owner = terminal();
  const run = w.run([...w.base, "--preview", LEASE, "--repository", "web=" + w.repo, "--own-workspaces"], { lines: owner.lines });
  onTestFinished(async () => { await run.stop(); });
  await expect.poll(() => w.output.some(line => line.startsWith("Host ") && line.includes("online")), { timeout: 30_000 }).toBe(true);
  const status = await callHostAdmin(w.root, { op: "status" });
  expect(status).toMatchObject({ ok: true, status: {
    profileRoot: w.root, controllerSocket: process.platform === "win32" ? null : expect.any(String), adminSocket: expect.any(String),
  } });

  const invite = async () => {
    const invited = await callHostAdmin(w.root, { op: "relay.invite" });
    if (!invited.ok || !("invitation" in invited)) throw new Error("no invitation");
    return invited.invitation;
  };
  const pair = async (name: string) => {
    const invitation = await invite();
    const controller = internalController(join(w.dir, name), name, fixtureSealing(), w.target);
    onTestFinished(() => controller.shutdown());
    let code = "";
    const paired = controller.pairRelay({ invitation, label: "Host", source: "copied-text", controllerName: name,
      confirmCode: async view => { code = view.code; return true; } });
    return { paired, code: () => code, controller };
  };
  const offer = async () => {
    const reviewed = await callHostAdmin(w.root, { op: "relay.review" });
    return reviewed.ok && "offer" in reviewed && reviewed.offer?.state === "connected" && reviewed.offer.confirmed ? reviewed.offer : null;
  };
  const peer = await pair("Peer");
  await expect.poll(offer, { timeout: 15_000 }).toBeTruthy();
  const { pairingId } = (await offer())!;
  await expect.poll(() => w.output.some(line => line.startsWith('Pairing request from "Peer"')), { timeout: 15_000 }).toBe(true);
  const approve = (code: string, id = pairingId) => callHostAdmin(w.root, {
    op: "relay.approve", pairingId: id, code, repositories: { web: ["read", "create-workspace"] },
  });
  expect(await callHostAdmin(w.root, { op: "relay.approve", pairingId: randomUUID(), code: peer.code(), repositories: { web: ["read"] } }))
    .toEqual({ ok: false, reason: "not-confirmed" });
  expect(await approve(peer.code())).toMatchObject({ ok: true, paired: { controllerId: expect.any(String) } });
  expect(await peer.paired).toMatchObject({ ok: true });
  // The prompt this terminal showed for the same request is withdrawn.
  await expect.poll(() => w.output.includes("That pairing request was answered from another terminal, or it ended."), { timeout: 15_000 })
    .toBe(true);

  // One wrong code refuses the request, as at the terminal.
  const other = await pair("Other");
  await expect.poll(offer, { timeout: 15_000 }).toBeTruthy();
  expect(await approve(other.code() === "000000" ? "111111" : "000000", (await offer())!.pairingId))
    .toEqual({ ok: false, reason: "pairing-refused" });
  expect(await other.paired).toMatchObject({ ok: false });

  const listed: string[] = [];
  expect(await runInternalHost(["workspaces", "list", "--profile", w.root], { io: { out: line => listed.push(line), err: () => {} } })).toBe(0);
  expect(JSON.parse(listed[0]!)).toEqual({ workspaces: [] });

  const paired = await peer.paired;
  if (!paired.ok) throw Error(paired.reason);
  const { hostId } = paired.host;
  const connection = await peer.controller.connect(hostId);
  if (!connection.ok) throw Error(connection.reading.state);
  const owned = await connection.session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" });
  expect(owned.ok).toBe(true);
  const reader = await pair("Reader");
  await expect.poll(offer, { timeout: 15_000 }).toBeTruthy();
  expect(await approve(reader.code(), (await offer())!.pairingId)).toMatchObject({ ok: true });
  expect(await reader.paired).toMatchObject({ ok: true });
  const restricted = await reader.controller.connect(hostId);
  if (!restricted.ok) throw Error(restricted.reading.state);
  expect(await restricted.session.read("workspace.list")).toMatchObject({ ok: true, result: { workspaces: [] } });
  expect(await connection.session.read("workspace.list")).toMatchObject({
    ok: true, result: { workspaces: [{ workspaceId: (owned.result as { workspaceId: string }).workspaceId }] },
  });

  expect(await callHostAdmin(w.root, { op: "stop" })).toEqual({ ok: true, stopping: true });
  expect(await run.done).toBe(0);
  await expect(callHostAdmin(w.root, { op: "status" })).rejects.toThrow(HostNotRunningError);
}, 120_000);

it.skipIf(process.platform === "win32")("attaches this computer's desktop to a Relay host, for the account that enrolled it", async () => {
  const w = await setup();
  const args = [...w.base, "--preview", LEASE, "--repository", "web=" + w.repo];
  const online = () => expect.poll(() => w.output.filter(line => line.startsWith("Host ") && line.includes("online")).length, { timeout: 30_000 });
  const run = w.run(args);
  onTestFinished(async () => { await run.stop(); });
  await online().toBe(1);
  const profileId = (await callHostAdmin(w.root, { op: "status" }) as { status: { profileId: string } }).status.profileId;
  const attach = (name: string, account: string) => {
    const controller = new RemoteHostController({
      ...controllerResources(join(w.dir, name), account, fixtureSealing()),
      discoverLocalProfile: () => profileId, openLocal: () => openHostAt(w.root), localOwner: localHostOwner(() => w.root),
    });
    onTestFinished(() => controller.shutdown());
    return { controller, attached: controller.attachLocal({ account, controllerName: name, signal: new AbortController().signal, mayAct: () => true }) };
  };
  expect(await attach("Other", randomUUID()).attached).toEqual({ ok: false, reason: "code-required" });
  const desktop = attach("Desktop", w.accountId);
  const attached = await desktop.attached;
  if (!attached.ok) throw new Error(attached.reason);
  const connection = await desktop.controller.connect(attached.hostId);
  if (!connection.ok) throw new Error(connection.reading.state);
  expect(await connection.session.operate("workspace.create", { kind: "repository", hostId: attached.hostId, repositoryId: "web" }))
    .toMatchObject({ ok: true });
  expect(await run.stop()).toBe(0);

  // A host enrolled by an earlier release recorded no account: the first desktop account is recorded instead.
  rmSync(join(w.root, "enrolled-account"));
  rmSync(join(w.root, "desktop-attachment"));
  const earlier = w.run([...args, "--own-workspaces"]);
  onTestFinished(async () => { await earlier.stop(); });
  await online().toBe(2);
  const first = attach("Earlier", w.accountId);
  expect(await first.attached).toEqual(attached);
  expect(await attach("Late", randomUUID()).attached).toEqual({ ok: false, reason: "code-required" });
  const grants = async () => (await callHostAdmin(w.root, { op: "grants.list" }) as { grants: { controllerId: string; ownWorkspaces?: true; revokedAt?: number }[] }).grants;
  // The host's own-workspaces limit is for other devices, on either route. This computer's app sees all of its work.
  expect((await grants()).filter(grant => grant.ownWorkspaces)).toEqual([]);
  const open = await first.controller.connect(attached.hostId);
  if (!open.ok) throw new Error(open.reading.state);
  expect(await open.session.read("workspace.list")).toMatchObject({ ok: true, result: { workspaces: [expect.anything()] } });

  const local = new RemoteHostController({ ...controllerResources(join(w.dir, "limited"), "limited", fixtureSealing()), openLocal: () => openHostAt(w.root) });
  onTestFinished(() => local.shutdown());
  const paired = local.pair({ carrier: "local", profileId, controllerName: "Limited", confirmCode: async () => true, onWaiting: view => {
    void (async () => {
      for (;;) {
        const listed = await callHostAdmin(w.root, { op: "pairing.pending" }) as { pairings: { pairingId: string; controllerKey: string; state: string }[] };
        const waiting = listed.pairings.find(entry => entry.controllerKey === view.controllerKey && entry.state === "confirmed");
        if (waiting) return callHostAdmin(w.root, { op: "pairing.approve", pairingId: waiting.pairingId, repositories: { web: ["read"] } });
      }
    })();
  } });
  expect(await paired).toMatchObject({ ok: true });
  expect((await grants()).filter(grant => grant.ownWorkspaces)).toHaveLength(1);
}, 120_000);

it.each(["answers", "doesn't answer", "is waited for no longer"])("waits for the first answer from Zeros before it invites to a host that has only just started, when Zeros %s", async kind => {
  const w = await setup(), opened = openHostProfile({ root: w.root }), machineId = randomUUID(), ownerId = randomUUID();
  const identity = readHostIdentity(opened.hostDb)!;
  const plane = await loopbackDirectory({ ...identity, hostKey: readHostDeviceKey(opened.hostDb)! }, {
    revision: 1, maxAgeMs: null, projects: [], machine: { machineId, ownerId, kind: "personal", trustedPeople: false, offlineHistory: "prohibited" },
    members: [{ accountId: ownerId, name: "Owner", role: "member", trusted: false, fullTerminal: false, git: null, devices: [], projects: [] }],
  });
  onTestFinished(plane.close);
  plane.reach(false);
  try {
    new HostDirectoryStore(opened.hostDb).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: ownerId }, Date.now());
  } finally { opened.release(); }
  const host = w.run([...w.base, "--preview", LEASE]);
  onTestFinished(async () => { await host.stop(); });
  await expect.poll(() => w.output.some(line => line.includes("online through Relay")), { timeout: 30_000 }).toBe(true);
  const lines: string[] = [], said: string[] = [], from = Date.now(), before = process.listeners("SIGINT");
  const asked = inviteRelayDevice(["--profile", w.root], { out: line => { lines.push(line); void host.stop(); }, err: line => said.push(line), prompt: async () => "" });
  if (kind === "answers") {
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(lines).toEqual([]);
    plane.reach(true);
  } else if (kind === "is waited for no longer") {
    await expect.poll(() => said.at(-1), { timeout: 10_000 }).toBe("Waiting for Zeros…");
    // Only the command's own: the test runner ends on this signal too.
    for (const listener of process.listeners("SIGINT")) if (!before.includes(listener)) listener("SIGINT");
  }
  expect(await asked).toBe(1);
  expect(said.filter(line => line === "Waiting for Zeros…")).toHaveLength(1);
  const seconds = (Date.now() - from) / 1_000;
  if (kind === "answers") return expect(lines.map(line => JSON.parse(line).invitation.hostId)).toEqual([identity.hostId]);
  if (kind === "is waited for no longer") return expect([lines, said.at(-1), seconds < 8]).toEqual([[], "No device was connected. The ten minutes were over, or it was stopped.", true]);
  expect([lines, said.at(-1)]).toEqual([[], "This computer needs to reach Zeros before you can invite a device."]);
  expect(seconds).toBeGreaterThan(14);
  expect(seconds).toBeLessThan(20);
}, 60_000);

withApp("lets in a device that its owner adds through Zeros while setup waits, with nothing but the code of both sides", async () => {
  const w = await setup(), opened = openHostProfile({ root: w.root }), machineId = randomUUID(), ownerId = randomUUID(), identity = readHostIdentity(opened.hostDb)!;
  const plane = await loopbackDirectory({ ...identity, hostKey: readHostDeviceKey(opened.hostDb)! }, {
    revision: 1, maxAgeMs: null, projects: [], machine: { machineId, ownerId, kind: "personal", trustedPeople: false, offlineHistory: "prohibited" },
    members: [{ accountId: ownerId, name: "Owner", role: "member", trusted: false, fullTerminal: false, git: null, devices: [], projects: [] }],
  });
  onTestFinished(plane.close);
  try {
    new HostDirectoryStore(opened.hostDb).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: ownerId }, Date.now());
  } finally { opened.release(); }
  const host = w.run([...w.base, "--preview", LEASE, "--repository", "web=" + w.repo]);
  onTestFinished(async () => { await host.stop(); });
  await expect.poll(() => w.output.some(line => line.includes("online through Relay")), { timeout: 30_000 }).toBe(true);
  // Nobody runs setup, so nothing listens.
  expect(plane.adding.listening).toBeUndefined();
  const lines: string[] = [], said: string[] = [], codes: string[] = [];
  const waiting = inviteMachine(["--profile", w.root], { everything: true, out: line => lines.push(line), err: line => said.push(line),
    prompt: async question => {
      if (!question.startsWith("Type the code")) return "";
      // Another one asks while this one's code is awaited.
      expect((await ask("Another")).answer).toEqual({ state: "busy" });
      return codes[0]!;
    } });
  const seal = newSealKey(), wish = (deviceName: string) => {
    const { signer } = generateDeviceKey();
    return hostSigned(signer, REMOTE_ADDING_CONTEXTS.wish, { ...identity, machineId, accountId: ownerId, deviceKey: signer.publicKey, deviceName, sealKey: seal.publicKey, listening: plane.adding.listening });
  };
  const listens = (before?: string) => expect.poll(() => plane.adding.listening, { timeout: 15_000 }).not.toBe(before);
  const ask = async (name: string) => {
    const text = wish(name), before = plane.adding.answers.length;
    plane.adding.give!(text);
    await expect.poll(() => plane.adding.answers.length, { timeout: 15_000 }).toBe(before + 1);
    return { text, answer: plane.adding.answers.at(-1)!.answer };
  };
  await listens();
  const before = plane.adding.listening, { text, answer } = await ask("Arun’s MacBook");
  // It listens on for another one, with a new number.
  await listens(before);
  if (answer.state !== "invited") throw new Error(answer.state);
  const invitation = JSON.parse(openForWish(answer.sealed, text.payload, seal.secretKey));
  expect(relayVersions.committedCode(invitation.invitationId)).toBe("required");
  expect(relayVersions.committedCode(JSON.parse(lines[0]!).invitation.invitationId)).toBe("offered");
  const client = internalController(join(w.dir, "mac"), "mac", fixtureSealing(), w.target);
  onTestFinished(() => client.shutdown());
  const paired = await client.pairRelay({ invitation, source: "copied-text", label: "studio", controllerName: "Arun’s MacBook", confirmCode: async view => { codes.push(view.code); return true; }, confirmConnected: async () => true });
  if (!paired.ok) throw new Error(paired.reason);
  // The Mac's app does this once its person has said Yes.
  await expect.poll(() => said.at(-1), { timeout: 15_000 }).toBe("Now press Yes on your Mac.");
  plane.publish({ members: plane.facts.members.map(member => ({ ...member, devices: [paired.host.controllerKey] })) });
  expect(await waiting).toBe(0);
  expect(said.some(line => /^Pairing request from "Arun’s MacBook", \d\d:\d\d\.$/.test(line))).toBe(true);
  const grants = await callHostAdmin(w.root, { op: "grants.list" });
  expect(grants.ok && "grants" in grants && grants.grants.length).toBe(1);
}, 90_000);

withApp("invites from the only installed host and requires the selected access and the Mac code", async () => {
  const w = await setup();
  const run = w.run([...w.base, "--preview", LEASE, "--repository", "web=" + w.repo]);
  onTestFinished(async () => { await run.stop(); });
  await expect.poll(() => w.output.some(line => line.startsWith("Host ") && line.includes("online")), { timeout: 30_000 }).toBe(true);
  const state = await callHostAdmin(w.root, { op: "status" });
  if (!state.ok || !("status" in state)) throw Error("Host unavailable");
  const service = { label: hostServiceLabel(state.status.profileId), argv: [process.execPath, "--no-global-search-paths", "host.cjs",
    "host", "service", "run", "--profile", w.root] };
  const installed = vi.spyOn(services, "installedServices").mockReturnValue([service]);
  const direct = vi.spyOn(running, "runningDirectHosts").mockReturnValue([]);
  onTestFinished(() => { installed.mockRestore(); direct.mockRestore(); });
  for (const attempt of ["first", "wrong", "next"]) {
    const client = internalController(join(w.dir, attempt), attempt, fixtureSealing(), w.target);
    onTestFinished(() => client.shutdown());
    const questions: string[] = [], errors: string[] = [];
    let paired: Promise<boolean> | undefined, code = "";
    const result = await inviteRelayDevice([], {
      out: line => {
        if (!line.startsWith("{")) return;
        const { invitation, name } = JSON.parse(line);
        paired = client.pairRelay({ invitation, source: "copied-text", label: name, controllerName: "Mac",
          confirmCode: async view => { code = view.code; return true; } }).then(reply => {
          if (reply.ok) expect(reply.host.grant.repositories).toEqual({ web: ["read"] });
          return reply.ok;
        });
      },
      err: line => errors.push(line),
      prompt: async question => {
        questions.push(question);
        if (questions.length < 3) return attempt === "first" ? (questions.length === 1 ? "web" : "read") : "=";
        return attempt === "wrong" ? (code === "AAAAAA" ? "BBBBBB" : "AAAAAA") : code;
      },
    });
    expect(result).toBe(attempt === "wrong" ? 1 : 0);
    expect(await paired).toBe(attempt !== "wrong");
    expect(questions).toHaveLength(3);
    if (attempt !== "first") {
      expect(questions[0]).toContain("Last: web");
      expect(questions[1]).toContain("Last: read");
    }
    expect(questions[2]).toContain("code");
  }
  for (const when of ["before", "during"]) {
    const cancelled = new AbortController();
    const client = internalController(join(w.dir, when), when, fixtureSealing(), w.target);
    onTestFinished(() => client.shutdown());
    let verdict: Promise<boolean> | undefined;
    let waited = false;
    const result = inviteRelayDevice(["--profile", w.root], {
      out: line => {
        const { invitation, name, expiresAt } = JSON.parse(line);
        expect(expiresAt).toBeGreaterThan(Date.now());
        verdict = client.pairRelay({ invitation, source: "copied-text", label: name, controllerName: "Mac",
          signal: cancelled.signal, confirmCode: async () => when === "during",
        }).then(reply => reply.ok);
      },
      err: () => {},
      prompt: async () => {
        waited = true;
        cancelled.abort();
        return new Promise<string>(() => {});
      },
    });
    expect(await Promise.race([result, new Promise(resolve => setTimeout(() => resolve("stuck"), 5000))]), when).toBe(1);
    expect(await verdict).toBe(false);
    expect(waited).toBe(when === "during");
  }
  const sealing = fixtureSealing();
  const reopen = () => internalController(join(w.dir, "interrupted"), w.accountId, sealing, w.target);
  const original = reopen();
  onTestFinished(() => original.shutdown());
  let interrupted!: ReturnType<typeof original.pairRelay>, resumed!: ReturnType<typeof original.resumeRelay>;
  let again = false, freshCode = "";
  const continued = await inviteRelayDevice([], {
    out: line => {
      const { invitation, name } = JSON.parse(line);
      interrupted = original.pairRelay({ invitation, source: "copied-text", label: name, controllerName: "Mac", confirmCode: async () => true });
    },
    err: () => {},
    prompt: async text => {
      if (!again) {
        again = true;
        original.shutdown();
        expect(await interrupted).toMatchObject({ reason: "approval-unknown" });
        const next = reopen();
        onTestFinished(() => next.shutdown());
        resumed = next.resumeRelay(next.pendingRelayPairings()[0]!.alias, {
          controllerName: "Mac", confirmCode: async view => { freshCode = view.code; return true; },
        });
        return new Promise<string>(() => {});
      }
      return text.includes("code") ? freshCode : "=";
    },
  });
  expect(continued).toBe(0);
  expect((await resumed).ok).toBe(true);
  installed.mockReturnValue([service, { ...service, label: hostServiceLabel(randomUUID()) }]);
  const errors: string[] = [];
  expect(await inviteRelayDevice([], { prompt: async () => "", err: line => errors.push(line) })).toBe(1);
  expect(errors[0]).toContain("zeros host invite --profile");
}, 90_000);

it.runIf(process.platform === "linux" && process.versions.node.startsWith("24."))("pairs by code alone on an installed organization host and follows only the current signed projects", async () => {
  const w = await setup();
  const machineId = randomUUID(), projectId = randomUUID(), ownerId = randomUUID();
  const opened = openHostProfile({ root: w.root });
  const identity = readHostIdentity(opened.hostDb)!;
  const plane = await loopbackDirectory({ ...identity, hostKey: readHostDeviceKey(opened.hostDb)! }, {
    revision: 1, maxAgeMs: 900_000, projects: [{ projectId, name: "Private project" }], members: [],
    machine: { machineId, ownerId, kind: "organization", trustedPeople: true, offlineHistory: "prohibited" },
  });
  onTestFinished(plane.close);
  try {
    new HostDirectoryStore(opened.hostDb).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: null }, Date.now());
  } finally { opened.release(); }
  const install = join(w.dir, "signed");
  execFileSync(process.execPath, ["scripts/build-internal-host.mjs", install], { timeout: 60_000, stdio: "pipe" });
  const file = join(install, "zeros.cjs");
  const start = async (launcher = file) => {
    const before = w.output.length;
    const host = w.run([...w.base, "--preview", LEASE], { file: launcher });
    onTestFinished(async () => { await host.stop(); });
    await expect.poll(() => w.output.slice(before).some(line => line.includes("online through Relay")), { timeout: 30_000 }).toBe(true);
    return host;
  };
  const service = await start();
  const enrolled = async () => {
    const answer = await callHostAdmin(w.root, { op: "enrollment.show" });
    return answer.ok && "enrollment" in answer ? answer.enrollment?.revision : null;
  };
  await expect.poll(enrolled).toBe(1);
  expect(await callHostAdmin(w.root, { op: "repositories.approve", repositoryId: "web", root: w.repo })).toMatchObject({ ok: true });
  const pair = async (label: string) => {
    const client = internalController(join(w.dir, label), w.accountId, fixtureSealing(), w.target);
    onTestFinished(() => client.shutdown());
    let pairing!: ReturnType<typeof client.pairRelay>, code = "";
    const asked: string[] = [], messages: string[] = [];
    const status = await inviteRelayDevice(["--profile", w.root], {
      out: line => {
        const { invitation, name } = JSON.parse(line);
        pairing = client.pairRelay({ invitation, source: "copied-text", label: name, controllerName: "Mac",
          confirmCode: async view => { code = view.code; return true; } });
      }, err: line => messages.push(line), prompt: async question => { asked.push(question); return code; },
    });
    expect(asked).toEqual([expect.stringMatching(/code/)]);
    return { client, paired: await pairing, messages, status };
  };
  const legacy = [vi.spyOn(relayVersions, "acceptsEmptyGrant").mockReturnValue(false), vi.spyOn(relayVersions, "committedCode").mockReturnValue(undefined)];
  try {
    const old = await pair("Older Mac");
    expect(old.status).toBe(1);
    expect(old.paired.ok).toBe(false);
    expect(old.messages).toContain("Update Zeros on that Mac.");
  } finally { for (const spy of legacy) spy.mockRestore(); }
  const { status, client, paired } = await pair("Mac");
  expect(status).toBe(0);
  if (!paired.ok) throw Error(paired.reason);
  expect(paired.host.grant).toEqual({ grantEpoch: 1, repositories: {} });
  const { controllerId, controllerKey, hostId } = paired.host;
  const checkListing = async () => {
    const command = async (expected: number, ...args: string[]) => {
      const lines: string[] = [];
      const write = (line: string) => lines.push(line);
      expect(await runHostCli([...args, "--profile", w.root], { io: { out: write, err: write } })).toBe(expected);
      return lines.join("\n");
    };
    expect(await command(1, "preparation", "allow", controllerId, "--source", "https://example.test/web", "--grant", "read,create-workspace"))
      .toContain("organization");
    await command(0, "preparation", "withdraw", controllerId);
    expect(await command(0, "devices")).toContain("follows organization projects");
    expect(JSON.parse(await command(0, "devices", "--json")).grants).toMatchObject([{ controllerId, epoch: 1, organizationProjects: true }]);
  };
  const current = async () => {
    const list = await callHostAdmin(w.root, { op: "grants.list" });
    if (!list.ok || !("grants" in list)) throw Error("Host stopped");
    return list.grants.find(row => row.controllerId === controllerId);
  };
  expect((await current())?.repositories).toEqual({});
  const connect = () => client.connect(hostId, { announce: ["authority", "agent-sessions", "transcript-binding", "repository-preparation", "grant-updates", "operation-catalog"] });
  expect(await connect()).toMatchObject({ ok: false, reading: { cause: "device-not-listed" } });
  const member = { accountId: w.accountId, name: "Person", role: "member" as const, trusted: false, fullTerminal: false,
    git: null, devices: [controllerKey], projects: [{ projectId, capabilities: ["read" as const], revision: 1, otherWorkspaces: true, workspaceLimit: null }] };
  plane.publish({ members: [member] });
  await expect.poll(enrolled).toBe(2);
  expect((await current())?.repositories).toEqual({});
  const place = (value: string | null) => callHostAdmin(w.root, { op: "enrollment.place", repositoryId: "web", projectId: value });
  expect(await place(projectId)).toMatchObject({ ok: true });
  const active = await connect();
  expect(await current()).toMatchObject({ epoch: 1, repositories: { web: ["read"] } });
  await checkListing();
  if (!active.ok) throw Error(active.reading.state);
  expect(active.session.grant).toMatchObject({ grantEpoch: 1, repositories: { web: ["read"] } });
  expect((await active.session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" })).ok).toBe(false);
  await place(null);
  await expect.poll(() => active.session.grant.repositories).toEqual({});
  await place(projectId);
  await expect.poll(() => active.session.grant.repositories).toEqual({ web: ["read"] });
  plane.publish({ members: [] });
  await expect.poll(enrolled).toBe(3);
  expect((await current())?.repositories).toEqual({});
  expect(await service.stop()).toBe(0);

  await checkListing();
  const previous = process.env.ZEROS_TEST_PREVIOUS_INVITE_HOST;
  if (previous) {
    const older = await start(previous);
    expect(await current()).toBeUndefined();
    expect((await connect()).ok).toBe(false);
    expect(await older.stop()).toBe(0);
  }
  plane.publish({ members: [member] });
  const restarted = await start();
  await expect.poll(enrolled).toBe(4);
  expect(await current()).toMatchObject({ epoch: 1, repositories: { web: ["read"] } });
  expect(await restarted.stop()).toBe(0);
  plane.reach(false);
  const offline = openHostProfile({ root: w.root });
  try { new HostDirectoryStore(offline.hostDb).saveAge({ ageMs: 900_001, at: Date.now() }); }
  finally { offline.release(); }
  const stale = await start();
  expect((await current())?.repositories).toEqual({});
  const errors: string[] = [];
  let printed = false;
  expect(await inviteRelayDevice(["--profile", w.root], {
    prompt: async () => "", err: line => errors.push(line), out: () => { printed = true; throw Error(); },
  })).toBe(1);
  expect(printed).toBe(false);
  expect(errors.join(" ")).toContain("hasn't reached Zeros for too long");
  expect(await stale.stop()).toBe(0);
  const unreadable = openHostProfile({ root: w.root });
  try { unreadable.hostDb.prepare("UPDATE host_directory SET document = '{}'").run(); }
  finally { unreadable.release(); }
  const waiting = await start();
  expect(await enrolled()).toBeNull();
  expect((await current())?.repositories).toEqual({});
  expect(await waiting.stop()).toBe(0);
  const released = openHostProfile({ root: w.root });
  try {
    const store = new HostDirectoryStore(released.hostDb);
    expect(() => released.hostDb.prepare("DELETE FROM host_directory").run()).toThrow(/End every device/);
    expect(store.release(Date.now())).toBe(1);
    expect(released.hostDb.prepare("SELECT 1 FROM host_controllers WHERE revoked_at IS NULL").get()).toBeUndefined();
    store.enroll({ machineId: randomUUID(), origin: plane.origin, trust: plane.trust, personalOwner: member.accountId }, Date.now());
  } finally { released.release(); }
  const personal = await start();
  expect((await current())?.revokedAt).toBeDefined();
  expect((await connect()).ok).toBe(false);
  expect(await personal.stop()).toBe(0);
}, 150_000);

it("retries registration on a 503 and a network error with the same ticket in the first start", async () => {
  const w = await setup();
  const fetch = globalThis.fetch;
  const tickets = new Set<string | null>();
  let attempts = 0;
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === w.origin + "/register") {
      tickets.add(new Headers(init?.headers).get("Authorization"));
      if (++attempts === 1) return new Response(null, { status: 503 });
      if (attempts === 2) throw new TypeError("fetch failed");
    }
    return fetch(url, init);
  });
  onTestFinished(() => { mock.mockRestore(); });
  const host = w.run([...w.base, "--preview", LEASE]);
  onTestFinished(async () => { await host.stop(); });
  await expect.poll(() => attempts, { timeout: 10_000 }).toBe(3);
  expect(tickets.size).toBe(1);
  await expect.poll(() => w.output.some(line => line.includes("online through Relay")), { timeout: 20_000 }).toBe(true);
  expect(await host.stop()).toBe(0);
}, 45_000);

it.each([false, true])("finishes an interrupted reservation on the next start without expiring the room (bound %s)", async bound => {
  const w = await setup(), args = [...w.base, "--preview", LEASE];
  const fetch = globalThis.fetch;
  let registrations = 0, reserves = 0, removals = 0;
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === w.origin + "/register" && ++registrations === 1) {
      if (bound) expect((await fetch(url, init)).status).toBe(201);
      return new Response(null, { status: 401 });
    }
    if (String(url) === w.origin + "/issuer/reserve" && ++reserves === 2 && !bound)
      return Response.json({ status: "conflict" });
    if (String(url) === w.origin + "/issuer/remove") removals++;
    return fetch(url, init);
  });
  onTestFinished(() => { mock.mockRestore(); });
  expect(await w.run(args).done).not.toBe(0);
  expect(registrations).toBe(1);
  const retry = w.run(args);
  onTestFinished(async () => { await retry.stop(); });
  const online = () => w.output.filter(line => line.includes("online through Relay")).length;
  const until = async (host: typeof retry, count: number) => Promise.race([
    host.done.then(() => "ended"),
    expect.poll(online, { timeout: 20_000 }).toBe(count).then(() => "online"),
  ]);
  expect(await until(retry, 1)).toBe("online");
  expect(w.errors.join(" ")).not.toContain("expired");
  expect(registrations).toBe(bound ? 1 : 2);
  if (bound) expect(removals).toBe(0);
  expect(await retry.stop()).toBe(0);
  const calls = w.calls.length;
  const next = w.run(w.base);
  onTestFinished(async () => { await next.stop(); });
  expect(await until(next, 2)).toBe("online");
  expect(w.calls.length).toBe(calls);
}, 65_000);

it("does not release an unconfirmed slot on an ambiguous room lookup or a different owner", async () => {
  const w = await setup(), args = [...w.base, "--preview", LEASE];
  const fetch = globalThis.fetch;
  let reserved = false, removals = 0;
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === w.origin + "/register") return new Response(null, { status: 403 });
    if (String(url) === w.origin + "/issuer/reserve") {
      if (reserved) return Response.json({ status: "conflict" });
      reserved = true;
    }
    if (String(url) === w.origin + "/issuer/remove") removals++;
    if (String(url) === w.origin + "/certificate") return new Response(null, { status: 410 });
    return fetch(url, init);
  });
  onTestFinished(() => { mock.mockRestore(); });
  expect(await w.run(args).done).not.toBe(0);
  expect(reserved).toBe(true);
  expect(await w.run(args).done).not.toBe(0);
  expect(removals).toBe(0);
  writeFileSync(join(w.root, "enrolled-account"), randomUUID());
  const calls = w.calls.length;
  expect(await w.run(args).done).not.toBe(0);
  expect(w.calls.slice(calls).filter(path => path.startsWith("/v1/remote-hosts/relay/"))).toEqual([]);
  expect(w.errors.join(" ")).not.toContain("expired");
}, 35_000);
