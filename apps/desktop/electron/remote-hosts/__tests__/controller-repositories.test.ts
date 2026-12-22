// The controller against a real `zeros host start`, from an empty host to a
// workspace: only the carrier is a fixture (the SSH leg has its own tests).

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { runHostCli } from "../../../src/engine/host/cli";
import { cleanUpHostProcesses, git, gitWorktrees, markFixtureProfile, stopAfterTest, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { gitServer } from "../../../src/engine/host/__tests__/git-http-fixture";
import { describeDirectHost } from "../../../src/engine/host/__tests__/profile-fixtures";
import { type CarrierScript, SSH, SSH_PIN, socketCarrier, testController } from "./controller-fixtures";
import { reviewOnHost, startServedHost, waitConfirmed } from "./journey";

const FLAG = "ZEROS_HOST_DEVICE_ADMISSION";
const flag = process.env[FLAG];
const PREPARED = ["read", "create-workspace"];

afterEach(async () => {
  await cleanUpHostProcesses();
  if (flag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = flag;
});

async function emptyHost(script?: CarrierScript) {
  process.env[FLAG] = "1";
  const t = tempDir("zctl-prep-");
  const profile = markFixtureProfile(path.join(t, "p"));
  const folder = path.join(t, "code"), remotes = path.join(t, "remotes"), seed = path.join(t, "seed");
  for (const at of [folder, remotes, seed]) fs.mkdirSync(at);
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "x\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "x");
  git(t, "clone", "-q", "--bare", seed, path.join(remotes, "web.git"));
  const host = await startServedHost(profile);
  stopAfterTest(async () => { await host.end(); });
  const cli = (...args: string[]) => runHostCli([...args, "--profile", profile], { io: { out: () => undefined, err: () => undefined } });
  const c = await testController(socketCarrier(() => host.status.controllerSocket!, undefined, script), { timeoutMs: 2_000 });
  /** Pairs, with the owner typing the code and then these answers at the host. */
  const pair = async (answers: string[]) => {
    let code = "";
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async view => { code = view.code; return true; } });
    await waitConfirmed(profile);
    expect(await reviewOnHost(profile, [code, ...answers])).toBe(0);
    const paired = await pairing;
    if (!paired.ok) throw new Error(paired.reason);
    return paired.host;
  };
  const connect = async (hostId: string, announce: Parameters<typeof c.controller.connect>[1] = { announce: ["repository-preparation"] }) => {
    const connected = await c.controller.connect(hostId, announce);
    if (!connected.ok) throw new Error(connected.reading.state);
    return connected.session;
  };
  return { t, profile, folder, remotes, cli, c, pair, connect };
}

describeDirectHost("starting work on an empty host", () => {
  it("pairs with only the permission, brings a repository and works in it without reconnecting", async () => {
    const w = await emptyHost();
    expect(await w.cli("preparation", "folder", w.folder)).toBe(0);
    const source = pathToFileURL(path.join(w.remotes, "web.git")).href;
    const { hostId } = await w.pair([pathToFileURL(w.remotes).href, PREPARED.join(" "), "yes"]);
    expect(w.c.store.get(hostId)?.grant).toEqual({ grantEpoch: 1, repositories: {} });

    const session = await w.connect(hostId);
    const host = { kind: "host" as const, hostId };
    expect(await session.operate("repository.prepare", { kind: "repository", hostId, repositoryId: "web" }, { source })).toMatchObject({ ok: false, reason: "invalid-request" });
    const prepared = await session.operate("repository.prepare", host, { source });
    expect(prepared).toMatchObject({ ok: true, result: { state: "ready", origin: "cloned", capabilities: PREPARED } });
    const { repositoryId } = prepared.result as { repositoryId: string };
    // The grant this connection was admitted under named none of it.
    expect(session.grant.repositories).toEqual({ [repositoryId]: PREPARED });
    expect(w.c.store.get(hostId)?.grant).toEqual({ grantEpoch: 1, repositories: { [repositoryId]: PREPARED } });
    expect(await session.operate("workspace.create", { kind: "repository", hostId, repositoryId }, {})).toMatchObject({ ok: true });
    expect(gitWorktrees(path.join(w.folder, repositoryId))).toHaveLength(1);
    const copy = await session.operate("repository.prepare", host, { source, cloneAgain: true });
    expect(copy).toMatchObject({ ok: true, result: { state: "ready", origin: "cloned" } });
    const second = (copy.result as { repositoryId: string }).repositoryId;
    expect(second).not.toBe(repositoryId);
    const both = { [repositoryId]: PREPARED, [second]: PREPARED };
    expect(session.grant.repositories).toEqual(both);
    session.close();
    await session.ended;
    expect((await w.connect(hostId)).grant).toEqual({ grantEpoch: 1, repositories: both });
  }, 60_000);

  it("never accepts an existing checkout in reply to a request for a new one", async () => {
    const w = await emptyHost({ inbound: frame => {
      const reply = frame.result as { result?: { origin?: string } } | undefined;
      if (reply?.result?.origin !== "cloned") return "pass";
      return [{ ...frame, result: { ...reply, result: { ...reply.result, origin: "existing" } } }];
    } });
    expect(await w.cli("preparation", "folder", w.folder)).toBe(0);
    const { hostId } = await w.pair([pathToFileURL(w.remotes).href, PREPARED.join(" "), "yes"]);
    const session = await w.connect(hostId);
    const source = pathToFileURL(path.join(w.remotes, "web.git")).href;
    expect(await session.operate("repository.prepare", { kind: "host", hostId }, { source, cloneAgain: true }))
      .toMatchObject({ ok: false, reason: "uncertain" });
    expect(w.c.store.get(hostId)?.grant.repositories).toEqual({});
  }, 60_000);

  it("gains and loses access on the connection it has, as its owner changes the permission", async () => {
    const w = await emptyHost();
    const local = path.join(w.t, "local");
    git(w.t, "clone", "-q", path.join(w.remotes, "web.git"), local);
    expect(await w.cli("repositories", "approve", "local", local)).toBe(0);
    const host = await w.pair(["read create-workspace", "yes"]);
    expect(await w.cli("preparation", "folder", w.folder)).toBe(0);
    const source = pathToFileURL(path.join(w.remotes, "web.git")).href;
    let told = 0;
    const session = await w.connect(host.hostId, { announce: ["repository-preparation", "grant-updates"], onGrant: () => { told += 1; } });
    const at = { kind: "host" as const, hostId: host.hostId };
    const allow = (...sources: string[]) => w.cli("preparation", "allow", host.controllerId, ...sources.flatMap(value => ["--source", value]), "--grant", PREPARED.join(","));
    expect(await session.operate("repository.prepare", at, { source })).toEqual({ ok: false, reason: "not-available" });
    expect(await allow(source)).toBe(0);
    // The granted copy has the same origin, so the device is offered that and brings nothing.
    await expect.poll(async () => (await session.operate("repository.prepare", at, { source })).result).toMatchObject({ repositoryId: "local", origin: "existing" });
    git(local, "remote", "remove", "origin");
    const brought = await session.operate("repository.prepare", at, { source });
    const { repositoryId } = brought.result as { repositoryId: string };
    const create = () => session.operate("workspace.create", { kind: "repository", hostId: host.hostId, repositoryId }, {});
    expect(await create()).toMatchObject({ ok: true });
    expect(await allow(source, "https://git.example")).toBe(0);
    expect(await create()).toMatchObject({ ok: true });
    expect(await w.cli("preparation", "withdraw", host.controllerId)).toBe(0);
    await expect.poll(() => session.grant.repositories).toEqual({ local: PREPARED });
    expect(w.c.store.get(host.hostId)?.grant).toEqual({ grantEpoch: 1, repositories: { local: PREPARED } });
    expect(told).toBeGreaterThan(0);
    expect(await create()).toEqual({ ok: false, reason: "repository-not-granted" });
    expect(await session.operate("repository.prepare", at, { source })).toEqual({ ok: false, reason: "not-available" });
    expect(await session.operate("workspace.create", { kind: "repository", hostId: host.hostId, repositoryId: "local" }, {})).toMatchObject({ ok: true });
    expect(session.closed).toBe(false);
  }, 60_000);

  it("learns a clone it stopped waiting for from its status, and cancels one still running", async () => {
    const w = await emptyHost();
    const server = await gitServer(w.remotes);
    stopAfterTest(() => server.close());
    expect(await w.cli("preparation", "folder", w.folder)).toBe(0);
    const { hostId } = await w.pair([server.url, PREPARED.join(" "), "yes"]);
    const session = await w.connect(hostId);
    const host = { kind: "host" as const, hostId };
    const start = async () => {
      const gate = server.hold();
      const waiting = await session.operate("repository.prepare", host, { source: `${server.url}/web` });
      expect(waiting).toMatchObject({ ok: false, reason: "uncertain", operationId: expect.any(String) });
      return { gate, operationId: waiting.operationId! };
    };
    const cancelled = await start();
    expect(await session.statusOf(cancelled.operationId)).toEqual({ ok: true, result: { state: "accepted" } });
    expect(await session.operate("repository.cancelPrepare", host, { operationId: cancelled.operationId })).toMatchObject({ ok: true, result: { cancelled: true } });
    await expect.poll(() => session.statusOf(cancelled.operationId)).toMatchObject({ ok: true, result: { state: "failed", error: { code: "repository-prepare-cancelled" } } });
    expect(fs.readdirSync(w.folder)).toEqual([]);

    const kept = await start();
    kept.gate.release();
    await expect.poll(async () => ((await session.statusOf(kept.operationId)).result as { state?: string } | undefined)?.state, { timeout: 10_000 }).toBe("succeeded");
    const [repositoryId] = fs.readdirSync(w.folder);
    expect(session.grant.repositories).toEqual({ [repositoryId!]: PREPARED });
  }, 60_000);

  it("sends nothing unless the host accepted it on this connection", async () => {
    const w = await emptyHost();
    expect(await w.cli("preparation", "folder", w.folder)).toBe(0);
    const paired = await w.pair([pathToFileURL(w.remotes).href, PREPARED.join(" "), "yes"]);
    const source = pathToFileURL(path.join(w.remotes, "web.git")).href;
    const quiet = await w.connect(paired.hostId, {});
    expect(await quiet.operate("repository.prepare", { kind: "host", hostId: paired.hostId }, { source })).toEqual({ ok: false, reason: "not-available" });
    quiet.close();
    await quiet.ended;
    expect(await w.cli("preparation", "folder", "--none")).toBe(0);
    const unoffered = await w.connect(paired.hostId);
    expect(await unoffered.operate("repository.prepare", { kind: "host", hostId: paired.hostId }, { source })).toEqual({ ok: false, reason: "not-available" });
    expect(w.c.controller.uncertainSends(paired.hostId)).toEqual([]);
  }, 60_000);
});
