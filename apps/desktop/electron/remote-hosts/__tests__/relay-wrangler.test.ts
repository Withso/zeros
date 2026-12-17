// Run explicitly with ZEROS_TEST_LOCAL_WRANGLER=1. The normal suite uses
// in-process workerd and does not require the web app's Wrangler install.
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { rateLimits } from "../../../../../apps/relay/src/meter";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { localWrangler } from "../../../../../apps/relay/test/wrangler";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { cleanUpHostProcesses, gitWorktrees, provisioned } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { HOST_DEVICE_ADMISSION_FLAG, hostServeSteps, resolveHostAdmission, serveHost } from "../../../src/engine/host/serve";
import { FIXTURE_EDIT_CONTENT } from "../../../src/engine/host/fixture-provider";
import { RelayIngress } from "../../../src/engine/transport/relay-ingress";
import { RemoteHostController, type RemoteHostEventView } from "../controller";
import { DevControllerRelay } from "../controller-relay";
import { registerDevRoom, RelayConnector } from "../relay-connector";
import { testController } from "./controller-fixtures";

it.runIf(process.env.ZEROS_TEST_LOCAL_WRANGLER === "1")("runs the two-device journey through local Wrangler with the real engine", async () => {
  const roomKey = generateDeviceKey().signer;
  const roomId = randomToken(16);
  const invitationKey = randomBytes(32);
  const worker = await localWrangler(roomId, roomKey.publicKey);
  let stop: (() => Promise<void>) | undefined;
  let cleanup: (() => void) | undefined;
  try {
    const seed = provisioned({ automation: true, origin: "https://unreachable.invalid/web.git" });
    const { hostId } = seed.identity;
    async function start(first: boolean) {
      let ingress!: RelayIngress;
      const token = randomToken(32);
      const host = await serveHost(hostServeSteps({
        root: seed.profile,
        deviceAdmission(state, db) {
          const admission = resolveHostAdmission(db, state, { [HOST_DEVICE_ADMISSION_FLAG]: "1" });
          if (!admission) throw new Error("missing fixture");
          return { ...admission, relay(controllers) {
            return ingress = new RelayIngress({
              enabled: true, token, roomId, roomKey: roomKey.publicKey, db, controllers, invitationKey,
            });
          } };
        },
      }));
      const abort = new AbortController();
      const run: { connector?: RelayConnector } = {};
      stop = async () => {
        abort.abort();
        await run.connector?.ended;
        await host.stop();
        stop = undefined;
      };
      const options = { enabled: true, roomId, roomKey, token, slot: worker.slot, port: worker.port,
        runtimeDir: host.profile.layout.runtimeDir, signal: abort.signal };
      if (first) await registerDevRoom(options, worker.ticket);
      run.connector = await RelayConnector.connect(options);
      const cert = await ingress.publish();
      return { host, cert, authority: ingress.authority };
    }
    const open = () => { throw new Error("unexpected SSH"); };
    const c = await testController(open);
    const relay = new DevControllerRelay({ enabled: true, port: worker.port, keys: c.keys, store: c.store, sealing: c.sealing });
    const controller = new RemoteHostController({ ...c, relay, open });
    cleanup = () => {
      controller.shutdown();
      rmSync(c.dir, { recursive: true, force: true });
    };
    let server = await start(true);
    async function pair(edit: boolean) {
      const { authority, cert } = server;
      const invitation = await authority.invite(cert);
      let code = "";
      const result = controller.pairRelay({
        invitation, source: "copied-text", label: "Host", controllerName: "Controller",
        confirmCode: async view => { code = view.code; return true; },
      });
      await expect.poll(() => authority.review(), { timeout: 5000 }).toMatchObject({ confirmed: true });
      const offer = authority.review();
      if (offer?.state !== "connected") throw new Error("missing offer");
      authority.approve(offer.pairingId, code, { repositories: {
        web: edit ? ["read", "create-workspace", "run-agent", "edit"] : ["read", "run-agent"],
      } });
      expect((await result).ok).toBe(true);
    }
    const events: RemoteHostEventView[] = [];
    async function connect() {
      const result = await controller.connect(hostId, { onEvent: event => events.push(event) });
      if (!result.ok) throw new Error(JSON.stringify(result.reading));
      return result.session;
    }
    await pair(true);
    const session = await connect();
    const created = await session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" });
    expect(created.ok).toBe(true);
    const { workspaceId } = created.result as { workspaceId: string };
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const chatId = randomUUID();
    expect((await session.operate("chats.upsert", dest, { chat: { chatId } })).ok).toBe(true);
    expect((await session.operate("AGENT_PROMPT", dest, { chatId, prompt: "Edit the test file" })).ok).toBe(true);
    await expect.poll(() => events.some(e => e.kind === "permission")).toBe(true);
    const prompt = events.find(e => e.kind === "permission")!;
    expect((await session.answer({
      destination: { hostId, workspaceId }, kind: prompt.kind, turnId: prompt.turnId,
      requestId: prompt.requestId, resolverEpoch: prompt.resolverEpoch,
    }, { decision: "allow" })).ok).toBe(true);
    await expect.poll(() => events.some(e => e.kind === "done")).toBe(true);
    const [worktree] = gitWorktrees(seed.repo);
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe(FIXTURE_EDIT_CONTENT);
    for (const file of [".env", "SETUP_RAN"]) expect(existsSync(join(worktree, file))).toBe(false);
    expect(await session.read("git.diff", dest)).toMatchObject({ ok: true, result: { files: [{ path: "README.md" }] } });
    session.close();
    await session.ended;
    const replay = await connect();
    expect(replay.mode).toBe("replayed");
    await stop!();
    await replay.ended;
    const firstCertificate = server.cert;
    server = await start(false);
    expect(server.cert.generation).toBeGreaterThan(firstCertificate.generation);
    expect(server.cert.relayKey).not.toBe(firstCertificate.relayKey);
    const fresh = await connect();
    expect(fresh.mode).toBe("resynced");
    const window = await fresh.read("messages.window", dest, { chatId });
    expect(window.ok).toBe(true);
    expect((window.result as { entries: { kind: string }[] }).entries.filter(e => e.kind === "done")).toHaveLength(1);
    expect(gitWorktrees(seed.repo)).toEqual([worktree]);
    server.host.services.controllers.revoke(fresh.principal.controllerId);
    expect(await fresh.ended).toMatchObject({ state: "access-revoked" });
    controller.forget(hostId);
    // A human takes time to re-enroll. Allow a full control bucket to refill
    // between ceremonies without weakening the real room limits.
    await delay(1000 * rateLimits.control.burst / rateLimits.control.messages);
    await pair(false);
    const restricted = await connect();
    expect(restricted.principal.controllerId).not.toBe(fresh.principal.controllerId);
    events.length = 0;
    expect((await restricted.operate("AGENT_PROMPT", dest, { chatId, prompt: "Try again" })).ok).toBe(true);
    await expect.poll(() => events.some(e => e.kind === "done")).toBe(true);
    expect(events.map(e => e.kind)).toContain("refused");
    expect(events.map(e => e.kind)).not.toContain("permission");
    controller.forget(hostId);
    expect(controller.paired()).toEqual([]);
  } finally {
    try {
      cleanup?.();
      await stop?.();
    } finally {
      await worker.close();
      await cleanUpHostProcesses();
    }
  }
}, 60_000);
