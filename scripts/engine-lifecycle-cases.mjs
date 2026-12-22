// What survives when the desktop, the engine or the computer goes away during a
// turn. Run by smoke-engine-profile.mjs with real processes and a stand-in agent.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

export const processRow = (pid, column) => {
  try { return execFileSync("ps", ["-o", column + "=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; }
};

const clockFixture = resolve("scripts/engine-clock-fixture.mjs");

export function lifecycleCases({ root, repo, lock, env, launch, attach, detach, stop, check, bounded, eventually }) {
  const wrapper = join(root, "codex");
  writeFileSync(wrapper, `#!${process.execPath}\nimport(${JSON.stringify(resolve("scripts/fake-codex-agent.mjs"))});\n`, { mode: 0o700 });
  env.ZEROS_CODEX_CLI_PATH = wrapper;

  async function startTurn(client, options = {}, chat) {
    if (!chat) {
      chat = { id: randomUUID(), until: join(root, "until-" + randomUUID()) };
      check((await client.request("chats.upsert", { chat: { id: chat.id, folder: repo, title: "turn", agentId: "codex", createdAt: 1, updatedAt: 1 } })).ok, "chat not saved");
      const { session } = await client.ask({ type: "AGENT_NEW_SESSION", agentId: "codex", chatId: chat.id, cwd: repo });
      check(session, "agent did not start");
      Object.assign(chat, { sessionId: session.sessionId, binding: session.providerBinding });
    }
    const turn = { ...chat, turnId: randomUUID() };
    client.send({
      type: "AGENT_PROMPT", agentId: "codex", sessionId: turn.sessionId, executionId: turn.sessionId, userMessageId: turn.turnId,
      prompt: [{ type: "text", text: JSON.stringify({ say: "begin", until: turn.until, ...options }) }],
    });
    const shown = message => options.approve
      ? message.type === "AGENT_PERMISSION_REQUEST" && message.request.sessionId === turn.sessionId
      : message.notification?.sessionId === turn.sessionId && message.notification.update.content?.text.includes("begin");
    await eventually(() => client.received.some(shown), "turn did not start");
    turn.permissionId = client.received.find(shown).permissionId;
    return turn;
  }
  const running = client => startTurn(client);
  const waiting = client => startTurn(client, { approve: "echo ok" });
  const load = (client, turn, adoptOnly = true) => client.ask({
    type: "AGENT_LOAD_SESSION", agentId: "codex", chatId: turn.id, executionId: turn.sessionId, providerBinding: turn.binding, cwd: repo, adoptOnly,
  });
  async function read(client, turn) {
    const { workspaces } = await client.request("workspace.list");
    const { messages } = await client.request("messages.window", { chatId: turn.id, limit: 200 });
    const { turn: row } = await client.request("turns.get", { workspaceId: workspaces[0].id, chatId: turn.id, turnId: turn.turnId });
    const parts = messages.map(message => JSON.parse(message.payload));
    return {
      status: row?.status, count: parts.length, tool: parts.findLast(part => part.kind === "tool"),
      text: parts.filter(part => part.kind === "text" && part.role === "agent").map(part => part.text).join(""),
    };
  }
  async function settled(client, turn, status) {
    let state;
    for (let i = 0; i < 100; i++) {
      state = await read(client, turn);
      if (state.status !== "running" && (status !== "completed" || state.text.endsWith("[end]"))) break;
      await wait(50);
    }
    check(state.status === status, `turn ended ${state.status}, not ${status}`);
    return state;
  }
  const steps = text => (text.match(/ \d+/g) ?? []).map(Number);
  function complete(text, message) {
    check(steps(text).length > 0 && steps(text).every((step, index) => step === index + 1), message);
  }
  const requests = (client, turn) => client.received.filter(message => message.type === "AGENT_PERMISSION_REQUEST" && message.permissionId === turn.permissionId);
  async function approve(client, turn) {
    await eventually(() => requests(client, turn).length, "approval not shown again");
    const option = requests(client, turn)[0].request.options.find(item => item.kind === "allow_once");
    client.send({ type: "AGENT_PERMISSION_RESPONSE", permissionId: turn.permissionId, response: { outcome: { outcome: "selected", optionId: option.optionId } } });
  }
  const finish = (...turns) => { for (const turn of turns) writeFileSync(turn.until, ""); };
  async function resumed(client, turns, message) {
    for (const turn of turns) check((await load(client, turn)).promptActive === true, message);
  }

  /** Each way a desktop leaves, with one agent running and two waiting for an answer. */
  async function desktopLeaves() {
    let client = await attach();
    for (const how of ["quit", "SIGKILL", "renderer crash"]) {
      const [run, ask, cancel] = await Promise.all([running(client), waiting(client), waiting(client)]);
      const { pid } = client;
      if (how === "renderer crash") {
        client.socket.terminate();
        await client.closed;
      } else await detach(client, how === "quit" ? undefined : how);
      await wait(1000);
      client = how === "renderer crash" ? { ...client, ...await client.render() } : await attach();
      check(client.pid === pid, how + ": another engine");
      const away = await read(client, run);
      check(away.status === "running" && steps(away.text).length >= 8, how + ": the agent did not work on alone");
      for (const turn of [ask, cancel]) {
        const state = await read(client, turn);
        check(state.status === "running" && state.text === "begin", how + ": a waiting turn moved on alone");
      }
      await resumed(client, [run, ask, cancel], how + ": turn not live for the next desktop");
      await approve(client, ask);
      client.send({ type: "AGENT_CANCEL", agentId: "codex", sessionId: cancel.sessionId, executionId: cancel.sessionId });
      finish(run, ask);
      complete((await settled(client, run, "completed")).text, how + ": history has a gap");
      const approved = await settled(client, ask, "completed");
      check(approved.text.includes("[accept]") && approved.tool.status === "completed", how + ": approval not delivered");
      check(!(await settled(client, cancel, "cancelled")).text.includes("[end]"), how + ": stopped turn ran on");
    }
    await stop();
    await client.exit;
  }

  function interrupted(state, message) {
    check(state.status !== "running" && state.status !== "completed" && !state.text.includes("[end]") && state.tool?.status !== "completed", message);
  }

  /** Full stop, crash, and a crash followed by a reboot that reuses the engine's PID. */
  async function engineLeaves() {
    for (const how of ["stop", "SIGKILL", "reboot"]) {
      const client = await attach();
      const [run, ask] = await Promise.all([running(client), waiting(client)]);
      const terminal = randomUUID();
      check((await client.terminal(terminal)).type === "PTY_CREATED", "terminal");
      await wait(500);
      const agents = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n").filter(line => line.includes(wrapper)).map(line => parseInt(line, 10));
      check(agents.length >= 2, "agents not found");
      if (how === "stop") await stop();
      else process.kill(client.pid, "SIGKILL");
      check(await bounded(client.exit, "desktop kept a dead engine") === (how === "stop" ? 0 : 1), how + ": wrong attachment exit");
      await eventually(() => agents.every(pid => !processRow(pid, "stat").replace(/^Z.*/, "")), how + ": an agent outlived its engine");
      let bystander, next;
      if (how === "reboot") {
        bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
        bystander.unref();
        const reuse = (file, extra) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: bystander.pid, ...extra }));
        reuse(lock, { machineBoot: randomUUID(), started: null });
        const engines = join(root, "data/engines");
        const records = readdirSync(engines, { recursive: true }).filter(name => String(name).endsWith("engine.json"));
        check(records.length === 1, "no leftover discovery record");
        reuse(join(engines, records[0]));
        const service = join(root, "data/engine-service");
        const sockets = () => readdirSync(service).filter(name => name.endsWith(".sock"));
        check(sockets().length === 1, "no leftover socket");
        const owners = [launch("start"), launch("start")];
        const owner = await bounded(Promise.race(owners.map(item => item.ready.then(() => item))), "no engine after a reboot");
        check(await bounded(owners.find(item => item !== owner).exit, "two engines after a reboot") === 1, "two engines after a reboot");
        next = await attach();
        check(next.pid === owner.child.pid && sockets().length === 1, "not one clean engine after a reboot");
        check(bystander.exitCode === null && bystander.signalCode === null, "the process that reused the PID was stopped");
        bystander.kill("SIGKILL");
      } else next = await attach();
      check(next.pid !== client.pid, how + ": engine not replaced");
      const cut = await read(next, run);
      interrupted(cut, how + ": the running turn is reported as finished");
      complete(cut.text, how + ": history has a gap");
      const seen = steps(client.received.filter(message => message.notification?.sessionId === run.sessionId).map(message => message.notification.update.content?.text ?? "").join(""));
      check(steps(cut.text).length >= seen.length - 5, how + ": output the desktop had shown is gone");
      interrupted(await read(next, ask), how + ": the waiting turn is reported as finished");
      check(!(await next.terminal(terminal)).reattached, how + ": a dead terminal looks alive");
      const again = await load(next, run, false);
      check(again.type === "AGENT_SESSION_LOADED" && !again.promptActive, how + ": chat cannot continue");
      check(!next.received.some(message => message.type === "AGENT_PERMISSION_REQUEST"), how + ": an approval nobody waits for was shown");
      const more = await startTurn(next, { until: undefined }, { ...run, sessionId: again.sessionId });
      check((await settled(next, more, "completed")).text.startsWith(cut.text), how + ": continuing lost the earlier text");
      await stop();
      await next.exit;
    }
  }

  function tree(...pids) {
    const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
    for (const pid of pids) for (const [child, parent] of rows) if (parent === pid) pids.push(child);
    return pids;
  }
  const signal = (pids, name) => { for (const pid of pids) process.kill(pid, name); };

  /** Everything stops, as in sleep; then only the engine does, while desktops come and go. */
  async function sleep(ms) {
    let client = await attach();
    const [run, ask] = await Promise.all([running(client), waiting(client)]);
    const { pid } = client;
    const everything = tree(pid, client.child.pid);
    signal(everything, "SIGSTOP");
    try { await wait(ms); } finally { signal(everything, "SIGCONT"); }
    await wait(500);
    check(client.child.exitCode === null && client.socket.readyState === 1, "sleep ended the desktop connection");
    await resumed(client, [run, ask], "sleep ended a turn");
    const engine = tree(pid);
    signal(engine, "SIGSTOP");
    let refused;
    try {
      await detach({ ...client, closed: undefined }, "SIGKILL");
      check(await bounded(launch("start").exit, "second engine beside a sleeping one") === 1, "second engine beside a sleeping one");
      refused = launch("attach");
      await wait(1500);
      check(JSON.parse(readFileSync(lock, "utf8")).pid === pid, "a sleeping engine lost its profile");
    } finally { signal(engine, "SIGCONT"); }
    await bounded(Promise.race([refused.ready, refused.exit]), "desktop beside a waking engine");
    refused.child.stdin.end();
    await refused.exit;
    client = await attach();
    check(client.pid === pid, "another engine after sleep");
    await resumed(client, [run, ask], "turn lost after sleep");
    await approve(client, ask);
    finish(run, ask);
    complete((await settled(client, run, "completed")).text, "history has a gap after sleep");
    await settled(client, ask, "completed");
    await stop();
    await client.exit;
  }

  /** Needs a runtime that can load the clock fixture first. */
  async function clock() {
    const file = join(root, "clock");
    const set = async hours => { writeFileSync(file, String(hours)); await wait(100); };
    writeFileSync(file, "0");
    const engine = launch("start", { ZEROS_FIXTURE_CLOCK: file }, repo, clockFixture);
    await bounded(Promise.race([engine.ready, engine.exit]), "engine with the clock fixture");
    let client = await attach();
    const endings = [];
    for (const attached of [true, false]) {
      const ask = await waiting(client);
      if (!attached) await detach(client);
      await wait(3500);
      if (!attached) client = await attach();
      const state = await settled(client, ask, "cancelled");
      check((await load(client, ask)).promptActive === false && requests(client, ask).length === (attached ? 1 : 0), "an expired approval can still be answered");
      endings.push(JSON.stringify([state.text, state.tool.status, state.tool.rawOutput]));
    }
    check(endings[0] === endings[1] && endings[0].includes("declined"), "an approval expires differently without a desktop");

    const quiet = await startTurn(client, { quiet: true });
    await wait(2500);
    let count = 0;
    for (const hours of [8, -8]) {
      await set(hours);
      await detach(client);
      client = await attach();
      check(client.pid === engine.child.pid, "another engine after a clock change");
      await resumed(client, [quiet], "a clock change ended a quiet turn");
      const told = await client.ask({
        type: "AGENT_PROMPT", agentId: "codex", sessionId: quiet.sessionId, executionId: quiet.sessionId, userMessageId: randomUUID(), prompt: [{ type: "text", text: "{}" }],
      });
      check(told.activeTurn?.turnId === quiet.turnId, "a second turn started over a live one");
      const { chats } = await client.request("chats.list");
      check(chats.length >= count, "a clock change lost a chat");
      count = chats.length;
    }
    finish(quiet);
    await settled(client, quiet, "completed");
    // The row settles just before the engine takes the next prompt.
    await eventually(() => client.received.some(({ notification }) => notification?.update.turnId === quiet.turnId && notification.update.state === "completed"), "turn end not announced");
    const later = await startTurn(client, { say: "begin later", until: undefined }, quiet);
    check((await settled(client, later, "completed")).text === "begin [end]begin later [end]", "a clock set back reordered the chat");
    await stop();
    await client.exit;
  }

  /** A second desktop while the first starts, stays, quits and stops the engine. */
  async function twoDesktops() {
    const outcome = item => bounded(Promise.race([item.ready.then(() => "attached"), item.exit.then(code => "exit " + code)]), "desktop neither attached nor gave up");
    const pair = [launch("attach"), launch("attach")];
    const results = await Promise.all(pair.map(outcome));
    check([...results].sort().join() === "attached,exit 1", "two desktops started together: " + results);
    const first = pair[results.indexOf("attached")];
    const { pid } = await first.ready;
    check(await outcome(launch("attach")) === "exit 1" && first.child.exitCode === null, "a second desktop disturbed the first");
    first.child.stdin.end();
    let second = launch("attach");
    if (await outcome(second) !== "attached") second = launch("attach");
    check(await outcome(second) === "attached" && (await second.ready).pid === pid, "no desktop after the first quit");
    const stopping = launch("stop");
    await wait(100);
    let third = launch("attach");
    check(await bounded(stopping.exit, "stop") === 0 && await bounded(second.exit, "second desktop") === 0, "stop beside a new desktop");
    if (await outcome(third) !== "attached") third = launch("attach");
    check(await outcome(third) === "attached" && (await third.ready).pid !== pid, "no new engine after a stop");
    await stop();
    await third.exit;
  }

  /** The upgrade outlasts the desktop's own 60 seconds, for real or on the clock fixture. */
  async function slowStart(real) {
    const file = join(root, "clock");
    writeFileSync(file, "0");
    const first = real ? launch("attach") : launch("attach", { ZEROS_FIXTURE_CLOCK: file }, repo, clockFixture);
    let said = "";
    first.child.stderr.on("data", chunk => { said += chunk; });
    await eventually(() => existsSync(lock), "no engine");
    const { pid } = JSON.parse(readFileSync(lock, "utf8"));
    process.kill(pid, "SIGSTOP");
    let second;
    try {
      if (!real) {
        writeFileSync(file, "8");
        await wait(500);
        check(first.child.exitCode === null, "a clock change ended the wait for the engine");
        writeFileSync(file, "8 1");
      }
      check(await bounded(first.exit, "desktop never gave up", 75_000) === 1, "attached to an engine that was not ready");
      check(said.includes("still preparing this profile"), "untrue message: " + said.trim());
      second = launch("attach");
      await wait(1500);
      check(second.child.exitCode === null, "a relaunch gave up at once");
    } finally { process.kill(pid, "SIGCONT"); }
    check((await bounded(Promise.race([second.ready, second.exit]), "relaunch did not attach"))?.pid === pid, "relaunch did not attach to the prepared engine");
    await stop();
    await second.exit;
  }

  return { desktopLeaves, engineLeaves, sleep, clock, twoDesktops, slowStart };
}
