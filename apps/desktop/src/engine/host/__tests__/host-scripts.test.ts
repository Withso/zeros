import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { operation, tempDir } from "../../transport/__tests__/remote-host-fixtures";
import { HostCredentialTripwire } from "../credential-sources";
import { peopleOnOneHost } from "./people-fixtures";
import { terminalProgram } from "./terminal-program";

if (process.platform === "win32") terminalProgram();
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function world(personal = false) {
  const refresh = vi.spyOn(HostCredentialTripwire.prototype, "refresh").mockImplementation(() => {});
  cleanups.push(() => refresh.mockRestore());
  const w = await peopleOnOneHost(["arun", "priya", "sam"], clean => cleanups.push(clean), personal);
  const id = await w.workspace("arun");
  if (!personal) await w.share("arun", id, "project");
  const start = (name: keyof typeof w.people, op = "workspace.startRun") => {
    const principal = w.principals[name];
    const sent = operation(principal, op, { kind: "workspace", hostId: w.hostId, workspaceId: id }, op === "workspace.startRun" ? { actionId: "run" } : {});
    return { operationId: sent.request.operationId, send: () => w.services.adapter.operate(principal, sent.request, sent.params) };
  };
  const settings = (source: string) => writeFileSync(join(w.running.profile.layout.stateRoot, "settings.toml"), source);
  const permit = async () => {
    w.plane.publish({ members: (["arun", "priya", "sam"] as const).map(name => w.member(name, { fullTerminal: true })) });
    await w.heard();
    for (const p of Object.values(w.principals))
      w.db.prepare("INSERT INTO host_device_consents VALUES (?, 'full-terminal', 1, 0)").run(p.controllerId);
  };
  return { ...w, id, start, settings, permit, cwd: w.checkout(id) };
}

const wait = { timeout: 10_000, interval: 50 };
it("lists only host MCP labels and transports without starting a gateway or accepting a controller root", async () => {
  const w = await world();
  w.settings('[[mcp.servers]]\nname="reports"\ntransport="http"\nurl="https://example.invalid/private"\n');
  const list = (params = {}) => w.read("priya", "mcp.resolveComposed", w.id, params);
  expect(await list()).toEqual({ ok: true, result: { servers: [{ name: "reports", transport: "http" }] } });
  expect(await w.read("priya", "mcp.gateway.status", w.id, {})).toEqual({ ok: true, result: { running: false, servers: [] } });
  expect(await list({ repoRoot: w.cwd })).toMatchObject({ ok: false, reason: "invalid-params" });
  await w.share("arun", w.id, "private");
  expect(await list()).toMatchObject({ ok: false, reason: "unknown-workspace" });
}, 30_000);

it("asks for full terminal consent, keeps one run and receipt and lets the workspace owner stop it", async () => {
  const w = await world();
  w.settings('[scripts]\nrun="echo start >> calls; echo running; sleep 40"\n');
  expect(await w.start("priya").send()).toMatchObject({ ok: false, reason: "full-terminal-required" });
  await w.permit();
  const a = w.start("priya"), b = w.start("sam");
  const replies = await Promise.all([a.send(), b.send()]);
  const index = replies.findIndex(reply => reply.ok && !(reply.result as { alreadyRunning: boolean }).alreadyRunning);
  expect(index, JSON.stringify(replies)).toBeGreaterThanOrEqual(0);
  const winner = index === 0 ? a : b, other = index === 0 ? "sam" : "priya";
  const { operationId } = winner;
  expect(replies[1 - index]).toEqual({ ok: true, result: { alreadyRunning: true } });
  expect(await winner.send()).toEqual({ ok: true, result: { operationId, alreadyRunning: false }, replayed: true });
  await vi.waitFor(() => expect(readFileSync(join(w.cwd, "calls"), "utf8")).toBe("start\n"), wait);
  const info = (name: keyof typeof w.people) => w.read(name, "workspace.runInfo", w.id, {});
  expect(await info(other)).toMatchObject({ result: { actions: [{ latest: { operationId, mayStop: false } }] } });
  expect(await info("arun")).toMatchObject({ result: { actions: [{ latest: { operationId, mayStop: true } }] } });
  const stop = (name: keyof typeof w.people) => w.operate(name, "workspace.stopRun", w.id, { actionId: "run", operationId });
  expect(await stop(other)).toMatchObject({ ok: false, error: { code: "script-not-owned" } });
  expect(await stop("arun")).toEqual({ ok: true, result: { operationId, stopped: true } });
  expect(await info("arun")).toMatchObject({ result: { actions: [{ latest: { state: "stopped", mayStop: false } }] } });
  expect(await w.read("arun", "workspace.runLog", w.id, { actionId: "run", operationId })).toMatchObject({ result: { log: "running\n" } });
  expect(await w.read("arun", "workspace.runLog", w.id, { actionId: "run", operationId: randomUUID() })).toMatchObject({ ok: false });
}, 45_000);

it("stops setup when the starter loses access and refuses its output to that device", async () => {
  const w = await world();
  w.settings('[scripts]\nsetup="echo started > started; sleep 40; echo done > done"\n');
  await w.permit();
  const setup = w.start("priya", "workspace.rerunSetup");
  expect(await setup.send()).toMatchObject({ ok: true, result: { operationId: setup.operationId } });
  await vi.waitFor(() => expect(existsSync(join(w.cwd, "started"))).toBe(true), wait);
  await w.share("arun", w.id, "private");
  await vi.waitFor(async () => expect(await w.read("arun", "workspace.setupInfo", w.id, {}))
    .toMatchObject({ result: { latest: { state: "stopped", mayStop: false } } }), wait);
  expect(await w.read("priya", "workspace.setupInfo", w.id, {})).toMatchObject({ ok: false, reason: "unknown-workspace" });
  expect(existsSync(join(w.cwd, "done"))).toBe(false);
}, 45_000);

it("allows the starter's second device to stop setup without launch consent and never stops a replacement", async () => {
  const w = await world();
  w.settings('[scripts]\nsetup="echo started > started; sleep 40"\n');
  await w.permit();
  const devices = [w.people.priya.key.publicKey, w.people.sam.key.publicKey];
  w.plane.publish({ members: [w.member("arun"), w.member("priya", { fullTerminal: true, devices })] });
  await w.heard();
  w.db.prepare("DELETE FROM host_device_consents WHERE controller_id=?").run(w.principals.sam.controllerId);
  const setup = w.start("priya", "workspace.rerunSetup");
  expect(await setup.send()).toMatchObject({ ok: true });
  const stop = (operationId: string) => w.operate("sam", "workspace.stopSetup", w.id, { operationId });
  expect(await w.read("sam", "workspace.setupInfo", w.id, { statusOnly: true })).toMatchObject({ result: { latest: { mayStop: true } } });
  expect(await stop(randomUUID())).toMatchObject({ result: { stopped: false } });
  expect(await stop(setup.operationId)).toMatchObject({ result: { stopped: true } });
}, 30_000);

it("on host restart a run ends and its original request replays without another launch", async () => {
  const w = await world();
  w.settings('[scripts]\nrun="echo once >> count; sleep 40"\n');
  await w.permit();
  const principal = w.principals.arun;
  const destination = { kind: "workspace" as const, hostId: w.hostId, workspaceId: w.id };
  const sent = operation(principal, "workspace.startRun", destination, { actionId: "run" });
  const reply = await w.services.adapter.operate(principal, sent.request, sent.params);
  expect(reply).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(existsSync(join(w.cwd, "count"))).toBe(true), wait);
  expect(w.services.adapter.idleForUpdate()).toBe(false);
  await w.running.stop();
  const next = await w.boot();
  cleanups.push(() => next.stop());
  const adapter = next.services.adapter;
  await vi.waitFor(async () => expect(await adapter.read(principal, { principal, operation: "workspace.runInfo", destination, params: {} }))
    .toMatchObject({ result: { actions: [{ latest: { operationId: sent.request.operationId, state: "stopped", mayStop: false } }] } }), wait);
  expect(await adapter.operate(principal, sent.request, sent.params)).toEqual({ ...reply, replayed: true });
  expect(readFileSync(join(w.cwd, "count"), "utf8")).toBe("once\n");
}, 45_000);

it("runs every line of a script, with its quotes, and says how it ended", async () => {
  const w = await world(), state = async (operationId: string) => (await w.must<{ latest: { state: string }; output: { log: string } }>(w.read("arun", "workspace.setupInfo", w.id, { operationId })));
  await w.permit();
  for (const [script, ended, log] of [["echo 'one  two'\nNAME=three\necho \"$NAME  (4)\" && echo five; echo \"$ZEROS_WORKSPACE_ID\" | wc -l | tr -d ' '", "passed", "one  two\nthree  (4)\nfive\n1\n"], ["echo one\nexit 3\necho two", "failed", "one\n"], ["false\necho two", "passed", "two\n"]]) {
    w.settings(`[scripts]\nsetup=${JSON.stringify(script)}\n`);
    const run = w.start("arun", "workspace.rerunSetup");
    expect(await run.send()).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await state(run.operationId)).toMatchObject({ latest: { state: ended }, output: { log } }), wait);
  }
}, 60_000);

it.runIf(process.platform === "linux")("runs Setup and Run with the score of other work, so that the host outlives them", async () => {
  const w = await world(), score = String(Math.max(800, Number(readFileSync("/proc/self/oom_score_adj", "utf8"))));
  await w.permit();
  const command = JSON.stringify("cat /proc/self/oom_score_adj");
  w.settings(`[scripts]\nsetup=${command}\n[[scripts.run_actions]]\nid="run"\nname="Run"\ncommand=${command}\n`);
  for (const [op, read] of [["workspace.rerunSetup", "workspace.setupInfo"], ["workspace.startRun", "workspace.runLog"]] as const) {
    const run = w.start("arun", op);
    expect(await run.send()).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(JSON.stringify(await w.read("arun", read, w.id, { operationId: run.operationId, ...(op === "workspace.startRun" && { actionId: "run" }) }))).toContain(`"log":"${score}\\n"`), wait);
  }
}, 60_000);

// Node puts a path in quotation marks only where it has a space, and Git's has none where somebody installed it for their account alone.
it.runIf(process.platform === "win32")("starts Git's shell at a path without a space too", async () => {
  const short = spawnSync("cmd.exe", ["/d", "/s", "/c", '"for %I in ("%ProgramFiles%") do @echo %~sI"'], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
  expect(short).toMatch(/^[A-Z]:\\[^ ]+$/i);
  vi.stubEnv("ProgramFiles", short);
  cleanups.push(() => vi.unstubAllEnvs());
  const w = await world();
  w.settings(`[scripts]\nsetup=${JSON.stringify("echo 'one  two'\nexit 3")}\n`);
  await w.permit();
  const setup = w.start("arun", "workspace.rerunSetup");
  expect(await setup.send()).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await w.read("arun", "workspace.setupInfo", w.id, { operationId: setup.operationId }))
    .toMatchObject({ result: { latest: { state: "failed" }, output: { log: "one  two\n" } } }), wait);
}, 60_000);

it("ends what a script left running behind it, once it is over and at Stop", async () => {
  const w = await world(), beat = join(w.cwd, "beat"), size = () => existsSync(beat) ? readFileSync(beat).length : 0;
  // Its own shell, not a part of the script's: on Windows nothing leads from the script to it any more.
  const behind = "sh -c 'while :; do echo x >> beat; sleep 0.1; done' &";
  w.settings(`[scripts]\nsetup="${behind} sleep 2"\nrun="${behind} wait"\n`);
  await w.permit();
  const over = async () => { const at = size(); await new Promise(resolve => setTimeout(resolve, 1_500)); expect([at > 0, size() - at]).toEqual([true, 0]); };
  const setup = w.start("arun", "workspace.rerunSetup");
  expect(await setup.send()).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await w.read("arun", "workspace.setupInfo", w.id, {})).toMatchObject({ result: { latest: { state: "passed" } } }), wait);
  await over();
  const run = w.start("arun"), before = size();
  expect(await run.send()).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(size()).toBeGreaterThan(before), wait);
  expect(await w.operate("arun", "workspace.stopRun", w.id, { actionId: "run", operationId: run.operationId })).toMatchObject({ result: { stopped: true } });
  await over();
}, 60_000);

it("returns only the sanitized log for this setup over the signed device transport", async () => {
  const w = await world();
  w.settings('[scripts]\nsetup="echo password=withheld; echo done"\n');
  await w.permit();
  const client = await w.connect("priya"), principal = w.principals.priya;
  const destination = { kind: "workspace" as const, hostId: w.hostId, workspaceId: w.id };
  const sent = operation(principal, "workspace.rerunSetup", destination, {});
  expect(await client.call("operate", sent)).toMatchObject({ ok: true });
  const info = (params: object) => client.call("read", { request: { principal, operation: "workspace.setupInfo", destination, params } });
  const operationId = sent.request.operationId;
  await vi.waitFor(async () => expect(await info({ operationId })).toMatchObject({ result: {
    latest: { operationId, state: "passed" }, output: { log: "password=[redacted]\ndone\n", nextCursor: 25 },
  } }), wait);
  expect(await info({ operationId, cursor: 20 })).toMatchObject({ result: { output: { cursor: 20, log: "done\n" } } });
  expect(await info({ operationId: randomUUID() })).toMatchObject({ ok: false });
}, 45_000);

it("refuses a missing action, withholds output from read-only devices and stops when consent is lost", async () => {
  const w = await world();
  w.settings('[scripts]\nrun="echo marker; sleep 40"\n');
  await w.permit();
  expect(await w.operate("arun", "workspace.startRun", w.id, { actionId: "absent" }))
    .toMatchObject({ ok: false, error: { code: "script-not-configured" } });
  const run = w.start("priya");
  expect(await run.send()).toMatchObject({ ok: true });
  const log = (who: keyof typeof w.people) => w.read(who, "workspace.runLog", w.id, { actionId: "run", operationId: run.operationId });
  await vi.waitFor(async () => expect(await log("priya")).toMatchObject({ result: { log: "marker\n" } }), wait);
  w.db.prepare("DELETE FROM host_device_consents").run();
  expect(await log("arun")).toMatchObject({ ok: false, reason: "full-terminal-required" });
  await vi.waitFor(async () => expect(await w.read("arun", "workspace.runInfo", w.id, {}))
    .toMatchObject({ result: { actions: [{ latest: { state: "stopped" } }] } }), wait);
}, 30_000);

it("never exposes more than the protocol limit of actions or hides Stop when the action is removed", async () => {
  const w = await world();
  w.settings('[scripts]\nrun="sleep 40"\n');
  await w.permit();
  const run = w.start("priya");
  expect(await run.send()).toMatchObject({ ok: true });
  w.settings(Array.from({ length: 129 }, (_, i) => '[[scripts.run_actions]]\nid="action-' + i + '"\nname="Action"\ncommand="true"\n').join(""));
  const info = await w.must<{ actions: { actionId: string }[] }>(w.read("arun", "workspace.runInfo", w.id, {}));
  expect(info.actions).toHaveLength(128);
  expect(info.actions).toContainEqual(expect.objectContaining({ actionId: "run", latest: expect.objectContaining({ mayStop: true }) }));
}, 30_000);

it("needs both the directory's and this computer's yes for a full terminal, and ends what runs when either goes", async () => {
  const w = await world();
  w.settings('[scripts]\nrun="echo start >> calls; sleep 40"\n');
  const { admin } = w.services, { controllerId } = w.principals.priya;
  const refused = { ok: false, reason: "full-terminal-required" };
  const directory = async (fullTerminal: boolean) => {
    w.plane.publish({ members: (["arun", "priya", "sam"] as const).map(name => w.member(name, { fullTerminal })) });
    await w.heard();
  };
  const state = async () => (await w.read("arun", "workspace.runInfo", w.id, {}) as { result: { actions: { latest: { state: string } | null }[] } }).result.actions[0]!.latest?.state;
  admin.setFullTerminal(controllerId, true);
  expect(await w.start("priya").send()).toMatchObject(refused);
  await directory(true);
  expect(await w.start("sam").send()).toMatchObject(refused);
  const last = () => admin.listControllers().filter(row => row.wanted).map(row => [row.controllerId, row.wanted]);
  expect(last()).toEqual([[w.principals.sam.controllerId, "full-terminal"]]);
  admin.setFullTerminal(w.principals.sam.controllerId, true);
  expect(last()).toEqual([]);
  expect(await w.start("priya").send()).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await state()).toBe("running"), wait);
  admin.setFullTerminal(controllerId, false);
  await vi.waitFor(async () => expect(await state()).not.toBe("running"), wait);
  expect(await w.start("priya").send()).toMatchObject(refused);
  admin.revokeController(controllerId);
  expect(() => admin.setFullTerminal(controllerId, true)).toThrow("unknown or revoked");
}, 45_000);

for (const personal of [true, false]) it(`${personal ? "finds" : "never finds"} Zeros' git and gh in Run and setup on ${personal ? "a person's own" : "an organization's"} computer`, async () => {
  const home = realpathSync(tempDir("zhs-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("SHELL", "/bin/bash");
  cleanups.push(() => vi.unstubAllEnvs());
  // Whatever the person's own files do with the PATH.
  writeFileSync(join(home, ".bash_profile"), "export PATH=/usr/bin:/bin\n");
  const w = await world(personal), script = "command -v gh; git config --get include.path; echo over";
  w.settings(`[scripts]\nrun="${script}"\nsetup="${script}"\n`);
  if (personal) w.services.admin.setFullTerminal(w.principals.arun.controllerId, true);
  else await w.permit();
  const outputs = {
    "workspace.startRun": async (operationId: string) => (await w.must<{ log: string }>(w.read("arun", "workspace.runLog", w.id, { actionId: "run", operationId }))).log,
    "workspace.rerunSetup": async (operationId: string) => (await w.must<{ output: { log: string } }>(w.read("arun", "workspace.setupInfo", w.id, { operationId }))).output.log,
  };
  for (const [op, output] of Object.entries(outputs)) {
    const run = w.start("arun", op);
    expect(await run.send()).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await output(run.operationId)).toContain("over\n"), wait);
    const ours = (await output(run.operationId)).split("\n").filter(line => line.includes(".local-zeros-git"));
    expect(ours.map(line => line.replace(/^.*\/git-[^/]+\//, ""))).toEqual(personal && process.platform !== "win32" ? ["bin/gh", "github.gitconfig"] : []);
  }
}, 30_000);
