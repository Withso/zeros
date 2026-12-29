import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getWorkspaceMeta } from "../../git/state";
import { RealHostEnginePort } from "../engine-port";
import { profileSpaces } from "../spaces-setting";
import { HostTerminals } from "../terminals";
import { notedSpaces } from "./space-fixture";
import { requests } from "./host-requests";
import { EVERYTHING, git, peopleOnOneHost } from "./people-fixtures";
import { posixOnly } from "./profile-fixtures";

// How full this computer is, is not what these tests are about.
vi.mock("../space/watch", async original => ({ ...await original<typeof import("../space/watch")>(), free: () => 50 * 2 ** 30 }));
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const FILES_AND_GIT = EVERYTHING.filter(name => name !== "run-agent" && name !== "terminal");

/** A computer that holds no closed space, as every one from before there were any. Its closed terminal is for trusted people. */
it("may do nothing more than a limited person where there is no closed space", async () => {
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

it("loses what ran outside a space as soon as trust is taken away", async () => {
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

posixOnly("runs a terminal and scripts of someone isolated in one closed space, and nothing else of that workspace anywhere again", async () => {
  const outside: string[] = [], ended: string[] = [];
  const terminals = new HostTerminals(root => {
    let exit = () => {};
    outside.push(root);
    return { write() {}, resize() {}, kill: () => { ended.push(root); setTimeout(exit, 300); }, onData() {}, onExit: done => { exit = done; } };
  });
  let noted!: ReturnType<typeof notedSpaces>;
  const w = await peopleOnOneHost(["owner", "priya"], clean => cleanups.push(clean), false, { createPort: (repositories, emit) => {
    noted = notedSpaces(repositories.profileRoot!, "");
    return new RealHostEnginePort(repositories, emit, Date.now, null, terminals, undefined, undefined, undefined, undefined, undefined, noted.host);
  } });
  const size = { cols: 80, rows: 24 }, open = (id: string, who: "owner" | "priya" = "priya") => w.operate(who, "PTY_CREATE", id, size);
  const may = async (who: "owner" | "priya", id: string) => (await w.must<{ may: { agents: boolean; terminal: string } }>(w.read(who, "workspace.access", id))).may;
  const isolated = { trusted: false, projects: [{ projectId: w.projectId, revision: 1, otherWorkspaces: true, workspaceLimit: null, capabilities: [...FILES_AND_GIT, "terminal" as const] }] };
  const hers = await w.workspace("priya"), his = await w.workspace("owner");
  await w.share("owner", his, "project");
  mkdirSync(join(w.checkout(hers), ".zeros"), { recursive: true });
  writeFileSync(join(w.checkout(hers), ".zeros", "settings.toml"), '[scripts]\nsetup = "echo setup"\n');
  // Trusted at first: what she opens runs on the computer itself.
  await w.must(open(hers));
  expect(outside).toEqual([w.checkout(hers)]);
  await w.share("priya", hers, "project");
  expect(await may("owner", hers)).toMatchObject({ agents: true });

  w.plane.publish({ members: [w.member("owner", { role: "admin" }), w.member("priya", isolated)] });
  await w.heard();
  expect(await may("priya", hers)).toMatchObject({ agents: false, terminal: "isolated" });
  expect(await may("priya", his)).toMatchObject({ agents: false, terminal: "none" });
  expect((await open(his)).ok).toBe(false);
  expect(noted.log).toEqual([]);
  noted.onOpen = () => expect((w.services.port as RealHostEnginePort).terminalsIn(w.native(hers), true)).toBe(false);
  const { terminalId } = await w.must<{ terminalId: string }>(open(hers));
  expect([ended, outside.length]).toEqual([[w.checkout(hers)], 1]);
  expect(noted.jobs[0]!.argv).toEqual(process.platform === "linux"
    ? ["/bin/sh", "-c", expect.stringMatching(/\/proc\/self\/oom_score_adj.*exec "\$@"$/s), "sh", "/bin/bash"]
    : ["/bin/bash"]);
  await w.must(w.operate("priya", "PTY_WRITE", hers, { terminalId, data: "ls\n" }));
  expect(noted.jobs[0]!.typed).toEqual(["ls\n"]);

  await w.must(w.operate("priya", "workspace.rerunSetup", hers, {}));
  expect(noted.jobs[1]!.argv).toEqual(["/bin/bash", "-c", "echo setup"]);
  noted.jobs[1]!.options.onData!(Buffer.from("setup\n"));
  noted.jobs[1]!.exit(0);
  await vi.waitFor(async () => expect(await w.must(w.read("priya", "workspace.setupInfo", hers, {}))).toMatchObject({ latest: { state: "passed" }, output: { log: "setup\n" } }));
  expect(noted.log).toEqual([`opens ${w.native(hers)}.${w.people.priya.accountId}`]);

  // Nobody else runs anything there any more, however much they are trusted.
  expect(await may("owner", hers)).toMatchObject({ agents: false, terminal: "none" });
  for (const [name, params] of [["PTY_CREATE", size], ["workspace.rerunSetup", {}]] as const) expect(await w.operate("owner", name, hers, params)).toMatchObject({ ok: false });
  // She goes on in the space when she is trusted later, and loses it with the right to a terminal.
  w.plane.publish({ members: [w.member("owner"), w.member("priya")] });
  await w.heard();
  expect(await may("priya", hers)).toMatchObject({ agents: false, terminal: "isolated" });
  expect(await w.read("priya", "PTY_LIST", hers, { terminalId })).toMatchObject({ ok: true });
  w.plane.publish({ members: [w.member("owner"), w.member("priya", { ...isolated, projects: [{ ...isolated.projects[0]!, capabilities: FILES_AND_GIT }] })] });
  await w.heard();
  await vi.waitFor(() => expect(noted.log).toContain("ends"), { timeout: 5_000 });
  expect((await w.read("priya", "PTY_LIST", hers, { terminalId })).ok).toBe(false);
  expect(outside).toHaveLength(1);
}, 60_000);

posixOnly("stops in time though somebody inside lets no program be ended, and saves their setup as stopped", async () => {
  let noted!: ReturnType<typeof notedSpaces>;
  const w = await peopleOnOneHost(["owner", "priya"], clean => cleanups.push(clean), false, { createPort: (repositories, emit) => {
    noted = notedSpaces(repositories.profileRoot!, "", { stoppable: false });
    return new RealHostEnginePort(repositories, emit, Date.now, null, new HostTerminals(() => { throw new Error("wrong shell"); }), undefined, undefined, undefined, undefined, undefined, noted.host);
  } });
  w.plane.publish({ members: [w.member("owner"), w.member("priya", { trusted: false,
    projects: [{ projectId: w.projectId, revision: 1, otherWorkspaces: true, workspaceLimit: null, capabilities: [...FILES_AND_GIT, "terminal"] }] })] });
  await w.heard();
  const hers = await w.workspace("priya"), native = w.native(hers);
  mkdirSync(join(w.checkout(hers), ".zeros"), { recursive: true });
  writeFileSync(join(w.checkout(hers), ".zeros", "settings.toml"), '[scripts]\nsetup = "sleep 1000"\n');
  await w.must(w.operate("priya", "PTY_CREATE", hers, { cols: 80, rows: 24 }));
  await w.must(w.operate("priya", "workspace.rerunSetup", hers, {}));
  const at = Date.now();
  await w.running.stop();
  expect(Date.now() - at).toBeLessThan(4_000);
  expect(noted.log.slice(1)).toEqual(expect.arrayContaining(["ends", "watch stopped", "groups closed"]));
  const again = await w.boot();
  cleanups.push(() => again.stop());
  expect(getWorkspaceMeta(native, JSON.stringify(["host-script", 1, undefined]))).toContain('"stopped"');
}, 60_000);

/** On a Linux computer that keeps closed spaces, with an account that has a systemd session: `ZEROS_TEST_SPACES=1`. */
(process.env.ZEROS_TEST_SPACES === "1" ? it : it.skip)("does the same with real closed spaces on this computer", async () => {
  const w = await peopleOnOneHost(["owner", "priya"], clean => cleanups.push(clean), false, { createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, null,
    new HostTerminals(() => { throw new Error("wrong shell"); }), undefined, undefined, undefined, undefined, undefined, profileSpaces(repositories.profileRoot!, () => "/usr/bin/bwrap")) });
  w.plane.publish({ members: [w.member("owner", { role: "admin" }), w.member("priya", { trusted: false,
    projects: [{ projectId: w.projectId, revision: 1, otherWorkspaces: true, workspaceLimit: null, capabilities: [...FILES_AND_GIT, "terminal"] }] })] });
  await w.heard();
  const hers = await w.workspace("priya"), at = w.checkout(hers);
  mkdirSync(join(at, ".zeros"), { recursive: true });
  writeFileSync(join(at, ".zeros", "settings.toml"), '[scripts]\nsetup = "cat /tmp/note; pwd; exit 0"\n');
  const { terminalId } = await w.must<{ terminalId: string }>(w.operate("priya", "PTY_CREATE", hers, { cols: 80, rows: 24 }));
  const type = (data: string) => w.must(w.operate("priya", "PTY_WRITE", hers, { terminalId, data: data + "\n" }));
  const says = (words: string) => vi.waitFor(async () => expect((await w.must<{ output: string }>(w.read("priya", "PTY_LIST", hers, { terminalId }))).output).toContain(words), { timeout: 60_000, interval: 200 });
  await type(`echo shared > /tmp/note; cat README.md; ls ${w.parent} 2>&1 | grep -c 'No such'; id -un`);
  await says("shared\r\n1\r\nuser");
  await w.must(w.operate("priya", "workspace.rerunSetup", hers, {}));
  await vi.waitFor(async () => expect(await w.must(w.read("priya", "workspace.setupInfo", hers, {}))).toMatchObject({ latest: { state: "passed" }, output: { log: "shared\n/workspace\n" } }), { timeout: 60_000, interval: 200 });
  await type("curl -sS https://example.com");
  await says("example.com isn't allowed on this computer. Its administrator can add it.");
  const { spaces } = w.services.port as RealHostEnginePort;
  await w.must(w.operate("priya", "PTY_KILL", hers, { terminalId }));
  await vi.waitFor(() => expect(spaces!.active).toBe(false), { timeout: 30_000 });
  expect(spaces!.state).toBe("ready");
}, 240_000);
