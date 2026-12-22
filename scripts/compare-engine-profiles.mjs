// Serves one populated profile with two built checkouts and compares every answer:
//   node scripts/compare-engine-profiles.mjs <earlier checkout> <serve|start|signed-out> [rounds]
// Two rounds compare answers. Timing needs six, and nothing else running.
// Runs without a network, so nothing here can reach a live service.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { WebSocket } from "ws";

const [earlier, launch, roundCount = "2"] = process.argv.slice(2);
if (!["serve", "start", "signed-out"].includes(launch)) throw new Error("Expected serve, start or signed-out.");
if (!process.env.ZEROS_COMPARE_OFFLINE) {
  const caps = ["--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all"];
  const { status } = spawnSync("sudo", ["-n", "unshare", "--net", "--", "sh", "-c",
    'ip link set lo up && exec "$@"', "sh", "setpriv", `--reuid=${process.getuid()}`, `--regid=${process.getgid()}`, "--clear-groups", ...caps,
    "env", "ZEROS_COMPARE_OFFLINE=1", process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(status ?? 1);
}
const { root, check, bounded, localProfile } = await import("./profile-recovery-fixtures.mjs");
const sides = { before: resolve(earlier), after: resolve(".") };

// ── One profile, copied back into place before each run ──
const git = (cwd, ...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args],
  { cwd, stdio: ["ignore", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
const profile = await localProfile("profile");
const place = name => join(profile.dir, name);
const second = place("second"), broken = place("broken"), missing = place("missing");
for (const repo of [second, broken, missing]) {
  git(profile.dir, "init", "-q", "-b", "main", repo);
  for (let n = 0; n < (repo === second ? 1500 : 3); n++) {
    mkdirSync(join(repo, "dir" + n % 30), { recursive: true });
    writeFileSync(join(repo, `dir${n % 30}/file${n}.txt`), Array.from({ length: 40 }, (_, line) => `${n}:${line}`).join("\n") + "\n");
  }
  for (const name of ["staged", "unstaged", "both", "gone", "moved"]) writeFileSync(join(repo, name + ".txt"), Array.from({ length: 30 }, (_, n) => name + n).join("\n") + "\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "checkout", "-qb", "work");
  writeFileSync(join(repo, "committed.txt"), "committed\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "work");
  git(repo, "remote", "add", "origin", "https://github.com/example-invalid/none.git");
}
// Every kind of row the four Changes views tell apart, including an added file deleted again (AD).
appendFileSync(join(second, "staged.txt"), "s\n");
appendFileSync(join(second, "both.txt"), "s\n");
git(second, "mv", "moved.txt", "renamed.txt");
writeFileSync(join(second, "cancelled.txt"), "a\n");
git(second, "add", "-A");
rmSync(join(second, "cancelled.txt"));
appendFileSync(join(second, "both.txt"), "u\n");
appendFileSync(join(second, "unstaged.txt"), "u\n");
rmSync(join(second, "gone.txt"));
writeFileSync(join(second, "untracked.txt"), "new\n");
writeFileSync(join(profile.dir, "settings/settings.toml"), 'theme = "dark"\n[git]\nbranch_prefix = "fixture/"\n');
{
  const db = new Database(profile.file);
  const add = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
  db.transaction(() => {
    for (const [n, repo] of [second, broken, missing].entries()) {
      const slug = ["second", "broken", "missing"][n];
      add("repos", { id: "repo-" + slug, canonical_id: randomUUID(), name: slug, root_path: repo, repo_slug: slug });
      add("workspaces", { id: `ws_${n}23abc-${slug}`, canonical_id: randomUUID(), repo_slug: slug, repo_root: repo, base_branch: "main", status: "in-progress",
        created_at: 10 + n, branch: "work", path: repo, organization_id: n === 1 ? profile.organization : null, placement: "local", title: slug });
      add("chats", { id: "chat-" + slug, folder: repo, workspace_id: `ws_${n}23abc-${slug}`, kind: "chat", title: slug, agent_id: "codex", session_id: "saved" });
    }
    for (let n = 0; n < 60; n++) add("chats", { id: "side-" + n, folder: second, workspace_id: "ws_023abc-second", kind: "chat", title: "Side " + n, agent_id: "claude", session_id: "s" + n });
    // 3,000 rows in turns of ten: a prompt, then the agent's output.
    for (let n = 0; n < 3000; n++) {
      const role = n % 10 ? "agent" : "user", text = `${role} row ${n} ${n % 10 === 5 ? "needle" : ""} ${"lorem ipsum ".repeat(20)}`;
      add("chat_messages", { chat_id: "chat-second", msg_id: "m" + n, ord: n, kind: "text", payload: JSON.stringify({ id: "m" + n, kind: "text", role, text, createdAt: n }),
        content: text, created_at: n, rev: 1001 + n });
    }
    db.exec("UPDATE sync_meta SET next_rev = 5000 WHERE id = 0");
  })();
  db.close();
}
rmSync(missing, { recursive: true });
writeFileSync(join(broken, ".git/HEAD"), "not a ref\n");
const pristine = profile.dir + ".saved";
execFileSync("cp", ["-a", profile.dir, pristine]);

// ── One engine and one desktop ──────────────────────────
const children = new Set();
function run(side, args, pipe, extra) {
  const child = spawn(process.execPath, [join(side, "dist-engine/cli.js"), ...args], {
    cwd: profile.repo, stdio: ["pipe", "pipe", "pipe", pipe ? "pipe" : "ignore"],
    env: { ...profile.env, ZEROS_PTY_HOST_SCRIPT: join(side, "apps/desktop/src/engine/pty/pty-host.cjs"), ...(pipe && { ZEROS_CONTROL_FD: "3" }), ...extra },
  });
  children.add(child);
  child.stderr.resume();
  const exit = once(child, "close").then(([code, signal]) => { children.delete(child); return signal ?? code; });
  const ready = new Promise(done => createInterface({ input: child.stdout }).on("line", line => {
    if (line.includes("Engine ready on port") || line === "Local profile service ready") done(true);
  }));
  const token = pipe && new Promise(done => createInterface({ input: child.stdio[3] }).on("line", line => {
    const message = JSON.parse(line);
    if (message.type === "engine.localAuthority") done(message.token);
    if (message.requestId) child.stdin.write(JSON.stringify({ type: "host.mcpVaultPersisted", requestId: message.requestId, ok: true }) + "\n");
  }));
  if (pipe) child.stdin.write(JSON.stringify({ type: "host.mcpVault", data: {} }) + "\n");
  return { child, exit, ready, token };
}
async function connect(token) {
  const socket = new WebSocket(`ws://127.0.0.1:${profile.port}/ws?token=${encodeURIComponent(token)}`);
  const pending = new Map(), output = new Map();
  const send = fields => {
    const id = randomUUID();
    socket.send(JSON.stringify({ id, timestamp: Date.now(), source: "browser", ...fields }));
    return id;
  };
  await bounded(new Promise((ready, fail) => {
    socket.on("error", fail);
    socket.on("message", frame => {
      const message = JSON.parse(frame);
      if (message.type === "ENGINE_READY") { send({ type: "CONNECTED", capabilities: [], protocolVersion: 3 }); ready(); }
      if (message.type === "PTY_DATA") output.set(message.sessionId, (output.get(message.sessionId) ?? "") + message.data);
      // A refused terminal is answered by its session, not its request.
      pending.get(message.type === "PTY_EXIT" ? message.sessionId : message.requestId)?.(message);
    });
  }), "bridge deadline");
  const ask = (fields, label = fields.op ?? fields.type) => bounded(new Promise(done => {
    if (fields.sessionId) pending.set(fields.sessionId, done);
    pending.set(send(fields), done);
  }), label + " deadline");
  return { socket, send, ask, output, request: (op, params = {}) => ask({ type: "WORKSPACE_REQUEST", op, params }) };
}

// ── What a desktop asks for ─────────────────────────────
const WS = { personal: "ws_123abc-main", organization: profile.feature, cloud: profile.cloud, second: "ws_023abc-second", broken: "ws_123abc-broken", missing: "ws_223abc-missing" };
const reads = [["workspace.list"], ["project.list"], ["chats.list"], ["db.head"], ["workspace.listWorkingDirectories", { workspaceId: WS.personal }]];
for (const [name, workspaceId] of Object.entries({ ...WS, unknown: "ws_none" }))
  reads.push(["workspace.get", { workspaceId }, name], ["workspace.lifecycleStatus", { workspaceId }, name], ["file.tree", { workspaceId }, name],
    ["file.read", { workspaceId, path: "file.txt" }, name], ["file.read", { workspaceId, path: "../outside" }, name + " outside"],
    ["git.status", { workspaceId }, name], ["git.changeCounts", { workspaceId }, name], ["git.changeLineCounts", { workspaceId }, name], ["git.hasChanges", { workspaceId }, name],
    ...[["All", "worktree-vs-base"], ["Uncommitted", "worktree-vs-head"], ["Staged", "index-vs-head"], ["Unstaged", "worktree-vs-index"]]
      .map(([view, mode]) => ["git.diff", { workspaceId, mode, rawPatch: true }, `${name} ${view}`]),
    ["git.log", { workspaceId, limit: 20 }, name], ["git.branches", { workspaceId }, name], ["git.fetch", { workspaceId }, name + " offline"], ["gh.prGet", { workspaceId }, name + " offline"]);
for (const [name, folder] of Object.entries({ personal: profile.repo, organization: profile.tree, second, missing }))
  reads.push(["chats.summariesForFolder", { folder }, name], ["settings.resolve", { repoRoot: folder }, name], ["settings.read", { layer: "repo", repoRoot: folder }, name]);
for (const chatId of ["personal", "organization", "chat-second", "none"])
  reads.push(["messages.window", { chatId, limit: 200 }, chatId], ["messages.prompts", { chatId }, chatId]);
for (const beforeMsgId of ["m2800", "m1500", "m10", "m0", "none"]) reads.push(["messages.windowOlder", { chatId: "chat-second", limit: 200, beforeMsgId }, beforeMsgId]);
reads.push(["messages.search", { query: "needle", limit: 50 }], ["messages.search", { query: "needle", chatId: "chat-second" }, "one chat"], ["db.pull", { since: 3500 }],
  ["settings.read", { layer: "user" }, "user"], ["settings.read", { layer: "bad" }, "bad layer"], ["settings.resolve"], ["gh.authStatus"], ["mcp.organizationStatus"], ["mcp.accounts", { server: profile.server }],
  ["file.read", {}, "no workspace"], ["git.diff", { workspaceId: WS.second, mode: "refs", base: "--bad" }, "bad ref"], ["no.such.op"]);
const writes = [["settings.write", { layer: "user", patch: { git: { branch_prefix: "changed/" } } }], ["settings.read", { layer: "user" }, "after write"],
  ["settings.write", { layer: "repo-local", repoRoot: second, patch: { scripts: { run: "true" } } }, "repo-local"], ["settings.resolve", { repoRoot: second }, "after write"],
  ["settings.write", { layer: "managed", patch: {} }, "managed"],
  ["chats.upsert", { chat: { id: "added", folder: second, title: "added", createdAt: 5, updatedAt: 5 } }], ["chats.upsert", { chat: { id: 1 } }, "invalid"],
  ["chats.setComposerMode", { chatId: "added", folder: second, mode: "design", expectedRevision: 0 }], ["chats.setComposerMode", { chatId: "added", folder: second, mode: "code", expectedRevision: 0 }, "stale"],
  ["workspace.rename", { workspaceId: WS.second, title: "Renamed" }], ["workspace.rename", { workspaceId: WS.cloud, title: "Renamed" }, "cloud"],
  ["git.stage", { workspaceId: WS.second, paths: ["untracked.txt"] }], ["git.status", { workspaceId: WS.second }, "after stage"], ["git.changeCounts", { workspaceId: WS.second }, "after stage"],
  ["chats.delete", { id: "side-3" }], ["chats.list", {}, "after writes"], ["workspace.list", {}, "after writes"]];

// Values a run makes up: they differ between two runs of one build as well.
const steady = value => JSON.stringify(value, (key, item) => {
  if (["id", "requestId", "timestamp", "pid", "source", "boot"].includes(key) && !/^(ws_|m\d|chat|side|repo|personal|organization|added)/.test(String(item)) && item !== profile.cloud) return `<${key}>`;
  if (/(At|_at|revision|mtime|mtimeMs|etag|lastActivity)$/i.test(key) && typeof item === "number" && item > 1e9) return `<${key}>`;
  return item;
});
const median = list => [...list].sort((a, b) => a - b)[list.length >> 1];

async function session(side, mode, { signedOut = false, repeats = 7 } = {}) {
  rmSync(profile.dir, { recursive: true, force: true });
  execFileSync("cp", ["-a", pristine, profile.dir]);
  const answers = {}, times = {};
  const extra = signedOut ? { ZEROS_REQUIRE_ACCOUNT: "1" } : {};
  const tail = ["--root", profile.repo, "--port", profile.port, "--port-span", "1"];
  const command = name => name === "serve" ? ["serve", ...tail] : ["engine", name, "--allow-user-file", ...tail];
  const timed = async (name, work) => {
    const from = performance.now(), value = await work();
    (times[name] ??= []).push(performance.now() - from);
    return value;
  };
  const start = () => timed("start", async () => {
    const owner = run(side, command(mode), mode === "serve", extra);
    check(await bounded(Promise.race([owner.ready, owner.exit.then(() => false)]), "start deadline"), mode + " did not start");
    const desktop = mode === "serve" ? owner : run(side, command("attach"), true, extra);
    return { owner, desktop, token: await bounded(desktop.token, "token deadline") };
  });
  const stop = ({ owner, desktop }, client) => timed("stop", async () => {
    if (mode === "serve") owner.child.kill("SIGTERM");
    else check(await bounded(run(side, command("stop"), false, extra).exit, "stop deadline") === 0, "stop was refused");
    check(await bounded(owner.exit, "exit deadline") === 0, "unclean exit");
    client.socket.terminate();
    desktop.child.kill("SIGKILL");
    await desktop.exit;
  });
  let engine = await start();
  let client = await connect(engine.token);
  const record = async (list, times = 1) => {
    for (const [op, params, note] of list) {
      const name = op + (note ? ` (${note})` : "");
      let reply;
      for (let n = 0; n < times; n++) reply = await timed(name, () => client.request(op, params));
      answers[name] = steady(reply);
    }
  };
  await record(reads, repeats);
  // Switching: what the workspace pane asks for at once, alternating between two projects.
  for (let n = 0; n < repeats * 2; n++) {
    const workspaceId = n % 2 ? WS.personal : WS.second, folder = n % 2 ? profile.repo : second, chatId = n % 2 ? "personal" : "chat-second";
    const replies = await timed("switch project", () => Promise.all([["workspace.get", { workspaceId }], ["file.tree", { workspaceId }], ["git.status", { workspaceId }],
      ["git.changeCounts", { workspaceId }], ["chats.summariesForFolder", { folder }], ["messages.window", { chatId, limit: 200 }], ["settings.resolve", { repoRoot: folder }]]
      .map(([op, params]) => client.request(op, params))));
    answers["switch project " + n % 2] = steady(replies);
  }
  // A terminal outlives the window that opened it.
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const open = (cwd = second, id = sessionId) => timed("terminal open", () => client.ask({ type: "PTY_CREATE", sessionId: id, cwd, cols: 100, rows: 24 }));
  const created = await open();
  answers["terminal open"] = steady({ ...created, replay: undefined });
  client.send({ type: "PTY_WRITE", sessionId, data: "PS1=; echo kept-$((40+2))\r" });
  for (let n = 0; n < 200 && !client.output.get(sessionId)?.includes("kept-42"); n++) await wait(25);
  client.socket.terminate();
  client = await connect(engine.token);
  const again = await timed("terminal reattach", () => client.ask({ type: "PTY_CREATE", sessionId, cwd: second, cols: 100, rows: 24 }));
  answers["terminal reattach"] = JSON.stringify([again.type, again.reattached, again.pid === created.pid, again.cwd, again.replay?.includes("kept-42"), Object.keys(again).sort()]);
  answers["terminal list"] = JSON.stringify((await client.ask({ type: "PTY_LIST" })).terminals.map(row => [row.sessionId, row.cwd, Object.keys(row)]));
  answers["terminal (missing folder)"] = steady({ ...await open(missing, randomUUID()), sessionId: "", replay: undefined });
  client.send({ type: "PTY_KILL", sessionId });
  await record(writes);
  await stop(engine, client);
  engine = await start();
  client = await connect(engine.token);
  await record([["chats.list", {}, "after restart"], ["workspace.list", {}, "after restart"], ["settings.resolve", { repoRoot: second }, "after restart"], ["messages.window", { chatId: "chat-second", limit: 200 }, "after restart"]]);
  await stop(engine, client);
  const db = new Database(profile.file, { readonly: true });
  answers["stored tables"] = JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").raw().all());
  for (const table of ["repos", "workspaces", "chats", "chat_messages", "mcp_servers", "mcp_accounts"])
    answers["stored " + table] = JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all().map(row => steady(row)));
  db.close();
  return { answers, times: Object.fromEntries(Object.entries(times).map(([name, list]) => [name, median(list)])) };
}

let failed = false;
try {
  const signedOut = launch === "signed-out", mode = signedOut ? "serve" : launch, runs = { before: [], after: [] };
  const report = line => console.log(`[${launch}] ${line}`);
  for (let round = 0; round < Number(roundCount); round++)
    for (const side of round % 2 ? ["after", "before"] : ["before", "after"]) runs[side].push(await session(sides[side], mode, { signedOut }));
  const names = [...new Set([...runs.before, ...runs.after].flatMap(run => Object.keys(run.answers)))];
  const both = name => [runs.before, runs.after].map(list => [...new Set(list.map(run => run.answers[name]))]);
  for (const name of names) {
    const [a, b] = both(name);
    if (a.length === 1 && b.length === 1 && a[0] === b[0]) continue;
    failed = true;
    const [x = "", y = ""] = a.length > 1 ? a : b.length > 1 ? b : [a[0], b[0]];
    let at = 0;
    while (x[at] === y[at] && at < x.length) at++;
    report(`${a.length > 1 || b.length > 1 ? "varies within one build" : "DIFFERS"}: ${name}`);
    for (const text of [x, y]) console.log("    " + text.slice(Math.max(0, at - 80), at + 160));
  }
  const codes = names.flatMap(name => {
    const code = /^\{"type":"(?:WORKSPACE_ERROR|PTY_EXIT)".*?(?:"code":"([^"]*)"|$)/.exec(runs.before[0].answers[name]);
    return code ? [`${name}: ${code[1] ?? "refused"}`] : [];
  });
  report(`${names.length} answers compared, ${codes.length} of them errors:`);
  console.log("    " + codes.join("\n    "));
  if (Number(roundCount) >= 6) for (const name of Object.keys(runs.before[0].times)) {
    const [a, b] = [runs.before, runs.after].map(list => list.map(run => run.times[name]).sort((x, y) => x - y));
    const ratio = median(b) / median(a), apart = b[0] > a.at(-1) || b.at(-1) < a[0];
    const moved = ratio > 1.1 || ratio < 0.9;
    console.log(`    ${name}: ${median(a).toFixed(2)} → ${median(b).toFixed(2)} ms (${a[0].toFixed(2)}–${a.at(-1).toFixed(2)}, ${b[0].toFixed(2)}–${b.at(-1).toFixed(2)})${moved ? apart ? " MOVED" : " over 10%, ranges overlap" : ""}`);
  }
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
