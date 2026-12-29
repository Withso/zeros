import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteOperationCapability } from "@zeros/protocol/remote-host";
import type { HostLaunch } from "../launch-decision";
import type { HostOperationName } from "../operation-params";
import { RealHostEnginePort } from "../engine-port";
import { HostTerminals } from "../terminals";
import { requests } from "./host-requests";
import { git, peopleOnOneHost } from "./people-fixtures";
import { posixOnly } from "./profile-fixtures";

const decision = vi.hoisted(() => ({ refuse: false, asked: [] as string[] }));
vi.mock("../launch-decision", async original => {
  const real = await original<typeof import("../launch-decision")>();
  return {
    ...real,
    decideLaunch: (...[launch, facts]: Parameters<typeof real.decideLaunch>) => {
      decision.asked.push(launch);
      return decision.refuse ? { ok: false as const, reason: "isolation-unavailable" as const } : real.decideLaunch(launch, facts);
    },
  };
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => { decision.refuse = false; for (const clean of cleanups.splice(0).reverse()) await clean(); });

/**
 * What each operation can start, or keep going, on the host. A new operation
 * does not compile until it is named here: one that starts a program asks
 * `decideLaunch` for it.
 */
const STARTS: Record<HostOperationName, HostLaunch | null> = {
  AGENT_PROMPT: "agent", "agent.handover": "agent", "agent.handoverApart": null, AGENT_STEER: "agent", AGENT_RESUME_QUEUE: "agent", AGENT_UNQUEUE: "agent", AGENT_CANCEL: "agent", AGENT_SET_MODE: "agent", AGENT_SET_MODEL: "agent",
  AGENT_COMPACT: "agent", AGENT_STOP_BACKGROUND_TASK: "agent", "chats.attach": "agent", "chats.detach": "agent", "chats.createChild": "agent", "chats.rename": "agent", "chats.rewind": "agent", "chats.undoRewind": "agent",
  AGENT_SIGN_IN: "agent", AGENT_SIGN_IN_LINK: "agent", AGENT_SIGN_IN_CANCEL: "agent", "chats.upsert": "agent",
  PTY_CREATE: "terminal", PTY_WRITE: "terminal", PTY_RESIZE: "terminal", PTY_KILL: "terminal",
  "workspace.rerunSetup": "setup", "workspace.startRun": "run", "workspace.stopSetup": null, "workspace.stopRun": null,
  "workspace.createFromBranch": null, "workspace.create": null, "workspace.rename": null, "workspace.setStatus": null, "workspace.archive": null, "workspace.restore": null, "workspace.share": null, "workspace.reassign": null, "repository.prepare": null, "repository.cancelPrepare": null,
  "checkout.create": null, "checkout.write": null, "checkout.delete": null, "checkout.rename": null, "checkout.upload": null,
  "git.stage": null, "git.unstage": null, "git.commit": null, "git.createBranch": null, "git.tagCreate": null, "git.checkoutBranch": null,
  "git.stageHunk": null, "git.unstageHunk": null, "git.discardHunk": null, "git.clean": null, "git.discard": null, "git.restore": null,
  "git.cherryPick": null, "git.revert": null, "git.rebase": null, "git.reset": null,
  "git.stashSave": null, "git.stashApply": null, "git.stashPop": null, "git.stashDrop": null,
  "git.deleteBranch": null, "git.renameBranch": null, "git.setTarget": null, "git.tagDelete": null,
  // An administrator's, on the computer itself: the agent's own login, and no workspace's.
  "hostAgents.signIn": null, "hostAgents.signInLink": null, "hostAgents.signInCancel": null, "hostAgents.write": null, "hostAgents.resize": null, "hostAgents.allow": null, "hostAgents.install": null, "hostAgents.cancel": null,
  // An administrator's as well. The system starts the updater, which only installs what its maker signed.
  "hostAutomation.set": null, "hostApprovals.remove": null, "hostGithub.allow": null, "hostGithub.end": null, "hostUpdate.start": null, "hostUpdate.cancel": null,
  "git.merge": null, "git.continue": null, "git.abort": null, "git.fetch": null, "git.push": null,
};

describe("everything that can start a program on an enrolled host", () => {
  it("asks the one decision, and starts nothing it refuses", async () => {
    const host = await peopleOnOneHost(["arun"], clean => cleanups.push(clean));
    const id = await host.workspace("arun"), chatId = randomUUID();
    await host.must(host.operate("arun", "chats.upsert", id, { chat: { chatId } }));
    const { operations } = requests({ head: git(host.checkout(id), "rev-parse", "HEAD"), chatId, terminalId: randomUUID() });
    decision.refuse = true;
    for (const [name, params] of Object.entries(operations) as [keyof typeof operations, unknown][]) {
      const launch = STARTS[name];
      expect(remoteOperationCapability(name) === "run-agent" || remoteOperationCapability(name) === "terminal", name).toBe(launch !== null);
      decision.asked = [];
      const reply = await host.operate("arun", name, id, params);
      if (launch === null) expect(reply, name).not.toMatchObject({ reason: "isolation-unavailable" });
      else if (["AGENT_SET_MODE", "AGENT_SET_MODEL", "AGENT_COMPACT", "AGENT_STOP_BACKGROUND_TASK"].includes(name))
        expect(reply, name).toEqual({ ok: false, reason: "not-available", started: false });
      else {
        expect(reply, name).toEqual({ ok: false, reason: "isolation-unavailable", started: false });
        expect(decision.asked, name).toContain(launch);
      }
    }
  }, 60_000);
});

it("gives the separated terminal, which nothing limits yet, only to someone trusted", async () => {
  const opened: string[] = [];
  const terminals = new HostTerminals(cwd => {
    let exit = () => {};
    opened.push(cwd);
    return { write() {}, resize() {}, kill: () => exit(), onData() {}, onExit: done => { exit = done; } };
  });
  const host = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, null, terminals),
  });
  const his = await host.workspace("arun"), hers = await host.workspace("priya"), size = { cols: 80, rows: 24 };
  host.plane.publish({ members: [host.member("arun"), host.member("priya", { trusted: false })] });
  await host.heard();
  expect(await host.operate("priya", "PTY_CREATE", hers, size)).toMatchObject({ ok: false, reason: "isolation-unavailable" });
  expect(await host.must<{ may: { terminal: string } }>(host.read("priya", "workspace.access", hers))).toMatchObject({ may: { terminal: "none" } });
  expect(opened).toEqual([]);
  expect(await host.operate("arun", "PTY_CREATE", his, size)).toMatchObject({ ok: true });
  expect(opened).toEqual([host.checkout(his)]);
}, 60_000);

// A script takes the shell's place in these two. windows-terminal.test.ts has Windows' own.
posixOnly.each([false, true])("opens the account shell only with both approvals and ends it on withdrawal (separated shell %s)", async separated => {
  const isolated = vi.fn(() => { throw new Error("wrong shell"); });
  const pool = separated ? new HostTerminals(isolated) : undefined;
  const host = await peopleOnOneHost(["arun"], clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, null, pool),
  });
  const id = await host.workspace("arun");
  const controller = host.principals.arun.controllerId;
  const open = () => host.operate("arun", "PTY_CREATE", id, { cols: 80, rows: 24 });
  const directory = async (fullTerminal: boolean) => {
    host.plane.publish({ members: [host.member("arun", { fullTerminal })] });
    await host.heard();
  };
  const shell = join(host.parent, "login-shell");
  writeFileSync(shell, '#!/bin/sh\nprintf "%s:%s:%s:%s\\n" "$1" "$PWD" "$HOME" "${ZEROS_CONTROL_FD-unset}"\nexec /bin/sh\n', { mode: 0o700 });
  vi.stubEnv("HOME", host.parent);
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("ZEROS_CONTROL_FD", "123");
  cleanups.push(() => vi.unstubAllEnvs());
  await directory(true);
  if (!separated) expect(await open()).toMatchObject({ ok: false, reason: "isolation-unavailable" });
  const grant = (value: boolean) => host.services.admin.setFullTerminal(controller, value);
  grant(true);
  expect(await host.read("arun", "workspace.access", id, {})).toMatchObject({ result: { may: { terminal: "full" } } });
  for (const withdraw of [() => grant(false), () => directory(false)]) {
    const { terminalId } = await host.must<{ terminalId: string }>(open());
    const read = () => host.read("arun", "PTY_LIST", id, { terminalId });
    await vi.waitFor(async () => {
      const result = await host.must<{ output: string }>(read());
      expect(result.output).toContain(`-l:${host.checkout(id)}:${host.parent}:unset`);
    }, { timeout: 5000 });
    await withdraw();
    expect((await read()).ok).toBe(false);
    grant(true);
    await directory(true);
    expect((await read()).ok).toBe(false);
  }
  expect(isolated).not.toHaveBeenCalled();
}, 60_000);

posixOnly.each(["close", "withdraw", "ignored hangup"])("ends an account terminal and its ordinary jobs on %s", async action => {
  const terminals = new HostTerminals();
  const host = await peopleOnOneHost(["arun"], clean => cleanups.push(clean), false, {
    createPort: (repos, emit) => new RealHostEnginePort(repos, emit, Date.now, null, terminals),
  });
  const id = await host.workspace("arun"), controller = host.principals.arun.controllerId;
  host.plane.publish({ members: [host.member("arun", { fullTerminal: true })] });
  await host.heard();
  host.services.admin.setFullTerminal(controller, true);
  const shell = join(host.parent, "login-shell");
  writeFileSync(shell, "#!/bin/sh\nexec /bin/bash --noprofile --norc -i\n", { mode: 0o700 });
  vi.stubEnv("HOME", host.parent);
  vi.stubEnv("SHELL", shell);
  cleanups.push(() => vi.unstubAllEnvs());
  const { terminalId } = await host.must<{ terminalId: string }>(host.operate("arun", "PTY_CREATE", id, { cols: 80, rows: 24 }));
  const data = action === "ignored hangup" ? `trap '' HUP; touch "$HOME/started"; exec sleep 10\r`
    : `(trap 'touch "$HOME/hung-up"; exit' HUP; touch "$HOME/started"; sleep 8) &\r`;
  await host.must(host.operate("arun", "PTY_WRITE", id, { terminalId, data }));
  const marker = (name: string) => vi.waitFor(() => expect(existsSync(join(host.parent, name)), name).toBe(true), { timeout: 5000 });
  await marker("started");
  expect(terminals.updateCount).toBe(1);
  if (action !== "withdraw") await host.must(host.operate("arun", "PTY_KILL", id, { terminalId }));
  else host.services.admin.setFullTerminal(controller, false);
  expect((await host.read("arun", "PTY_LIST", id, { terminalId })).ok).toBe(false);
  if (action !== "ignored hangup") await marker("hung-up");
  await vi.waitFor(() => expect(terminals.activeForUpdate).toBe(false), { timeout: 5000 });
  expect(terminals.updateCount).toBe(0);
}, 30_000);
