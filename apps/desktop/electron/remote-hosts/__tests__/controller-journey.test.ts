import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE_EDIT_CONTENT } from "../../../src/engine/host/fixture-provider";
import { cleanUpHostProcesses, gitWorktrees, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import type { OpenCarrier, RemoteHostSession } from "../controller";
import { openSshCarrier } from "../ssh-carrier";
import { profileText, SSH, SSH_PIN, testController } from "./controller-fixtures";
import { relayingSsh } from "./fake-ssh";
import { reviewOnHost, startServedHost, waitConfirmed } from "./journey";

const FLAG = "ZEROS_HOST_DEVICE_ADMISSION";
const saved = process.env[FLAG];
const ends: Array<() => Promise<unknown>> = [];
const sessions: RemoteHostSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const end of ends.splice(0)) await end();
  await cleanUpHostProcesses();
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

const SLOW = 20_000;

async function eventually<T>(read: () => T | undefined, timeoutMs = SLOW): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Timed out.");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe("the controller client through the SSH carrier (fake-ssh relay to a served host)", () => {
  it("pairs with the owner's approval on the host, works, replays on the same boot, reads Host not running, and resyncs after a restart", async () => {
    process.env[FLAG] = "1";
    const host = provisioned();
    const served = await startServedHost(host.profile);
    ends.push(served.end);
    const dir = tempDir("zcj-");
    const relay = relayingSsh(dir, host.profile, { askedProfile: path.join(dir, "not-this-profile") });
    const controllerDir = path.join(dir, "controller");
    fs.mkdirSync(controllerDir, { mode: 0o700 });
    let sshRuns = "";
    const open: OpenCarrier = target => openSshCarrier(target, { sshPath: relay.path, agentSocket: null, sessionDirectory: sshRuns });
    const c = await testController(open, { dir: controllerDir, timeoutMs: SLOW });
    sshRuns = c.profile.sshRuns;

    let code = "";
    const waiting: string[] = [];
    const pairing = c.controller.pair({
      ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac",
      confirmCode: async view => {
        code = view.code;
        return true;
      },
      onWaiting: view => waiting.push(view.hostId),
    });
    await waitConfirmed(host.profile);
    expect(await reviewOnHost(host.profile, [code, "read create-workspace run-agent edit", "yes"])).toBe(0);
    const paired = await pairing;
    if (!paired.ok) throw new Error(paired.reason);
    expect(waiting).toEqual([host.identity.hostId]);
    expect(paired.host.grant.repositories).toEqual({ web: ["read", "create-workspace", "run-agent", "edit"] });
    // Each ssh run's private known_hosts folder is gone once ssh exits.
    expect(fs.readdirSync(c.profile.sshRuns)).toEqual([]);

    const seen: Array<Record<string, unknown>> = [];
    const connect = async () => {
      const outcome = await c.controller.connect(host.identity.hostId, { onEvent: event => seen.push(event as Record<string, unknown>) });
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.reading));
      sessions.push(outcome.session);
      return outcome.session;
    };
    const a = await connect();
    expect(a.mode).toBe("resynced");
    const repo = { kind: "repository" as const, hostId: host.identity.hostId, repositoryId: "web" };
    const created = await a.operate("workspace.create", repo, {});
    expect(created.ok).toBe(true);
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    const inWorkspace = { kind: "workspace" as const, hostId: host.identity.hostId, workspaceId };
    const chatId = randomUUID();
    expect((await a.operate("chats.upsert", inWorkspace, { chat: { chatId } })).ok).toBe(true);
    const prompt = await a.operate("AGENT_PROMPT", inWorkspace, { chatId, prompt: "fix it" });
    const turnId = (prompt.result as { turnId: string }).turnId;
    const permission = await eventually(() => seen.find(event => event.kind === "permission")) as { requestId: string; resolverEpoch: number };
    expect(await a.answer(
      { destination: { hostId: host.identity.hostId, workspaceId }, requestId: permission.requestId, resolverEpoch: permission.resolverEpoch, turnId, kind: "permission" },
      { decision: "allow" },
    )).toEqual({ ok: true, result: { answered: true } });
    await eventually(() => seen.find(event => event.kind === "done"));
    const worktrees = gitWorktrees(host.repo);
    expect(fs.readFileSync(path.join(worktrees[0]!, "README.md"), "utf8")).toBe(FIXTURE_EDIT_CONTENT);
    const diff = await a.read("git.diff", inWorkspace);
    expect(diff).toMatchObject({ ok: true, result: { files: [{ path: "README.md", additions: 1, deletions: 1 }] } });
    a.close();
    expect(await a.ended).toMatchObject({ state: "unreachable" });

    // Same boot: the controller's in-memory cursor resumes.
    const b = await connect();
    expect(b.mode).toBe("replayed");
    b.close();
    await b.ended;
    // Nothing the host sent is in the controller profile.
    const kept = profileText(controllerDir);
    for (const content of [workspaceId, chatId, "fix it", FIXTURE_EDIT_CONTENT.trim()]) expect(kept).not.toContain(content);

    await served.end();
    expect(await c.controller.connect(host.identity.hostId)).toEqual({ ok: false, reading: { state: "host-not-running" } });
    expect(c.controller.status(host.identity.hostId).reading).toEqual({ state: "host-not-running" });

    // A new boot: the old cursor no longer names these events, so it resyncs from the host's snapshot.
    const restarted = await startServedHost(host.profile);
    ends.push(restarted.end);
    const d = await connect();
    expect(d.mode).toBe("resynced");
    const snapshot = d.snapshot as { workspaces: Array<{ workspaceId: string }>; transcripts: Array<{ chatId: string; entries: Array<{ kind: string }> }> };
    expect(snapshot.workspaces.map(workspace => workspace.workspaceId)).toEqual([workspaceId]);
    expect(snapshot.transcripts.find(entry => entry.chatId === chatId)?.entries.at(-1)).toMatchObject({ kind: "done" });
    d.close();
    await d.ended;
  }, 120_000);
});
