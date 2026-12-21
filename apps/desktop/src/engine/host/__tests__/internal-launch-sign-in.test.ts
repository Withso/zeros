import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, expect, vi } from "vitest";
import { REMOTE_PROTOCOL, type RemoteCapability } from "@zeros/protocol/remote-host";
import { REMOTE_DEVICE_KEY_VERSIONS, signRemoteAdmission, verifyRemoteWelcome, type RemoteIntroduction, type RemotePinnedHost } from "@zeros/protocol/remote-pairing";
import { Client, FULL } from "../../transport/__tests__/remote-host-fixtures";
import type { HostStatus } from "../admin-channel";
import { HostAgentInventory } from "../agent-inventory";
import { HOST_LINK_SIGN_INS } from "../agent-link-sign-in";
import { runHostAttach } from "../attach";
import { HostControllers } from "../controllers";
import { readHostDeviceKey } from "../device-key-store";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto } from "../device-keys";
import { ensureHostIdentity } from "../host-db";
import { runInternalHost } from "../internal-launch";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { cleanUpHostProcesses, createRequest, git, remoteRequest, tempDir } from "./host-process-fixtures";
import { itDirectHost } from "./profile-fixtures";

vi.mock("../agent-link-sign-in", () => ({ HOST_LINK_SIGN_INS: { codex: vi.fn() } }));

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUpHostProcesses();
});

function register(profile: string, repo: string) {
  const opened = openHostProfile({ root: profile });
  try {
    const identity = ensureHostIdentity(opened.hostDb);
    const pin = { ...identity, hostKey: readHostDeviceKey(opened.hostDb)! };
    const repositories = new HostRepositories(opened.hostDb, { profileRoot: profile, desktopRoots: opened.desktopRoots });
    repositories.approve("web", repo);
    const controllers = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id) });
    function device(web: RemoteCapability[]) {
      const { signer } = generateDeviceKey();
      const { controllerId } = controllers.register({ deviceKey: signer.publicKey, displayName: "Mac", repositories: { web } });
      return { signer, controllerId };
    }
    return { pin, owner: device([...FULL, "edit", "terminal"]), limited: device([...FULL, "edit"]) };
  } finally { opened.release(); }
}

async function attach(profile: string, pin: RemotePinnedHost, device: ReturnType<typeof register>["owner"]) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const client = Client.over(Duplex.from({ writable: stdin, readable: stdout }));
  const exit = runHostAttach(["--profile", profile], { stdin, stdout, stderr: { write: vi.fn() } });
  void exit.then(() => stdout.end());
  const intro: RemoteIntroduction = { type: "introduce", protocol: REMOTE_PROTOCOL, mode: "admit",
    versions: [...REMOTE_DEVICE_KEY_VERSIONS], nonce: newRemoteNonce() };
  client.send(intro);
  const signed = signRemoteAdmission(nodeRemoteCrypto, device.signer, intro, await client.waitFor(f => f.type === "challenge"), pin, device.controllerId);
  if (!signed.ok) throw new Error(signed.reason);
  client.send(signed.hello);
  const welcome = verifyRemoteWelcome(nodeRemoteCrypto, pin, signed.transcript, device.controllerId, await client.waitFor(f => f.type === "welcome"));
  if (!welcome.ok) throw new Error(welcome.reason);
  return { client, principal: welcome.principal };
}

itDirectHost("serves explicit provider sign-in over the protected SSH attachment only under the negotiated workspace grants", async () => {
  const root = tempDir("zsi-"), profile = join(root, "host"), repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "--allow-empty", "-qm", "initial");
  const phrase = randomUUID(), args = ["--profile", profile];
  const io = { out: vi.fn(), err: vi.fn() }, secret = async () => phrase;
  expect(await runInternalHost(["init", ...args], { io, secret })).toBe(0);
  const { pin, owner, limited } = register(profile, repo);
  const list = vi.spyOn(HostAgentInventory.prototype, "list").mockResolvedValue({ agents: [], checkedAt: Date.now() });
  const target = vi.spyOn(HostAgentInventory.prototype, "signInTarget").mockReturnValue({
    runtime: { provider: "codex", source: "installed", executable: join(root, "codex"), sha256: "a".repeat(64), version: "0.175.0" },
    path: "/usr/bin:/bin", homes: { HOME: root },
  });
  let finish!: () => void;
  const ended = new Promise<{ failure: null }>(resolve => { finish = () => resolve({ failure: null }); });
  const cancel = vi.fn(finish);
  const login = vi.mocked(HOST_LINK_SIGN_INS.codex).mockReturnValue({ link: Promise.resolve(null), ended, stop: cancel });
  let stop!: () => void, ready!: (status: HostStatus) => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  const started = new Promise<HostStatus>(resolve => { ready = resolve; });
  const exit = runInternalHost(["start", ...args], { io, secret, onReady: ready, untilStopped: () => stopped });
  try {
    await Promise.race([started, exit.then(code => { throw new Error("Host exited " + code); })]);
    const a = await attach(profile, pin, owner), b = await attach(profile, pin, limited);
    const created = await a.client.call("operate", createRequest(a.principal, randomUUID()), 10_000);
    expect(created).toMatchObject({ ok: true });
    const { workspaceId } = created.result as { workspaceId: string };
    const destination = { kind: "workspace", hostId: pin.hostId, workspaceId } as const;
    const request = (who: typeof a, hostId = pin.hostId) => who.client.call("operate",
      remoteRequest(who.principal, "AGENT_SIGN_IN_LINK", { ...destination, hostId }, { provider: "codex" }));
    expect(await request(a)).toMatchObject({ ok: false, reason: "not-available" });
    for (const { client, principal } of [a, b]) {
      expect(await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce: ["agent-sessions"] } } }))
        .toMatchObject({ ok: true, result: { accepted: ["agent-sessions"] } });
    }
    expect(await request(b)).toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect(await request(a, randomUUID())).toMatchObject({ ok: false, reason: "wrong-host" });
    expect(await a.client.call("operate", remoteRequest(a.principal, "PTY_CREATE", destination, { cols: 80, rows: 24 })))
      .toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    expect(target).not.toHaveBeenCalled();
    expect(await a.client.call("read", { request: { principal: a.principal, operation: "agents.list", params: {} } })).toMatchObject({ ok: true });
    expect(login).not.toHaveBeenCalled();
    const startedLogin = await request(a);
    expect(startedLogin).toEqual({ ok: true, result: { signInId: expect.any(String), expiresAt: expect.any(Number) } });
    expect(login).toHaveBeenCalledOnce();
    expect(target.mock.instances[0]).toBe(list.mock.instances[0]);
    expect(await a.client.call("operate", remoteRequest(a.principal, "AGENT_SIGN_IN", destination,
      { provider: "codex", cols: 80, rows: 24 }))).toMatchObject({ ok: false, error: { code: "sign-in-busy" } });
    const { signInId } = startedLogin.result as { signInId: string };
    expect(await b.client.call("operate", remoteRequest(b.principal, "AGENT_SIGN_IN_CANCEL", destination, { signInId })))
      .toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect(cancel).not.toHaveBeenCalled();
    expect(await a.client.call("operate", remoteRequest(a.principal, "AGENT_SIGN_IN_CANCEL", destination, { signInId })))
      .toMatchObject({ ok: true, result: { cancelled: true } });
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    stop();
    expect(await exit).toBe(0);
  }
}, 30_000);
