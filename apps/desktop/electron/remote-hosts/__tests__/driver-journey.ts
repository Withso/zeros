// The whole gate 2 journey through the controller test driver, as the owner
// runs it from a terminal: init, pair (the owner types the code on the host
// and approves), then one long-lived `connect` that creates a workspace and a
// chat, sends a prompt, answers its permission, reads the diff, disconnects
// and reconnects. Shared by the fake-ssh relay test and the loopback sshd
// test, so both prove the same thing over different carriers.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect } from "vitest";
import { FIXTURE_EDIT_CONTENT } from "../../../src/engine/host/fixture-provider";
import { gitWorktrees, tempDir, type ProvisionedHost } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { controllerProfile } from "../controller-identity";
import { DRIVER_EXIT, runRemoteDriver, type DriverDeps } from "../driver/driver";
import { fileSealing } from "../driver/sealing";
import { PairedHostStore } from "../paired-hosts";
import { UncertainSendStore } from "../uncertain-sends";
import type { SshHostPin } from "../ssh-carrier";
import { profileText } from "./controller-fixtures";
import { reviewOnHost, waitConfirmed } from "./journey";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import { hostProfileLayout } from "../../../src/engine/host/profile";
import { lossyConnections } from "./lossy-connection";

const SLOW = 20_000;

/** A terminal the test types into: every JSON line out is kept, input lines wait until typed. */
export class ScriptedTerminal {
  readonly out: Array<Record<string, unknown>> = [];
  readonly err: string[] = [];
  private readonly queued: Array<string | null> = [];
  private waiting: ((line: string | null) => void) | null = null;

  readonly io: DriverDeps["io"] = {
    out: value => this.out.push(value),
    err: line => this.err.push(line),
    line: () => {
      if (this.queued.length) return Promise.resolve(this.queued.shift()!);
      return new Promise(resolve => (this.waiting = resolve));
    },
  };

  type(line: string | null): void {
    const waiting = this.waiting;
    if (waiting) {
      this.waiting = null;
      waiting(line);
    } else {
      this.queued.push(line);
    }
  }

  async waitFor(match: (value: Record<string, unknown>) => boolean, what: string, from = 0): Promise<Record<string, unknown>> {
    const deadline = Date.now() + SLOW;
    for (;;) {
      const found = this.out.slice(from).find(match);
      if (found) return found;
      // Only the output's types: a full line can hold the pairing comparison code.
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; output: ${this.out.map(value => String(value.type)).join(", ")}; ${this.err.join("\n")}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  private ids = 0;
  /** Types one connect command and waits for its response. */
  async command(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = (this.ids += 1);
    const from = this.out.length;
    this.type(JSON.stringify({ id, ...command }));
    return this.waitFor(value => value.type === "response" && value.id === id, `response ${id} (${String(command.op)})`, from);
  }
}

export interface DriverJourneyInput {
  host: ProvisionedHost;
  /** The driver's environment: ZEROS_REMOTE_DRIVER and ZEROS_REMOTE_LIVE_ADMISSION, both "1". */
  env: Record<string, string | undefined>;
  ssh: NonNullable<DriverDeps["ssh"]>;
  target: { user: string; host: string; port: number };
  /** The dedicated controller identity's .pub file; its private half is in the agent the carrier uses. */
  identityFile: string;
  /** The host's SSH key, as the owner verified it. */
  hostKey: SshHostPin;
  /** Real OpenSSH only: `scan` must find exactly this key through the system's ssh-keyscan first. */
  scan?: true;
  /** Real OpenSSH only: gives the server a new host key; the returned function puts the original back. */
  changeHostKey?: () => Promise<() => Promise<void>>;
}

const isCreate = (frame: Record<string, unknown>) => frame.type === "operate" && (frame.request as { operation?: unknown } | undefined)?.operation === "workspace.create";

/** A driver profile for this journey's host: made, scanned (real OpenSSH only) and paired with the owner's approval on the host. */
export async function initAndPair(input: DriverJourneyInput, extra: Partial<DriverDeps> = {}) {
  const profile = path.join(tempDir("zrdj-"), "driver profile");
  // The file key is plain Node file and AES code: named "linux" here so the journey runs on a developer's Mac too.
  const deps = (terminal: ScriptedTerminal): DriverDeps => ({
    io: terminal.io, env: input.env, ssh: input.ssh, timeoutMs: SLOW, platform: "linux",
    checks: { env: input.env, desktop: { profileRoots: [], appData: "/nonexistent-app-data" } }, ...extra,
  });
  const run = (argv: string[], terminal = new ScriptedTerminal()) => ({ terminal, exit: runRemoteDriver([...argv, "--profile", profile], deps(terminal)) });

  const init = run(["init", "--sealer", "file"]);
  expect(await init.exit).toBe(DRIVER_EXIT.ok);

  if (input.scan) {
    const scanned = run(["scan", "--host", input.target.host, "--port", String(input.target.port)]);
    expect(await scanned.exit).toBe(DRIVER_EXIT.ok);
    const keys = (scanned.terminal.out[0] as { keys: Array<{ algorithm: string; key: string }> }).keys;
    expect(keys.filter(key => key.algorithm === input.hostKey.algorithm).map(key => key.key)).toEqual([input.hostKey.key]);
  }

  // Pair: the driver shows the code, the owner types yes, then types the same code on the host and approves.
  const pairing = run([
    "pair", "--user", input.target.user, "--host", input.target.host, "--port", String(input.target.port),
    "--identity", input.identityFile, "--host-key", `${input.hostKey.algorithm} ${input.hostKey.key}`, "--name", "Driver Mac",
  ]);
  const code = String((await pairing.terminal.waitFor(value => value.type === "code", "the code")).code);
  await pairing.terminal.waitFor(value => value.type === "confirm", "the confirm prompt");
  pairing.terminal.type("yes");
  await waitConfirmed(input.host.profile);
  expect(await reviewOnHost(input.host.profile, [code, "read create-workspace run-agent edit", "yes"])).toBe(0);
  const pairExit = await pairing.exit;
  expect(pairExit, String(pairing.terminal.out.find(value => value.reason)?.reason)).toBe(DRIVER_EXIT.ok);
  const paired = pairing.terminal.out.find(value => value.type === "paired") as { host: { hostId: string; grant: { repositories: Record<string, string[]> } }; readScope: string };
  expect(paired.host.grant.repositories).toEqual({ web: ["read", "create-workspace", "run-agent", "edit"] });
  // Beside the capabilities, what Read covers.
  expect(paired.readScope).toBe(
    "Read access includes all existing and future remote workspaces, tracked files, Git history, conversations and diffs in this repository, including those created by other paired devices.",
  );
  const hostId = paired.host.hostId;
  expect(hostId).toBe(input.host.identity.hostId);
  return { profile, hostId, run };
}

export async function runDriverJourney(input: DriverJourneyInput) {
  const lossy = lossyConnections();
  const { profile, hostId, run } = await initAndPair(input, { connection: lossy.wrap });

  // One connection that stays up: every command is a JSON line, every reply carries its id.
  const session = run(["connect", hostId]);
  const t = session.terminal;
  expect(await t.waitFor(value => value.type === "connected", "the connection")).toMatchObject({ mode: "resynced", agentSessions: true });
  const created = await t.command({ op: "operate", operation: "workspace.create", destination: { repository: "web" }, params: {} });
  expect(created).toMatchObject({ ok: true, result: { workspaceId: expect.any(String) } });
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  const chatId = randomUUID();
  expect(await t.command({ op: "operate", operation: "chats.upsert", destination: { workspace: workspaceId }, params: { chat: { chatId } } }))
    .toMatchObject({ ok: true });
  const prompted = await t.command({ op: "operate", operation: "AGENT_PROMPT", destination: { workspace: workspaceId }, params: { chatId, prompt: "fix it" } });
  expect(prompted).toMatchObject({ ok: true, result: { turnId: expect.any(String) }, operationId: expect.any(String) });
  const permission = (await t.waitFor(value => value.type === "event" && (value.event as { kind: string }).kind === "permission", "the permission")).event as {
    requestId: string; workspaceId: string; resolverEpoch: number; turnId: string;
  };
  // A raw answer naming another host is refused, never sent to this one.
  const foreignAnswer = { destination: { hostId: randomUUID(), workspaceId: permission.workspaceId }, requestId: permission.requestId, resolverEpoch: permission.resolverEpoch, turnId: permission.turnId, kind: "permission" };
  expect(await t.command({ op: "answer", answer: foreignAnswer, response: { decision: "allow" } })).toMatchObject({ ok: false, reason: "foreign-destination" });
  // An answer must say what it is: no default.
  expect(await t.command({ op: "answer", requestId: permission.requestId })).toMatchObject({ ok: false, reason: "bad-command" });
  const answered = await t.command({ op: "answer", requestId: permission.requestId, decision: "allow" });
  expect(answered).toMatchObject({ ok: true, result: { answered: true } });
  await t.waitFor(value => value.type === "event" && (value.event as { kind: string }).kind === "done", "the turn to finish");
  const worktrees = gitWorktrees(input.host.repo);
  expect(fs.readFileSync(path.join(worktrees[0]!, "README.md"), "utf8")).toBe(FIXTURE_EDIT_CONTENT);
  const diff = await t.command({ op: "read", operation: "git.diff", destination: { workspace: workspaceId } });
  expect(diff).toMatchObject({ ok: true, result: { files: [{ path: "README.md", additions: 1, deletions: 1 }] } });
  expect(await t.command({ op: "status", operationId: prompted.operationId })).toMatchObject({ ok: false });
  expect(await t.command({ op: "uncertain" })).toMatchObject({ ok: true, sends: [] });

  // Disconnect and reconnect in the same process: the in-memory cursor replays.
  expect(await t.command({ op: "disconnect" })).toMatchObject({ ok: true });
  expect(await t.command({ op: "read", operation: "workspace.list" })).toMatchObject({ ok: false, reason: "not-connected" });
  const before = t.out.length;
  expect(await t.command({ op: "reconnect" })).toMatchObject({ ok: true });
  expect(await t.waitFor(value => value.type === "connected", "the reconnection", before)).toMatchObject({ mode: "replayed" });
  const workspaces = async () => {
    const listed = await t.command({ op: "read", operation: "workspace.list" });
    expect(listed).toMatchObject({ ok: true });
    return (listed.result as { workspaces: unknown[] }).workspaces.length;
  };
  const count = await workspaces();

  // Refused before anything is sent: another host's destination, a missing or unknown field, parameters the
  // controller won't send (an explicit null stays null), and a notice not listed for this host.
  const notices = () => fs.readdirSync(controllerProfile(profile).uncertain).sort();
  const sentBefore = lossy.sent;
  const noticesBefore = notices();
  const foreign = { kind: "repository", hostId: randomUUID(), repositoryId: "web" };
  expect(await t.command({ op: "operate", operation: "workspace.create", destination: foreign, params: {} })).toMatchObject({ ok: false, reason: "foreign-destination" });
  expect(await t.command({ op: "operate", operation: "workspace.create", destination: { repository: "web" } })).toMatchObject({ ok: false, reason: "bad-command" });
  expect(await t.command({ op: "read", operation: "workspace.list", follow: true })).toMatchObject({ ok: false, reason: "bad-command" });
  expect(await t.command({ op: "operate", operation: "workspace.create", destination: { repository: "web" }, params: null })).toMatchObject({ ok: false, reason: "invalid-params" });
  expect(await t.command({ op: "dismiss", operationId: randomUUID() })).toMatchObject({ ok: false, reason: "unknown-operation" });
  expect(lossy.sent).toBe(sentBefore);
  expect(notices()).toEqual(noticesBefore);
  expect(await workspaces()).toBe(count);

  // The host creates the workspace but its answer is lost with the connection: the send is uncertain, a reconnect's
  // read-only status lookup settles it as succeeded, and the workspace exists once.
  lossy.loseResultOf = isCreate;
  const lost = await t.command({ op: "operate", operation: "workspace.create", destination: { repository: "web" }, params: {} });
  expect(lost).toMatchObject({ ok: false, reason: "uncertain", operationId: expect.any(String) });
  expect(await t.command({ op: "uncertain" })).toMatchObject({ ok: true, sends: [{ operationId: lost.operationId, operation: "workspace.create", status: "sent" }] });
  expect(await t.command({ op: "reconnect" })).toMatchObject({ ok: true });
  expect(await t.command({ op: "retry", operationId: lost.operationId })).toMatchObject({ ok: false, reason: "not-unconfirmed" });
  expect(await t.command({ op: "status", operationId: lost.operationId })).toMatchObject({ ok: true, result: { state: "succeeded" } });
  expect(await t.command({ op: "uncertain" })).toMatchObject({ ok: true, sends: [] });
  expect(await workspaces()).toBe(count + 1);

  // The request never reaches the host: the status lookup says unconfirmed, and Retry sends it once, under its own id.
  lossy.loseRequest = isCreate;
  const unsent = await t.command({ op: "operate", operation: "workspace.create", destination: { repository: "web" }, params: {} });
  expect(unsent).toMatchObject({ ok: false, reason: "uncertain", operationId: expect.any(String) });
  expect(await t.command({ op: "reconnect" })).toMatchObject({ ok: true });
  expect(await workspaces()).toBe(count + 1);
  expect(await t.command({ op: "status", operationId: unsent.operationId })).toMatchObject({ ok: true, result: { state: "unconfirmed" } });
  expect(await t.command({ op: "retry", operationId: unsent.operationId })).toMatchObject({ ok: true, operationId: unsent.operationId });
  expect(await t.command({ op: "retry", operationId: unsent.operationId })).toMatchObject({ ok: false });
  expect(await workspaces()).toBe(count + 2);

  // A stored destination changed while disconnected is checked where the SSH run opens: nothing is launched.
  expect(await t.command({ op: "disconnect" })).toMatchObject({ ok: true });
  const hostsFile = controllerProfile(profile).hosts;
  const stored = fs.readFileSync(hostsFile, "utf8");
  const moved = JSON.parse(stored) as { hosts: Array<{ carriers: { ssh: { host: string } } }> };
  moved.hosts[0]!.carriers.ssh.host = "192.0.2.10";
  fs.writeFileSync(hostsFile, JSON.stringify(moved));
  const launches = lossy.launches;
  const sentBeforeMove = lossy.sent;
  expect(await t.command({ op: "reconnect" })).toMatchObject({ ok: false, reason: "loopback-only" });
  expect(lossy.launches).toBe(launches);
  expect(lossy.sent).toBe(sentBeforeMove);
  fs.writeFileSync(hostsFile, stored);
  expect(await t.command({ op: "reconnect" })).toMatchObject({ ok: true });
  expect(await workspaces()).toBe(count + 2);
  t.type(JSON.stringify({ op: "quit" }));
  expect(await session.exit).toBe(DRIVER_EXIT.ok);

  // Nothing the host sent is in the driver profile.
  const text = profileText(profile);
  for (const content of [workspaceId, chatId, "fix it", FIXTURE_EDIT_CONTENT.trim()]) expect(text).not.toContain(content);

  // A new driver process: the pairing is there, and it resyncs from the host's snapshot.
  const listed = run(["hosts"]);
  expect(await listed.exit).toBe(DRIVER_EXIT.ok);
  expect(listed.terminal.out[0]).toMatchObject({ type: "hosts", hosts: [{ hostId }] });

  // A send from before a restart: its parameters were never kept, so it reads "may have run",
  // can't be looked up or sent again, and can only be dismissed.
  const kept = controllerProfile(profile);
  const record = new PairedHostStore(kept.hosts).list()[0]!;
  const operationId = randomUUID();
  await new UncertainSendStore(kept.uncertain, fileSealing(profile, "linux")).record({
    hostId, alias: record.pairingAlias, controllerId: record.controllerId, operationId, operation: "AGENT_PROMPT", sentAt: Date.now(), lastStatus: "sent",
  });
  const restored = run(["uncertain"]);
  expect(await restored.exit).toBe(DRIVER_EXIT.ok);
  expect(restored.terminal.out[0]).toMatchObject({ type: "uncertain", sends: [{ hostId, operationId, operation: "AGENT_PROMPT", status: "may-have-run" }] });

  const again = run(["connect", hostId]);
  const a = again.terminal;
  expect(await a.waitFor(value => value.type === "sync", "the resync")).toMatchObject({ mode: "resynced" });
  expect(await a.command({ op: "status", operationId })).toMatchObject({ ok: false, reason: "params-not-kept" });
  expect(await a.command({ op: "retry", operationId })).toMatchObject({ ok: false, reason: "not-unconfirmed" });
  expect(await a.command({ op: "dismiss", operationId })).toMatchObject({ ok: true, removed: true });
  expect(await a.command({ op: "uncertain" })).toMatchObject({ ok: true, sends: [] });
  a.type(null);
  expect(await again.exit).toBe(DRIVER_EXIT.ok);

  // Dismissing names the host: an operation id alone, or under another host, removes nothing.
  const other = randomUUID();
  const second = randomUUID();
  await new UncertainSendStore(kept.uncertain, fileSealing(profile, "linux")).record({
    hostId, alias: record.pairingAlias, controllerId: record.controllerId, operationId: second, operation: "AGENT_PROMPT", sentAt: Date.now(), lastStatus: "sent",
  });
  expect(await run(["dismiss", other, second]).exit).toBe(DRIVER_EXIT.refused);
  expect(await run(["dismiss", "unreadable", second]).exit).toBe(DRIVER_EXIT.refused);
  const dismissed = run(["dismiss", hostId, second]);
  expect(await dismissed.exit).toBe(DRIVER_EXIT.ok);
  expect(dismissed.terminal.out[0]).toMatchObject({ type: "dismissed", operationId: second, removed: true });

  if (input.changeHostKey) {
    // The host's SSH key changed while the pin stays the original: OpenSSH refuses the run before the host is
    // reached, and the pin is not replaced. With the original key back, the same pairing connects again.
    const restore = await input.changeHostKey();
    const changed = run(["connect", hostId]);
    expect(await changed.exit).toBe(DRIVER_EXIT.failed);
    expect(changed.terminal.out).toEqual([{ type: "connect-failed", reading: { state: "ssh-key-changed" } }]);
    expect(new PairedHostStore(kept.hosts).get(hostId)!.carriers.ssh!.sshPin).toEqual(record.carriers.ssh!.sshPin);
    await restore();
    const back = run(["connect", hostId]);
    await back.terminal.waitFor(value => value.type === "connected", "the connection with the original key");
    back.terminal.type(null);
    expect(await back.exit).toBe(DRIVER_EXIT.ok);
  }

  // The owner revokes the grant on the host: the open connection ends with access revoked, and a new one is refused.
  const live = run(["connect", hostId]);
  await live.terminal.waitFor(value => value.type === "connected", "the connection before the revoke");
  const revoked = await callHostAdmin(hostProfileLayout(input.host.profile).root, { op: "grants.revoke", controllerId: record.controllerId });
  expect(revoked).toMatchObject({ ok: true });
  expect(await live.terminal.waitFor(value => value.type === "ended", "the revoked connection to end")).toMatchObject({ reading: { state: "access-revoked" } });
  live.terminal.type(null);
  expect(await live.exit).toBe(DRIVER_EXIT.ok);
  const refused = run(["connect", hostId]);
  expect(await refused.exit).toBe(DRIVER_EXIT.failed);
  expect(refused.terminal.out).toEqual([{ type: "connect-failed", reading: { state: "access-revoked" } }]);

  // Forget removes the pairing; cleanup removes the profile.
  const forgotten = run(["forget", hostId]);
  expect(await forgotten.exit).toBe(DRIVER_EXIT.ok);
  const cleanup = run(["cleanup"]);
  expect(await cleanup.exit).toBe(DRIVER_EXIT.ok);
  expect(fs.existsSync(profile)).toBe(false);
  return { hostId, workspaceId };
}
