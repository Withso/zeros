// Disposable populated profiles, the built engine and the host package's own
// entry, for the smoke-profile-*.mjs scripts.
// Linux only. The fixture must never write to a developer's login Keychain.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { register } from "tsx/esm/api";
import { WebSocket } from "ws";

if (process.platform !== "linux") throw new Error("Use a disposable Linux test profile.");
const unregister = register();
const engine = "../apps/desktop/src/engine/";
const { MIGRATIONS, latestSchemaVersion } = await import(engine + "db/migrations.ts");
const { migrationBackups } = await import(engine + "db/migration-backup.ts");
const { ensureHostIdentity, hostMigrations, latestHostSchemaVersion, readHostIdentity } = await import(engine + "host/host-db.ts");
const { HostReceiptLedger } = await import(engine + "host/receipt-ledger.ts");
const { HostWorkspaceBindings } = await import(engine + "host/bindings.ts");
const { HostRepositories } = await import(engine + "host/repositories.ts");
const { protectedHostKeys } = await import(engine + "host/protected-host.ts");
const { loadHostUnlock, storeHostUnlock } = await import(engine + "host/unlock-store.ts");
await unregister();

// The oldest schemas that hold everything the fixture stores.
export const ZEROS_FROM = 53, HOST_FROM = 16;
export { migrationBackups };
export const ZEROS = latestSchemaVersion(), HOST = latestHostSchemaVersion();
export const root = realpathSync(mkdtempSync("/tmp/zr-"));
const children = new Set();

class FixtureError extends Error {}
export function check(value, message) { if (!value) throw new FixtureError(message); }
export async function bounded(promise, message, ms = 30000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, fail) => { timer = setTimeout(() => fail(new FixtureError(message)), ms); })]);
  } finally { clearTimeout(timer); }
}

// ── The programs under test ─────────────────────────────
// A later release is this build with one more migration.
const later = (version, sql) => `{ version: ${version}, name: "later release", up: ${JSON.stringify(sql)}, sql: ${JSON.stringify(sql)} }`;
const GOOD = "ALTER TABLE chats ADD COLUMN later TEXT NOT NULL DEFAULT 'added'";
const HOST_GOOD = "ALTER TABLE host_repositories ADD COLUMN later TEXT NOT NULL DEFAULT 'added'";
const BROKEN = "; UPDATE schema_migrations SET name = missing_function(name)";
function patched(source, anchor, insert) {
  check(source.split(anchor).length === 2, "migration list not found in the build");
  return source.replace(anchor, () => anchor + insert);
}
/** Set by runCases before any case runs. */
export let built;
async function programs() {
  const dir = join(root, "build");
  mkdirSync(dir);
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
  for (const name of ["sass-host.cjs", "host-process-supervisor.mjs"]) copyFileSync(join("dist-engine", name), join(dir, name));
  const local = readFileSync("dist-engine/cli.js", "utf8");
  const bundle = await build({
    entryPoints: ["apps/desktop/src/internal-host-entry.ts"], platform: "node", target: "node24", bundle: true, write: false, format: "cjs",
    alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" }, logLevel: "error",
    external: ["bun:sqlite", "@cursor/sdk", "better-sqlite3", "node-pty"],
    define: { "import.meta.url": "entryUrl", __ZEROS_HOST_PACKAGE__: "true", __ZEROS_INTERNAL_CURSOR__: "false",
      __ZEROS_INTERNAL_CURSOR_SANDBOX__: "false", __ZEROS_INTERNAL_CLAUDE__: "false", __ZEROS_INTERNAL_CODEX__: "false" },
    banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
  });
  const host = bundle.outputFiles[0].text;
  const zerosList = /\bMIGRATIONS = \[/.exec(local)[0], hostList = /\bHOST_MIGRATIONS = Object\.freeze\(\[/.exec(host)[0];
  const write = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  return {
    local: write("local.js", local),
    localBroken: write("local-broken.js", patched(local, zerosList, later(ZEROS + 1, GOOD + BROKEN) + ",")),
    localLater: write("local-later.js", patched(local, zerosList, later(ZEROS + 1, GOOD) + ",")),
    host: write("host.cjs", host),
    hostBroken: write("host-broken.cjs", patched(host, hostList, later(HOST + 1, HOST_GOOD + BROKEN) + ",")),
    hostLater: write("host-later.cjs", patched(host, hostList, later(HOST + 1, HOST_GOOD) + ",")),
    kill: write("kill.cjs", KILL),
  };
}

// Preloaded into the program: SIGKILL at one named step of the upgrade.
const KILL = `
const { Worker, isMainThread, workerData } = require("node:worker_threads");
const fs = require("node:fs"), net = require("node:net");
const [step, name] = (process.env.ZEROS_KILL_AT || "").split(":");
delete process.env.ZEROS_KILL_AT;
const die = () => { fs.writeSync(1, "\\nkilled at step\\n"); process.kill(process.pid, "SIGKILL"); };
if (isMainThread && step) {
  const { prototype } = require("better-sqlite3");
  const { prepare, exec } = prototype;
  const ours = db => db.name.endsWith("/" + name);
  prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (sql !== "VACUUM INTO ?" || !ours(this)) return statement;
    return { run: file => {
      if (step === "before-backup") die();
      if (step === "during-backup") {
        const ready = new Int32Array(new SharedArrayBuffer(4));
        new Worker(\`
          const { workerData: { file, ready, pid } } = require("node:worker_threads"), fs = require("node:fs");
          Atomics.store(ready, 0, 1); Atomics.notify(ready, 0);
          for (;;) {
            const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
            if (size > 1 << 20) { fs.writeSync(1, "\\\\nkilled at step\\\\n"); process.kill(pid, "SIGKILL"); }
          }\`, { eval: true, execArgv: [], workerData: { file, ready, pid: process.pid } });
        Atomics.wait(ready, 0, 0);
      }
      return statement.run(file);
    } };
  };
  const last = { "zeros.db": /CREATE TABLE session_records/, "host.db": /ADD COLUMN workspace_scope/ }[name];
  prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (step === "during-migration" && ours(this) && last.test(sql)) die();
    return result;
  };
  if (step === "before-marker") {
    const open = fs.openSync;
    fs.openSync = (file, ...rest) => /ledger\\.json\\..+\\.tmp$/.test(String(file)) ? die() : open(file, ...rest);
  }
  if (step === "before-serve") net.Server.prototype.listen = die;
}
`;

// ── A populated older profile ───────────────────────────
function run(cwd, ...args) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}
function schemaAt(db, migrations, version, sql) {
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  for (const m of migrations.filter(item => item.version <= version)) {
    // Schema 21 as released already has the column schema 22 repairs.
    if (sql(m)) db.exec(sql(m));
    db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(m.version, m.name);
  }
}

/** Both owners, both placements, and everything the profile's own rows point at. */
function checkoutAndRows(dir, dbFile, workspaces, { large = false } = {}) {
  const repo = join(dir, "repo"), tree = join(workspaces, "feature");
  run(dir, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "file.txt"), "fixture-content");
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "base");
  run(repo, "worktree", "add", "-q", "-b", "feature", tree);
  const design = join(tree, "Product - Design");
  mkdirSync(join(design, "meta"), { recursive: true });
  mkdirSync(join(design, "page-1"));
  writeFileSync(join(design, "meta/design.toml"), 'format = "zeros-design"\nversion = 3\nid = "design_pages"\ncanvas = "canvas.json"\n');
  writeFileSync(join(design, "meta/canvas.json"), JSON.stringify({ version: 2, id: "main", title: "Product",
    pages: [{ id: "screens", title: "Screens", folder: "page-1", frames: ["home"] }],
    frames: { home: { kind: "html", source: "page-1/home.html", title: "Home", x: 0, y: 0, width: 390, height: 844 } } }));
  writeFileSync(join(design, "page-1/home.html"), "<main>unsaved design edit</main>");
  const attachment = ".zeros/context-graph/attachments/note/note.txt";
  mkdirSync(join(tree, dirname(attachment)), { recursive: true });
  writeFileSync(join(tree, attachment), "attached note");

  const ids = { project: "repo-" + createHash("sha256").update(repo).digest("hex").slice(0, 12), feature: "ws_456def-feature", cloud: randomUUID(),
    organization: randomUUID(), server: randomUUID(), account: randomUUID(), replica: randomUUID() };
  const db = new Database(dbFile);
  db.pragma("journal_mode = WAL");
  db.transaction(() => {
    schemaAt(db, MIGRATIONS, ZEROS_FROM, m => m.version !== 22 && m.up);
    const add = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
    add("repos", { id: ids.project, canonical_id: randomUUID(), name: "web", root_path: repo, repo_slug: "web" });
    const workspace = { canonical_id: "", repo_slug: "web", repo_root: repo, base_branch: "main", status: "in-progress", created_at: 1 };
    add("workspaces", { ...workspace, id: "ws_123abc-main", canonical_id: randomUUID(), branch: "main", path: repo, organization_id: null, placement: "local", title: "personal" });
    add("workspaces", { ...workspace, id: ids.feature, canonical_id: randomUUID(), branch: "feature", path: tree, organization_id: ids.organization, placement: "local", title: "organization" });
    add("workspaces", { ...workspace, id: ids.cloud, canonical_id: ids.cloud, branch: "cloud", path: `cloud://${ids.organization}/${ids.cloud}`, organization_id: ids.organization, placement: "cloud" });
    for (const [id, folder, owner] of [["personal", repo, "ws_123abc-main"], ["organization", tree, ids.feature]])
      add("chats", { id, folder, workspace_id: owner, kind: "chat", title: id, agent_id: "claude", session_id: "saved-" + id });
    const message = (chat, ord, text, extra) => add("chat_messages", { chat_id: chat, msg_id: `${chat}-${ord}`, ord, kind: "text",
      payload: JSON.stringify({ id: `${chat}-${ord}`, kind: "text", role: "user", text, createdAt: ord, ...extra }), content: text, created_at: ord, rev: ord });
    message("personal", 1, "acknowledged personal");
    message("organization", 2, "acknowledged organization", { attachments: [
      { kind: "text", name: "note.txt", mimeType: "text/plain", attachmentId: "note", diskPath: attachment }] });
    if (large) for (let n = 0; n < 60; n++) message("personal", 10 + n, "x".repeat(500_000));
    db.exec("UPDATE sync_meta SET next_rev = 1000 WHERE id = 0");
    add("mcp_servers", { id: ids.server, name: "docs", transport: "http", auth: "oauth", url: "https://example.invalid", source: "added" });
    add("mcp_accounts", { id: ids.account, server_id: ids.server });
    add("mcp_account_repos", { server_id: ids.server, repo_id: ids.project, account_id: ids.account });
    add("cloud_device_registrations", { account_user_id: "user_fixture", device_id: randomUUID(), key_version: 1, public_key: "p".repeat(43),
      key_fingerprint: "f".repeat(64), registered_at: 1, updated_at: 1 });
    add("cloud_record_sync_state", { workspace_id: ids.cloud, remote_revision: 4, local_head_revision: 4, manifest_sha256: "a".repeat(64), updated_at: 1 });
  })();
  db.close();
  return { repo, tree, attachment, ...ids };
}

export const KEPT = ["repos", "workspaces", "chats", "chat_messages", "mcp_servers", "mcp_accounts", "mcp_account_repos",
  "cloud_device_registrations", "cloud_record_sync_state"];
const HOST_KEPT = ["remote_receipts", "remote_workspace_bindings", "host_ledger_identity", "host_identity", "host_repositories", "host_device_key", "host_sealed_keys"];
/** Every row, by the columns the older release knew. */
export function rows(file, tables, columns) {
  const db = new Database(file, { readonly: true });
  try {
    return Object.fromEntries(tables.map(table => {
      const names = columns?.[table] ?? db.pragma(`table_info(${table})`).map(column => column.name);
      return [table, { names, rows: db.prepare(`SELECT ${names} FROM ${table} ORDER BY 1, 2`).raw().all() }];
    }));
  } finally { db.close(); }
}
export function sameRows(before, file, message, except = () => false) {
  const after = rows(file, Object.keys(before), Object.fromEntries(Object.entries(before).map(([table, { names }]) => [table, names])));
  for (const [table, { names, rows: kept }] of Object.entries(before))
    for (const [index, row] of kept.entries())
      check(after[table].rows.some(found => isDeepStrictEqual(found.filter((_, i) => !except(table, names[i], row[0])), row.filter((_, i) => !except(table, names[i], row[0])))),
        `${message}: ${table} row ${index + 1}`);
}
export function version(file) {
  const db = new Database(file, { readonly: true });
  try {
    check(db.pragma("integrity_check", { simple: true }) === "ok", basename(file) + " is damaged");
    return db.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get();
  } finally { db.close(); }
}
/** Copies made so far are whole and hold the older schema; `none` before the first one finishes. */
export function copies(file, from, atLeast = 1) {
  const made = migrationBackups(file);
  check(made.length >= atLeast && made.length <= 2, basename(file) + " recovery copies");
  for (const copy of made) check(version(copy) === from, basename(file) + " copy is not the older profile");
  return made;
}
/** The documented restore: stopped, with the newer database and both sidecars set aside together. */
export function restore(file, copy) {
  const aside = file + ".newer";
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(file + suffix)) renameSync(file + suffix, aside + suffix);
  copyFileSync(copy, file);
  return aside;
}
export const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");

// ── Running a program ───────────────────────────────────
export function start(program, args, env, killAt, pipe) {
  const child = spawn(process.execPath, [...(killAt ? ["--require", built.kill] : []), program, ...args], {
    env: { ...env, ...(killAt && { ZEROS_KILL_AT: killAt }), ...(pipe && { ZEROS_CONTROL_FD: "3" }) }, cwd: "/", stdio: ["pipe", "pipe", "pipe", pipe ? "pipe" : "ignore"],
  });
  children.add(child);
  const lines = [];
  const seen = text => new Promise(found => {
    if (lines.some(line => line.includes(text))) found(true);
    createInterface({ input: child.stdout }).on("line", line => { lines.push(line); if (line.includes(text)) found(true); });
  });
  const said = [];
  createInterface({ input: child.stderr }).on("line", line => { said.push(line); if (said.length > 8) said.shift(); });
  const exit = once(child, "close").then(([code, signal]) => { children.delete(child); return signal ?? code; });
  return { child, exit, lines, seen, said };
}
/** Waits until `proc` serves. One that ended says how, in its own last words. */
async function serving(proc, text, name) {
  const code = await bounded(Promise.race([proc.seen(text).then(() => undefined), proc.exit]), name + " deadline");
  check(code === undefined, `the ${name} did not start: it ended with ${code}\n${[...proc.lines.slice(-4), ...proc.said].join("\n")}`);
}
export async function killed(program, args, env, killAt) {
  const proc = start(program, args, env, killAt);
  const step = proc.seen("killed at step");
  check(await bounded(proc.exit, killAt + " did not end") === "SIGKILL" && await bounded(step, killAt + " step", 1000), killAt + " was not reached");
}
/** Whether a running owner ends by itself, reporting a failure. */
async function stoppedItself(proc) {
  const code = await bounded(proc.exit, "still running", 8000).catch(() => 0);
  return typeof code === "number" && code !== 0;
}
export async function refused(program, args, env, message) {
  const code = await bounded(start(program, args, env).exit, message + " deadline");
  check(typeof code === "number" && code !== 0, message);
}

// ── Local profile ───────────────────────────────────────
export async function localProfile(name, options) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const folder of ["home", "tmp", "data", "settings", "workspaces", "data/provider-accounts"]) mkdirSync(join(dir, folder), { mode: 0o700 });
  const file = join(dir, "data/zeros.db");
  const world = checkoutAndRows(dir, file, join(dir, "workspaces"), options);
  writeFileSync(join(dir, "data/provider-accounts/sealed"), randomBytes(64), { mode: 0o600 });
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = String(server.address().port);
  await new Promise(closed => server.close(closed));
  const env = {
    HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"), LANG: "C.UTF-8", CI: "true", SHELL: "/bin/bash", PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    ZEROS_PTY_HOST_RUNTIME: process.execPath, ZEROS_PTY_HOST_SCRIPT: resolve("apps/desktop/src/engine/pty/pty-host.cjs"),
    ZEROS_DATA_DIR: join(dir, "data"), ZEROS_USER_SETTINGS_DIR: join(dir, "settings"), ZEROS_WORKSPACES_DIR: join(dir, "workspaces"),
    ZEROS_DEV: "1", ZEROS_CHANNEL: "dev", ZEROS_INSTANCE: createHash("sha256").update(world.repo).digest("hex").slice(0, 16),
    ZEROS_LOCAL_DEVELOPMENT: "1", ZEROS_REQUIRE_ACCOUNT: "0", ZEROS_ENGINE_BASE_PORT: port,
  };
  const args = command => ["engine", command, "--allow-user-file", "--root", world.repo, "--port", port, "--port-span", "1"];
  return { dir, file, port, env, args, before: rows(file, KEPT), credential: digest(join(dir, "data/provider-accounts/sealed")), ...world };
}

/** The backup fixture has 30 MB of prompts. Read them through the desktop's
 * cursor, keeping each reply below the bridge limit even for that profile. */
async function checkMessages(request, { names, rows }, chatId) {
  const [chat, order, id, body] = ["chat_id", "ord", "msg_id", "payload"].map(name => names.indexOf(name));
  const expected = rows.filter(row => row[chat] === chatId).sort((a, b) => a[order] - b[order]);
  const params = { chatId, limit: 16 };
  let { messages } = await request("messages.window", params);
  while (messages.length) {
    for (const { msgId, payload } of messages.toReversed()) {
      const row = expected.pop();
      check(row && row[id] === msgId && row[body] === payload, chatId + " message changed or out of order");
    }
    ({ messages } = await request("messages.windowOlder", { ...params, beforeMsgId: messages[0].msgId }));
  }
  check(expected.length === 0, chatId + " messages missing");
}

/** Serves with `program`, reads the profile through the bridge as a desktop does, and runs `work` before it stops. */
export async function serveLocal(profile, program, work = () => {}, { crash = false, lost = false, extra = [] } = {}) {
  const owner = start(program, profile.args("start"), profile.env);
  await serving(owner, "Local profile service ready", "engine");
  const desktop = start(program, profile.args("attach"), profile.env, undefined, true);
  // A case that kills the engine can end this process before it reads the answer below.
  desktop.child.stdin.on("error", () => {});
  desktop.child.stdin.write(JSON.stringify({ type: "host.mcpVault", data: {} }) + "\n");
  const token = await bounded(new Promise(found => createInterface({ input: desktop.child.stdio[3] }).on("line", line => {
    const message = JSON.parse(line);
    if (message.type === "engine.localAuthority") found(message.token);
    // The desktop keeps the vault in its own encrypted storage; an unconfirmed save blocks a clean stop.
    if (message.requestId) desktop.child.stdin.write(JSON.stringify({ type: "host.mcpVaultPersisted", requestId: message.requestId, ok: true }) + "\n");
  })), "attachment deadline");
  const socket = new WebSocket(`ws://127.0.0.1:${profile.port}/ws?token=${encodeURIComponent(token)}`);
  const pending = new Map();
  const send = fields => {
    const id = randomUUID();
    socket.send(JSON.stringify({ id, timestamp: Date.now(), source: "browser", ...fields }));
    return id;
  };
  try {
    await bounded(new Promise((ready, fail) => {
      socket.on("error", fail);
      socket.on("message", frame => {
        const message = JSON.parse(frame);
        if (message.type === "ENGINE_READY") { send({ type: "CONNECTED", capabilities: [], protocolVersion: 3 }); ready(); }
        pending.get(message.requestId)?.(message);
      });
    }), "bridge deadline");
    const request = async (op, params = {}) => {
      const reply = await bounded(new Promise(done => pending.set(send({ type: "WORKSPACE_REQUEST", op, params }), done)), op + " deadline");
      check(reply.type === "WORKSPACE_RESPONSE", op + " failed");
      return reply.result;
    };
    const { workspaces } = await request("workspace.list");
    const owned = id => workspaces.find(row => row.id === id);
    check(owned(profile.feature)?.organizationId === profile.organization && owned(profile.feature).placement === "local", "organization-local workspace");
    check(owned("ws_123abc-main") && !owned("ws_123abc-main").organizationId, "Personal workspace");
    check(owned(profile.cloud)?.placement === "cloud", "cloud workspace");
    const { chats } = await request("chats.list");
    for (const id of ["personal", "organization", ...extra]) check(chats.some(chat => chat.id === id), id + " chat is missing");
    for (const id of ["personal", "organization"])
      await checkMessages(request, profile.before.chat_messages, id);
    for (const [path, text] of [[profile.attachment, "attached note"], ["Product - Design/page-1/home.html", "unsaved design edit"]])
      check(JSON.stringify(await request("file.read", { workspaceId: profile.feature, path })).includes(text), basename(path));
    await work(request);
    if (lost) {
      check(await stoppedItself(owner), "the engine kept running without its storage");
      return;
    }
    if (crash) {
      owner.child.kill("SIGKILL");
      await owner.exit;
    } else {
      check(await bounded(start(program, profile.args("stop"), profile.env).exit, "stop deadline") === 0, "the engine did not stop");
      check(await bounded(owner.exit, "engine exit") === 0, "unclean engine exit");
    }
  } finally {
    socket.terminate();
    desktop.child.kill("SIGKILL");
    await desktop.exit;
  }
  check(digest(join(profile.dir, "data/provider-accounts/sealed")) === profile.credential, "a provider credential changed");
  const key = digest(join(profile.dir, "data/engine-service/desktop.key"));
  check(!profile.key || profile.key === key, "the sealed attachment key was replaced");
  profile.key = key;
}
export const writeChat = (profile, id) => async request =>
  check((await request("chats.upsert", { chat: { id, folder: profile.repo, title: id, createdAt: 5, updatedAt: 5 } })).ok, "write was not acknowledged");

// ── Host profile ────────────────────────────────────────
export async function hostProfile(name, { marker = true, ...options } = {}) {
  const dir = join(root, name), profile = join(dir, "p");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const folder of ["home", "p", "p/data", "p/state", "p/workspaces", "p/runtime"]) mkdirSync(join(dir, folder), { mode: 0o700 });
  const file = join(profile, "data/zeros.db"), hostFile = join(profile, "data/host.db");
  const world = checkoutAndRows(dir, file, join(profile, "workspaces"), options);
  const db = new Database(hostFile), bootId = randomUUID(), ledgerId = randomUUID();
  db.pragma("journal_mode = WAL");
  db.transaction(() => schemaAt(db, hostMigrations(), HOST_FROM, m => m.sql))();
  db.prepare("INSERT INTO host_ledger_identity (singleton, ledger_id, created_at) VALUES (1, ?, 1)").run(ledgerId);
  const identity = ensureHostIdentity(db);
  const unlock = randomBytes(32);
  const invitation = protectedHostKeys(db, unlock, "provision").invitationKey.toString("hex");
  const storage = await storeHostUnlock({ layout: { root: profile } }, identity.profileId, unlock);
  new HostRepositories(db, { profileRoot: profile, desktopRoots: [] }).approve("web", world.repo);
  const binding = { ...identity, workspaceId: randomUUID(), repositoryId: "web", nativeWorkspaceId: world.feature };
  new HostWorkspaceBindings(db).create(binding);
  const ledger = new HostReceiptLedger(db, bootId);
  const receipt = () => ({ ...identity, controllerId: randomUUID(), operationId: randomUUID(), payloadDigest: "a".repeat(64), recordedAt: 1, state: "accepted",
    target: { kind: "workspace", repositoryId: "web", nativeWorkspaceId: world.feature, bindingGeneration: 1 } });
  const done = receipt(), open = receipt();
  ledger.claim(done);
  ledger.settle(done.operationId, "succeeded", 2, { result: { saved: true } });
  ledger.claim(open);
  if (options.large) db.prepare(`INSERT INTO host_transcript (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    SELECT ?, 1, 'chat', i, 'turn', 'text', hex(randomblob(50000)), 1 FROM n`).run(binding.workspaceId);
  db.close();
  const markerFile = join(profile, "runtime/ledger.json");
  if (marker) writeFileSync(markerFile, JSON.stringify({ version: 1, ledgerId, initializedBy: bootId, initializedAt: 1 }), { mode: 0o600 });
  const env = { HOME: join(dir, "home"), LANG: "C.UTF-8", CI: "true", PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
  return { profile, file, hostFile, markerFile, ledgerId, env, identity, unlock, invitation, storage, done, open,
    before: rows(file, KEPT), hostBefore: rows(hostFile, HOST_KEPT) };
}
export const hostArgs = (host, verb = "start", ...more) => ["host", verb, "--profile", host.profile, ...more];
export const stored = host => hostArgs(host, "start", "--stored-unlock");

export async function serveHostProfile(host, program, { crash = false, lost = false, work = () => {} } = {}) {
  const proc = start(program, stored(host), host.env);
  await serving(proc, "Zeros host is running", "host");
  const status = start(program, hostArgs(host, "status", "--json"), host.env);
  await status.seen('"running":true');
  check(await status.exit === 0 && JSON.parse(status.lines[0]).hostId === host.identity.hostId, "host identity changed");
  await work();
  if (lost) {
    check(await stoppedItself(proc), "the host kept running without its storage");
    return;
  }
  proc.child.kill(crash ? "SIGKILL" : "SIGTERM");
  check(await bounded(proc.exit, "host exit") === (crash ? "SIGKILL" : 0), "unclean host exit");
}
// The run that ended can no longer finish an open receipt, so it reads unknown and is never run again.
export const settledOpen = host => (table, column, id) =>
  table === "remote_receipts" && id === host.open.operationId && ["state", "recorded_at"].includes(column);
export async function checkHost(host) {
  check(version(host.hostFile) === HOST && version(host.file) === ZEROS, "the host did not finish the upgrade");
  sameRows(host.before, host.file, "after the host restart");
  sameRows(host.hostBefore, host.hostFile, "after the host restart", settledOpen(host));
  check(JSON.parse(readFileSync(host.markerFile, "utf8")).ledgerId === host.ledgerId, "the marker names another ledger");
  const db = new Database(host.hostFile);
  try {
    const ledger = new HostReceiptLedger(db, randomUUID());
    check(isDeepStrictEqual(ledger.get(host.done.operationId)?.outcome, { result: { saved: true } }), "a finished operation lost its receipt");
    check(ledger.get(host.open.operationId)?.state === "unknown", "an interrupted operation could run again");
    const key = await loadHostUnlock(host.profile, readHostIdentity(db).profileId);
    check(key.ok && key.key.equals(host.unlock), "the stored unlock key changed");
    check(protectedHostKeys(db, key.key, "resume").invitationKey.toString("hex") === host.invitation, "the sealed host keys changed");
  } finally { db.close(); }
}

function withLedger(file, work) {
  const db = new Database(file);
  try { return work(new HostReceiptLedger(db, randomUUID())); } finally { db.close(); }
}
export const writeReceipt = (file, receipt) => withLedger(file, ledger => {
  ledger.claim(receipt);
  ledger.settle(receipt.operationId, "succeeded", 3);
});
export const hasReceipt = (file, receipt) => withLedger(file, ledger => ledger.get(receipt.operationId)?.state === "succeeded");

/** Runs `[title, work]` cases four at a time, removes everything they made and reports without any stored value. */
export async function runCases(label, cases, summary) {
  const failures = [], began = Date.now(), queue = [...cases];
  try {
    built = await programs();
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next; (next = queue.shift());) {
        const [title, work] = next;
        try { await work(); console.log(`[${label}] passed: ${title}`); } catch (error) {
          failures.push(title);
          console.error(`[${label}] failed: ${title} (${error instanceof FixtureError ? error.message : error.name})`);
        }
      }
    }));
    console.log(`[${label}] ${cases.length - failures.length} of ${cases.length} passed in ${Math.round((Date.now() - began) / 1000)} s${summary}.`);
  } finally {
    if (failures.length) process.exitCode = 1;
    for (const child of children) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
}
