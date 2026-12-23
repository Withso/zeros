import { randomUUID } from "node:crypto";
import { afterEach, expect } from "vitest";
import { RealHostEnginePort } from "../engine-port";
import { HostTerminals } from "../terminals";
import { requests } from "./host-requests";
import { EVERYTHING, git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const FILES_AND_GIT = EVERYTHING.filter(name => name !== "run-agent" && name !== "terminal");

/** A computer that holds no closed space, as every one from before there were any. Its closed terminal is for trusted people. */
itDirectHost("may do nothing more than a limited person where there is no closed space", async () => {
  const started: string[] = [];
  const terminals = new HostTerminals(root => {
    let exit = () => {};
    started.push(root);
    return { write() {}, resize() {}, kill: () => exit(), onData() {}, onExit: done => { exit = done; } };
  });
  const w = await peopleOnOneHost(["owner", "limited", "isolated"], clean => cleanups.push(clean), false,
    { createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, null, terminals) });
  const terms = (terminal: boolean) => ({ trusted: false, projects: [{ projectId: w.projectId, revision: 1, otherWorkspaces: true, workspaceLimit: null,
    capabilities: terminal ? [...FILES_AND_GIT, "terminal" as const] : FILES_AND_GIT }] });
  w.plane.publish({ members: [w.member("owner"), w.member("limited", terms(false)), w.member("isolated", terms(true))] });
  await w.heard();
  const shared = await w.workspace("owner"), chatId = randomUUID();
  await w.share("owner", shared, "project");
  const own = { limited: await w.workspace("limited"), isolated: await w.workspace("isolated") };
  const { reads, operations } = requests({ head: git(w.checkout(shared), "rev-parse", "HEAD"), chatId, terminalId: randomUUID() });
  const outcome = async (who: "limited" | "isolated", ask: typeof w.read | typeof w.operate, name: string, id: string, params: unknown) =>
    (await (ask as typeof w.read)(who, name, id, params)).ok;
  for (const [name, params] of Object.entries(reads)) for (const at of ["own", "shared"] as const) {
    const [limited, isolated] = await Promise.all((["limited", "isolated"] as const).map(who => outcome(who, w.read, name, at === "own" ? own[who] : shared, params)));
    expect({ name, at, isolated }).toEqual({ name, at, isolated: limited });
  }
  for (const name of ["PTY_CREATE", "PTY_WRITE", "PTY_RESIZE", "PTY_KILL", "workspace.rerunSetup", "workspace.startRun", "chats.upsert", "AGENT_PROMPT", "AGENT_SIGN_IN", "AGENT_SIGN_IN_LINK", "chats.createChild"] as const)
    for (const id of [own.isolated, shared]) expect({ name, ok: await outcome("isolated", w.operate, name, id, operations[name]) }).toEqual({ name, ok: false });
  expect(started).toEqual([]);
  // The control: this computer does open one, for a trusted person with the same right.
  await w.must(w.operate("owner", "PTY_CREATE", await w.workspace("owner"), { cols: 80, rows: 24 }));
  expect(started).toHaveLength(1);
  const may = async (who: "limited" | "isolated") => (await w.must<{ may: { agents: boolean; terminal: unknown; scripts?: unknown } }>(w.read(who, "workspace.access", own[who]))).may;
  const [limited, isolated] = [await may("limited"), await may("isolated")];
  expect({ ...isolated, capabilities: null }).toEqual({ ...limited, capabilities: null });
  // Whatever they can edit counts as edited by somebody who isn't trusted: nobody's scripts run there.
  expect((await w.operate("owner", "workspace.rerunSetup", shared, {})).ok).toBe(false);
}, 120_000);

itDirectHost("loses what ran outside a space as soon as trust is taken away", async () => {
  const ended: string[] = [];
  const terminals = new HostTerminals(root => {
    let exit = () => {};
    return { write() {}, resize() {}, kill: () => { ended.push(root); exit(); }, onData() {}, onExit: done => { exit = done; } };
  });
  const w = await peopleOnOneHost(["owner", "priya"], clean => cleanups.push(clean), false,
    { createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, null, terminals) });
  const hers = await w.workspace("priya"), his = await w.workspace("owner"), size = { cols: 80, rows: 24 };
  const open = await w.must<{ terminalId: string }>(w.operate("priya", "PTY_CREATE", hers, size));
  await w.must(w.operate("owner", "PTY_CREATE", his, size));
  w.plane.publish({ members: [w.member("owner"), w.member("priya", { trusted: false,
    projects: [{ projectId: w.projectId, revision: 1, otherWorkspaces: true, workspaceLimit: null, capabilities: [...FILES_AND_GIT, "terminal"] }] })] });
  await w.heard();
  expect(ended).toEqual([w.checkout(hers)]);
  for (const [name, params] of [["PTY_WRITE", { ...open, data: "x" }], ["PTY_CREATE", size]] as const) expect((await w.operate("priya", name, hers, params)).ok).toBe(false);
  expect(ended).toHaveLength(1);
}, 60_000);
