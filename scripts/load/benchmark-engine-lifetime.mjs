// node scripts/load/benchmark-engine-lifetime.mjs [--reference DIR] [--candidate DIR] [--samples 5]
// DIR is a trusted built checkout or Mac Contents/Resources. Use --bundle explicitly
// for engineering runs against dist-engine/cli.js. No builds or downloads here.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once, on } from "node:events";
import {
  accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { WebSocket } from "ws";

const chatId = "bench-chat";
const title = "Local history";
const content = "engine benchmark\n";
const messageCount = 2000;
const windowSize = 200;
const repeats = 5;

class BenchmarkError extends Error {}
function check(ok, reason) {
  if (!ok) throw new BenchmarkError(reason);
}

export function benchmarkOptions(args) {
  const { values } = parseArgs({ args, options: {
    candidate: { type: "string", default: fileURLToPath(new URL("../../", import.meta.url)) },
    reference: { type: "string" }, bundle: { type: "boolean" },
    samples: { type: "string", default: "5" },
  } });
  check(/^([1-9]|1[0-9]|20)$/.test(values.samples), "Expected --samples 1 to 20");
  check(values.candidate.trim() && (values.reference === undefined || values.reference.trim()), "Expected a build directory");
  return { ...values, samples: Number(values.samples) };
}

function executable(label, dir, bundle) {
  const root = resolve(dir);
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  check(bundle || (process.platform === "darwin" && arch), "Mac required for packaged runs. Use --bundle for engineering");
  const name = "zeros-engine-" + arch + "-apple-darwin";
  const resources = !bundle && existsSync(join(root, "watch-host.cjs"));
  const engine = bundle ? join(root, "dist-engine/cli.js")
    : resources ? join(root, existsSync(join(root, "zeros-engine")) ? "zeros-engine" : name)
    : join(root, "binaries", name);
  const watch = join(root, resources ? "watch-host.cjs" : "apps/desktop/src/engine/git/watch-host.cjs");
  try {
    accessSync(engine, bundle ? constants.R_OK : constants.X_OK);
    accessSync(watch, constants.R_OK);
  } catch {
    throw new BenchmarkError(label + " requires a built engine and watch host");
  }
  return { label, engine, watch, command: bundle ? process.execPath : engine, args: bundle ? [engine] : [] };
}

// The login shell, Git and legacy history import must never inherit the caller's profile.
export function engineEnvironment(root) {
  return {
    HOME: join(root, "home"), CFFIXED_USER_HOME: join(root, "home"), TMPDIR: join(root, "tmp"),
    PATH: "/usr/bin:/bin", LANG: "C.UTF-8", SHELL: "/bin/bash",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    ZEROS_DATA_DIR: join(root, "data"), ZEROS_USER_SETTINGS_DIR: join(root, "settings"),
    ZEROS_WORKSPACES_DIR: join(root, "workspaces"), ZEROS_REQUIRE_ACCOUNT: "0",
    ZEROS_RUNTIME_MODE: "packaged", ZEROS_DEV: "0", ZEROS_PTY_HOST_RUNTIME: process.execPath,
  };
}

function message(id) {
  const role = id % 2 ? "user" : "assistant";
  const payload = JSON.stringify({ role, text: "Synthetic Local message " + id });
  return { msgId: "message-" + id, kind: "text", createdAt: id, payload };
}

const expected = Array.from({ length: windowSize }, (_, i) => message(messageCount - windowSize + i + 1));
export function verifyHistory(rows) {
  check(isDeepStrictEqual(rows, expected), "Unexpected history window");
}

// Local messages are persisted on emit. Seed only the stopped fixture so no agent runs.
function seedHistory(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN");
    const insert = db.prepare(`INSERT INTO chat_messages
      (chat_id, msg_id, ord, kind, payload, created_at, content, rev)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const next = db.prepare("UPDATE sync_meta SET next_rev = next_rev + 1 WHERE id = 0 RETURNING next_rev - 1 AS rev");
    for (let id = 1; id <= messageCount; id++) {
      const row = message(id);
      insert.run(chatId, row.msgId, id, row.kind, row.payload, id, JSON.parse(row.payload).text, next.get().rev);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

async function history(request) {
  const start = performance.now();
  const { messages } = await request("messages.window", { chatId, limit: windowSize });
  const latency = performance.now() - start;
  verifyHistory(messages);
  return latency;
}

export async function readSnapshot(request, repo, populated) {
  const { workspaces } = await request("workspace.list");
  check(workspaces.length === 1 && workspaces[0].id === "local-main", "Unexpected workspace");
  const file = await request("file.read", { workspaceId: workspaces[0].id, path: "file.txt" });
  check(file.content === content, "Unexpected file");
  const { chats } = await request("chats.list");
  check(populated ? chats.length === 1 && chats[0].id === chatId && chats[0].folder === repo &&
    chats[0].title === title : chats.length === 0, "Unexpected chat");
  if (populated) await history(request);
}

export function summarize(rows) {
  return Object.fromEntries(Object.keys(rows[0]).map(key => {
    const values = rows.flatMap(row => row[key]).sort((a, b) => a - b);
    const n = values.length;
    const rank = fraction => Number(values[Math.ceil(n * fraction) - 1].toFixed(3));
    return [key, { n, p50Ms: rank(0.5), p95Ms: rank(0.95), maxMs: rank(1) }];
  }));
}

// The control pipe and stdout can arrive in either order. Use the parent's
// monotonic clock for both, independent of the engine's wall-clock duration.
export function launchTimings({ start, output, authority, ready, healthy, firstRead }) {
  check([start, output, authority, ready, healthy, firstRead].every(Number.isFinite) &&
    start <= output && output <= ready && ready <= healthy && healthy <= firstRead &&
    start <= authority && authority <= healthy, "Invalid launch timings");
  return {
    spawnToFirstOutput: output - start, spawnToAuthority: authority - start, spawnToReady: ready - start,
    spawnToHealthy: healthy - start, spawnToFirstRead: firstRead - start,
    firstOutputToReady: ready - output, readyToHealthy: healthy - ready,
    healthyToFirstRead: firstRead - healthy, readyToFirstRead: firstRead - ready,
  };
}

export function summarizeRuns(runs) {
  const groups = {}, launches = {}, paired = {};
  for (const [key, rows] of Object.entries(runs)) {
    // Preserve the original groups for consumers that enumerate the metrics.
    groups[key] = summarize(rows.map(({ startup, reload, history, stop }) => ({
      spawnToHealthy: startup.spawnToHealthy, spawnToFirstRead: startup.spawnToFirstRead,
      reload, ...(history ? { history } : {}), stop,
    })));
    const timings = rows.map(row => row.startup);
    launches[key] = {
      summary: summarize(timings),
      samples: rows.map(({ order, startup }, i) => ({ sample: i + 1, order, ms: startup })),
    };

    // Pair candidate minus reference by iteration before sorting. Subtracting two p95s
    // may compare different launches, especially when the build order reverses.
    if (!key.startsWith("reference/")) continue;
    const profile = key.slice("reference/".length);
    const candidate = runs["candidate/" + profile];
    check(candidate?.length === rows.length, "Incomplete launch pairs");
    paired[profile] = summarize(timings.map((ref, i) => Object.fromEntries(
      Object.keys(ref).map(metric => [metric, candidate[i].startup[metric] - ref[metric]]),
    )));
  }
  return { groups, launches, paired };
}

async function waitLine(stream, signal, match) {
  const lines = createInterface({ input: stream });
  for await (const [line] of on(lines, "line", { signal, close: ["close"] })) {
    const value = match(line);
    if (value) return value;
  }
  throw new BenchmarkError("Engine exited before readiness");
}

// Node can inherit an HTTP proxy even for loopback. Keep both probes and the
// launch bearer on a direct connection to this child.
async function probeHealth(port, signal) {
  const [response] = await once(get({ host: "127.0.0.1", port, path: "/health", agent: false, signal }), "response");
  let body = "";
  for await (const chunk of response.setEncoding("utf8")) body += chunk;
  check(response.statusCode === 200, "Unhealthy engine");
  return JSON.parse(body);
}

async function withClient(port, token, signal, read) {
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/ws?token=" + token, { agent: false });
  const frames = on(socket, "message", { signal, close: ["close"] });
  const send = fields => {
    const id = randomUUID();
    socket.send(JSON.stringify({ id, timestamp: Date.now(), source: "browser", ...fields }));
    return id;
  };
  async function receive(matches) {
    for (;;) {
      const frame = await frames.next();
      check(!frame.done, "Engine disconnected");
      const msg = JSON.parse(frame.value[0].toString());
      if (matches(msg)) return msg;
    }
  }
  try {
    await receive(msg => msg.type === "ENGINE_READY");
    send({ type: "CONNECTED", capabilities: [], protocolVersion: 3 });
    await read(async (op, params = {}) => {
      const id = send({ type: "WORKSPACE_REQUEST", op, params });
      const reply = await receive(msg => msg.requestId === id);
      check(reply.type === "WORKSPACE_RESPONSE", op + " failed");
      return reply.result;
    });
    const closed = once(socket, "close", { signal });
    socket.close();
    await closed;
  } finally {
    socket.on("error", () => {});
    socket.terminate();
    await frames.return();
  }
}

async function launch(build, root, profile, cancel) {
  const env = engineEnvironment(root);
  const repo = join(root, "repo");
  const data = env.ZEROS_DATA_DIR;
  const lock = join(data, "engine-owner.lock");
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  cancel.throwIfAborted();
  const start = performance.now();
  const child = spawn(build.command, [
    ...build.args, "serve", "--root", repo, "--port", String(port), "--port-start", String(port), "--port-span", "1",
  ], {
    cwd: repo, detached: true, stdio: ["ignore", "pipe", "ignore", "pipe"],
    env: { ...env, ZEROS_CONTROL_FD: "3", ZEROS_WATCH_HOST_SCRIPT: build.watch },
  });
  const retired = new AbortController();
  const exit = new Promise(resolve => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  }).then(code => { retired.abort(); return code; });
  const signal = globalThis.AbortSignal.any([cancel, retired.signal, globalThis.AbortSignal.timeout(45_000)]);
  const kill = () => {
    if (child.pid && !retired.signal.aborted) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  };
  let stage = "startup";
  try {
    let output;
    const [{ token, authority }, { ready }] = await Promise.all([
      waitLine(child.stdio[3], signal, line => {
        const msg = JSON.parse(line);
        return msg.type === "engine.localAuthority" && typeof msg.token === "string" &&
          /^[a-f0-9]{64}$/.test(msg.token) && { token: msg.token, authority: performance.now() };
      }),
      waitLine(child.stdout, signal, line => {
        output ??= performance.now();
        return line.includes("Engine ready on port " + port + " ") && { ready: performance.now() };
      }),
    ]);
    stage = "health";
    const engines = join(data, "engines");
    const manifest = join(engines, readdirSync(engines)[0], "engine.json");
    const owner = JSON.parse(readFileSync(manifest, "utf8"));
    const health = await probeHealth(port, signal);
    check(owner.pid === child.pid && owner.port === port && owner.root === repo && owner.instance &&
      health.status === "ok" && health.instance === owner.instance && existsSync(lock), "Wrong engine identity");
    const healthy = performance.now();
    const row = {};
    stage = "first read";
    const populated = profile === "populated";
    await withClient(port, token, signal, async request => {
      await readSnapshot(request, repo, populated);
      row.startup = launchTimings({ start, output, authority, ready, healthy, firstRead: performance.now() });
      if (profile === "seed") {
        const chat = { id: chatId, folder: repo, title, createdAt: 1, updatedAt: messageCount };
        check((await request("chats.upsert", { chat })).ok, "Chat creation failed");
      }
    });
    if (profile !== "seed") {
      stage = "reload";
      const reconnect = performance.now();
      await withClient(port, token, signal, async request => {
        await readSnapshot(request, repo, populated);
        row.reload = performance.now() - reconnect;
        if (populated) {
          stage = "repeated history";
          row.history = [];
          for (let i = 0; i < repeats; i++) row.history.push(await history(request));
        }
      });
    }
    stage = "stop";
    const stop = performance.now();
    process.kill(-child.pid, "SIGTERM");
    const timer = setTimeout(kill, 15_000);
    try {
      check(await exit === 0 && !existsSync(lock) && !existsSync(manifest), "Unclean shutdown");
      row.stop = performance.now() - stop;
      return row;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    const detail = error instanceof BenchmarkError ? error.message : "failed or timed out";
    throw new BenchmarkError([build.label, profile, stage, detail].join(" / "));
  } finally {
    kill();
    await exit;
  }
}

async function benchmark({ samples, candidate, reference, bundle }) {
  const builds = [executable("candidate", candidate, bundle)];
  if (reference) builds.unshift(executable("reference", reference, bundle));
  const sandbox = mkdtempSync(join(realpathSync("/tmp"), "zeros-bench-"));
  const root = join(sandbox, "run");
  const repo = join(root, "repo");
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const deadline = setTimeout(cancel, 300_000);
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    for (const name of ["data", "settings", "workspaces", "home", "tmp", "repo"]) {
      mkdirSync(join(root, name), { recursive: true, mode: 0o700 });
    }
    const git = (...args) => execFileSync("/usr/bin/git", args, {
      cwd: repo, env: engineEnvironment(root), timeout: 5000, stdio: "ignore",
    });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "file.txt"), content);
    git("add", "file.txt");
    git("-c", "user.name=Benchmark", "-c", "user.email=benchmark@zeros.invalid", "commit", "-qm", "fixture");
    cpSync(root, join(sandbox, "empty"), { recursive: true });
    await launch(builds[0], root, "seed", abort.signal);
    seedHistory(join(root, "data/zeros.db"));
    cpSync(root, join(sandbox, "populated"), { recursive: true, verbatimSymlinks: true });

    // Restore to the same absolute paths for both builds. Cold resets the profile,
    // never the OS file cache. Warm restarts the engine on the preceding cold run.
    const runs = {};
    let order = 0;
    for (let i = 0; i < samples; i++) {
      for (const profile of ["empty", "populated"]) {
        for (const build of i % 2 ? builds.toReversed() : builds) {
          rmSync(root, { recursive: true });
          cpSync(join(sandbox, profile), root, { recursive: true, verbatimSymlinks: true });
          for (const state of ["cold", "warm"]) {
            const key = [build.label, profile, state].join("/");
            const row = await launch(build, root, profile, abort.signal);
            (runs[key] ??= []).push({ order: ++order, ...row });
          }
        }
      }
    }
    abort.signal.throwIfAborted();
    return {
      runtime: bundle ? "node-bundle" : "packaged", platform: process.platform, arch: process.arch,
      node: process.version, samples, messageCount, windowSize, repeats,
      sha256: Object.fromEntries(builds.map(build => [
        build.label, createHash("sha256").update(readFileSync(build.engine)).digest("hex"),
      ])),
      ...summarizeRuns(runs),
    };
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    rmSync(sandbox, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await benchmark(benchmarkOptions(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error instanceof BenchmarkError ? error.message : "Check benchmark arguments and disposable fixture setup");
    process.exitCode = 1;
  }
}
