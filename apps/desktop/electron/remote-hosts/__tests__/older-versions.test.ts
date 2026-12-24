import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteCapability } from "@zeros/protocol/remote-host";
import { directorySigner } from "../../../../control-plane/src/remote-hosts/directory-signer";
import { loopbackDirectory } from "../../../src/engine/host/__tests__/directory-fixtures";
import { HostDirectoryStore } from "../../../src/engine/host/directory-store";
import { askDirectoryAt, DirectoryRequests } from "../../../src/engine/host/directory-requests";
import { openHostStateDb } from "../../../src/engine/host/host-db";
import { HostDirectory } from "../../../src/engine/host/host-directory";
import { HostRepositories } from "../../../src/engine/host/repositories";
import * as current from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { ConnectOptions } from "../controller";
import { APP_SESSION_CAPABILITIES } from "../service";
import * as app from "./controller-fixtures";
import { olderRelease } from "./older-release";

/** A checkout of the release to run beside this one. */
const checkout = process.env.ZEROS_TEST_OLDER_CHECKOUT;
const ALL: RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "run-agent", "terminal"];
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const folder = () => { const dir = current.tempDir(); cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

type App = Pick<typeof app, "testController" | "socketCarrier" | "pairWithHarness">;
type Host = Awaited<ReturnType<typeof current.startHarness>>;

/** Pairs, connects and works as a person does: the same steps, whichever side is older. */
async function pairAndConnect(of: App, host: Host, capabilities = ALL, announce?: ConnectOptions["announce"]) {
  const sent: Array<Record<string, unknown>> = [];
  const c = await of.testController(of.socketCarrier(() => host.socketPath, { dropNext: false }, { outbound(frame) { sent.push(frame); } }));
  cleanups.push(() => c.controller.shutdown());
  const paired = await of.pairWithHarness(host, c, { web: capabilities });
  const events: Array<Record<string, unknown>> = [];
  const outcome = await c.controller.connect(paired.hostId, { ...(announce && { announce }), onEvent: event => events.push(event as Record<string, unknown>) });
  return { c, sent, events, paired, outcome };
}
async function work(of: App, host: Host, announce?: ConnectOptions["announce"]) {
  const { c, sent, events, paired, outcome } = await pairAndConnect(of, host, ALL, announce);
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  const { session } = outcome, chatId = randomUUID();
  const must = async (call: Promise<{ ok: boolean; result?: unknown }>) => { const reply = await call; expect(reply).toMatchObject({ ok: true }); return reply.result as Record<string, string>; };
  const { workspaceId } = await must(session.operate("workspace.create", { kind: "repository", hostId: paired.hostId, repositoryId: "web" }));
  const at = { kind: "workspace" as const, hostId: paired.hostId, workspaceId: workspaceId! };
  await must(session.operate("chats.upsert", at, { chat: { chatId } }));
  const { turnId } = await must(session.operate("AGENT_PROMPT", at, { chatId, prompt: "fix it" }));
  host.port.text(turnId!, "on it");
  await vi.waitFor(() => expect(JSON.stringify(events)).toContain("on it"));
  await must(session.operate("AGENT_CANCEL", at, { chatId, turnId }));
  expect(await session.read("workspace.list")).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });
  expect(await session.read("messages.window", at, { chatId })).toMatchObject({ ok: true, result: { entries: expect.arrayContaining([expect.objectContaining({ kind: "user" })]) } });
  return { c, sent, paired };
}

/** This version's host, enrolled with nobody listed yet: its administrator has just switched people on. */
async function enrolled(of: { dir: string }) {
  const repo = folder(), machineId = randomUUID(), projectId = randomUUID();
  execFileSync("git", ["init", "-q", repo]);
  return current.startHarness(of.dir, { device: {}, sharedTurns: true, async directory(deps) {
    new HostRepositories(deps.db, { profileRoot: of.dir, desktopRoots: [] }).approve("web", repo);
    const plane = await loopbackDirectory({ ...deps.identity, hostKey: deps.signer.publicKey }, {
      revision: 1, maxAgeMs: 86_400_000, projects: [{ projectId, name: "Web" }], members: [],
      machine: { machineId, kind: "organization", ownerId: randomUUID(), trustedPeople: true, offlineHistory: "prohibited" },
    });
    cleanups.push(() => plane.close());
    new HostDirectoryStore(deps.db).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: null }, Date.now());
    const directory = HostDirectory.open({ ...deps, clock: { wall: Date.now, awake: () => performance.now() } })!;
    const requests = new DirectoryRequests(directory, askDirectoryAt(plane.origin), { timing: { look: 50, held: 50 } });
    requests.start();
    cleanups.push(() => requests.stop());
    await vi.waitFor(() => expect(directory.machine).not.toBeNull(), { timeout: 5_000 });
    return directory;
  } });
}
const stopping = (host: Host) => { cleanups.push(async () => { await host.transport.stop(); host.db.close(); }); return host; };

describe.runIf(checkout)("beside an older release", () => {
  it("its app works as before with this host while nobody enrolled it", async () => {
    const older = await olderRelease(checkout!);
    await work(older, stopping(await current.startHarness(folder(), { device: {}, sharedTurns: true })));
  }, 60_000);

  it.each(["capability-not-granted", "agent-unavailable"])("its app keeps the text and shows a refusal for %s", async code => {
    const older = await olderRelease(checkout!);
    const host = stopping(await current.startHarness(folder(), { device: {}, sharedTurns: true }));
    Object.assign(host.port, { requiresCommandAccess: true, agentAvailable: async () => code !== "agent-unavailable" });
    const caps = code === "agent-unavailable" ? ALL : ALL.filter(cap => cap !== "terminal");
    const { c, paired, outcome } = await pairAndConnect(older, host, caps);
    if (!outcome.ok) throw new Error("Connection failed");
    const { session } = outcome;
    const prompt = "keep this draft";
    let refusal: string | undefined;
    const flow = new older.RemoteCreateFlow({
      async operate(destination: Parameters<typeof session.operate>[1], name: string, params: object) {
        const reply = await session.operate(name, destination, params);
        if (name === "AGENT_PROMPT") refusal = reply.error?.code;
        return reply;
      },
    }, { hostId: paired.hostId, repositoryId: "web", chatId: randomUUID(), prompt });
    expect(await flow.run()).toMatchObject({ phase: "failed", input: { prompt }, steps: { prompt: { status: "failed" } } });
    expect(refusal).toBe(code);
    expect(c.controller.uncertainSends(paired.hostId)).toEqual([]);
    expect(host.port.starts).toBe(0);
    expect(host.db.prepare("SELECT count(*) FROM host_turn_payers").pluck().get()).toBe(0);
  }, 60_000);

  it("its app is told to update by an enrolled host, changes nothing there, and keeps its pairing", async () => {
    const older = await olderRelease(checkout!), host = stopping(await enrolled({ dir: folder() }));
    const { c, paired, outcome, events } = await pairAndConnect(older, host);
    expect(outcome).toEqual({ ok: false, reading: { state: "unreachable", cause: "update-required" } });
    expect(events).toEqual([]);
    expect(host.port.workspaces.size).toBe(0);
    expect(host.db.prepare("SELECT count(*) FROM remote_receipts").pluck().get()).toBe(0);
    expect(c.controller.paired().map(row => row.hostId)).toEqual([paired.hostId]);
  }, 60_000);

  it("its host serves this app as before, which sends it nothing new", async () => {
    const older = await olderRelease(checkout!);
    const host = await older.startHarness(folder(), { device: {} });
    const { sent } = await work(app, stopping(host), APP_SESSION_CAPABILITIES);
    const known = new Set(["read", "operate", "status", "answer", "resume", "snapshot", "pending", "introduce", "hello", "pair-request", "pair-confirm"]);
    expect(sent.map(frame => frame.type).filter(type => !known.has(String(type)))).toEqual([]);
    expect(JSON.stringify(sent)).not.toMatch(/"(?:workspace\.(?:access|share|reassign)|chats\.queue|AGENT_(?:UNQUEUE|RESUME_QUEUE)|intent)"/);
  }, 60_000);

  it("its engine refuses this version's database, enrolled or released, unchanged, and opens the copy kept before the upgrade", async () => {
    const older = await olderRelease(checkout!), dir = folder(), file = path.join(dir, "host.db");
    older.openHostStateDb(file, { bootId: randomUUID() }).close();
    const before = fs.readdirSync(dir);
    const upgraded = openHostStateDb(file, { bootId: randomUUID() });
    const store = new HostDirectoryStore(upgraded);
    upgraded.pragma("wal_checkpoint(TRUNCATE)");
    const refused = () => {
      const bytes = fs.readFileSync(file);
      expect(() => older.openHostStateDb(file, { bootId: randomUUID() })).toThrow(/newer than this engine supports/);
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    };
    store.enroll({ machineId: randomUUID(), origin: "http://127.0.0.1:1", trust: { sequence: 1, key: directorySigner([{ sequence: 1, secret: randomBytes(32) }]).publicKey }, personalOwner: null }, Date.now());
    upgraded.close();
    refused();
    const again = openHostStateDb(file, { bootId: randomUUID() });
    new HostDirectoryStore(again).release(Date.now());
    again.close();
    refused();
    const kept = fs.readdirSync(dir, { recursive: true }).map(String).filter(name => !before.includes(name) && /backup|\.bak/.test(name));
    expect(kept.length).toBeGreaterThan(0);
    const copy = path.join(folder(), "host.db");
    fs.copyFileSync(path.join(dir, kept.find(name => fs.statSync(path.join(dir, name)).isFile())!), copy);
    fs.chmodSync(copy, 0o600);
    older.openHostStateDb(copy, { bootId: randomUUID() }).close();
  }, 60_000);
});
