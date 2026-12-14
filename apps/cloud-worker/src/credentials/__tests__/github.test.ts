import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";
import { GithubTokens, GithubBroker, githubTokenHash } from "../github";
import { askpass, brokerRequest, gitCredential, runGh } from "../client";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); vi.useRealTimers(); });
async function brokerDirectory(): Promise<string> {
  const directory = `/tmp/zeros-github-${randomUUID()}`;
  await mkdir(directory, { mode: 0o700 });
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

it("coalesces token requests, expires cached credentials and rejects stale replies", async () => {
  let now = 1000; const frames: CloudV2WorkerFrame[] = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame); return true; }, { now: () => now }); cleanup.push(async () => tokens.disconnect()); tokens.connect();
  const a = tokens.get(), b = tokens.get(); expect(frames).toHaveLength(1);
  const first = frames[0] as Extract<CloudV2WorkerFrame, { t: "request" }>;
  tokens.receive({ t: "reply", id: first.id, token: "fixture-github-one", expiresAt: now + 120_000 });
  expect(await a).toEqual(await b); expect(await tokens.get()).toMatchObject({ expiresAt: 121_000 }); expect(frames).toHaveLength(1);
  now += 111_000;
  const c = tokens.get(), rejected = expect(c).rejects.toThrow("your selected connection changed");
  tokens.invalidate(); tokens.disconnect(); await rejected; tokens.connect();
  const d = tokens.get();
  tokens.receive({ t: "reply", id: first.id, token: "fixture-stale", expiresAt: now + 120_000 });
  tokens.receive({ t: "reply", id: (frames[2] as typeof first).id, token: "fixture-github-two", expiresAt: now + 120_000 });
  expect(await d).toMatchObject({ token: "fixture-github-two" });
});

it("holds a long grant for both tools until five minutes before it ends, with one refresh for concurrent callers", async () => {
  let now = 1000; const frames: Array<Extract<CloudV2WorkerFrame, { t: "request" }>> = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame as typeof frames[number]); return true; }, { now: () => now });
  cleanup.push(async () => tokens.dispose()); tokens.connect();
  const expiresAt = now + 15 * 60_000;
  const first = [tokens.get({ purpose: "git" }), tokens.get({ purpose: "gh" }), tokens.get()];
  expect(frames).toHaveLength(1);
  tokens.receive({ t: "reply", id: frames[0]!.id, token: "fixture-held", expiresAt });
  for (const value of await Promise.all(first)) expect(value).toEqual({ token: "fixture-held", expiresAt });
  now = expiresAt - 5 * 60_000 - 1;
  expect(await tokens.get({ purpose: "gh" })).toMatchObject({ token: "fixture-held" });
  expect(frames).toHaveLength(1);
  now = expiresAt - 5 * 60_000;
  const refreshed = [tokens.get({ purpose: "git" }), tokens.get({ purpose: "gh" })];
  expect(frames).toHaveLength(2);
  tokens.receive({ t: "reply", id: frames[1]!.id, token: "fixture-next", expiresAt: now + 15 * 60_000 });
  for (const value of await Promise.all(refreshed)) expect(value).toMatchObject({ token: "fixture-next" });
  tokens.invalidate();
  void tokens.get().catch(() => {});
  expect(frames).toHaveLength(3);
});

it("keeps a two-minute grant until ten seconds before it ends, as against an older control plane", async () => {
  let now = 1000; const frames: Array<Extract<CloudV2WorkerFrame, { t: "request" }>> = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame as typeof frames[number]); return true; }, { now: () => now });
  cleanup.push(async () => tokens.dispose()); tokens.connect();
  const pending = tokens.get();
  tokens.receive({ t: "reply", id: frames[0]!.id, token: "fixture-short", expiresAt: now + 120_000 });
  await pending;
  now += 110_000 - 1;
  expect(await tokens.get()).toMatchObject({ token: "fixture-short" });
  now += 1;
  void tokens.get().catch(() => {});
  expect(frames).toHaveLength(2);
});

it("reports a rejected cached token by digest, joins its refresh and refuses the same token again", async () => {
  const frames: CloudV2WorkerFrame[] = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame); return true; }, { purpose: "gh" });
  cleanup.push(async () => tokens.dispose()); tokens.connect();
  const initial = tokens.get();
  const first = frames[0] as Extract<CloudV2WorkerFrame, { t: "request" }>;
  tokens.receive({ t: "reply", id: first.id, token: "fixture-rejected-user", expiresAt: Date.now() + 120_000 });
  await initial;
  const failedTokenSha256 = createHash("sha256").update("fixture-rejected-user").digest("hex");
  const request = { failedTokenSha256 };
  const pending = tokens.get(request), duplicate = tokens.get(request);
  const result = pending.then(value => ({ value }), error => ({ error }));
  expect(duplicate).toBe(pending);
  expect(frames).toHaveLength(2);
  expect(frames[1]).toMatchObject({ kind: "github-token", purpose: "gh", failedTokenSha256 });
  tokens.receive({ t: "reply", id: (frames[1] as typeof first).id, token: "fixture-rejected-user", expiresAt: Date.now() + 120_000 });
  expect(await result).toMatchObject({ error: { reason: "connection-expired" } });
});

it("reports Git's rejected credential by digest and keeps helper output private", async () => {
  const directory = await brokerDirectory(), requests: Array<{ purpose: string; hash?: string }> = [];
  const broker = new GithubBroker(join(directory, "github.sock"), async (purpose, hash) => {
    requests.push({ purpose, hash });
    return { token: hash ? "fixture-replacement-user" : "fixture-original-user", expiresAt: Date.now() + 120_000 };
  });
  await broker.start(); cleanup.push(() => broker.dispose());
  const input = "protocol=https\nhost=github.com\n\n";
  expect(await gitCredential("get", input, broker.socketPath)).toBe("username=x-access-token\npassword=fixture-original-user\n\n");
  expect(await gitCredential("erase", "protocol=https\nhost=github.com\npassword=fixture-original-user\n\n", broker.socketPath)).toBe("");
  expect(requests).toEqual([{ purpose: "git", hash: undefined }, { purpose: "git", hash: githubTokenHash("fixture-original-user") }]);
  expect(await gitCredential("store", input, broker.socketPath)).toBe("");
  for (const host of ["github.com:443", "other.example", "github.com.evil.test"])
    expect(await gitCredential("get", `protocol=https\nhost=${host}\n\n`, broker.socketPath)).toBe("");
  expect(requests).toHaveLength(2);
});

it("leaves rejection fingerprinting to the private broker for both helpers", async () => {
  const directory = await brokerDirectory(), path = join(directory, "github.sock"), requests: unknown[] = [];
  const server = createServer(socket => {
    socket.setEncoding("utf8");
    let input = "";
    socket.on("data", chunk => {
      input += chunk;
      if (!input.includes("\n")) return;
      requests.push(JSON.parse(input));
      socket.end(JSON.stringify({ token: "fixture-rejected-user", expiresAt: Date.now() + 120_000 }) + "\n");
    });
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  expect(await gitCredential("erase", "protocol=https\nhost=github.com\npassword=fixture-rejected-user\n\n", path)).toBe("");
  expect(await runGh(["api", "user"], { GH_ZEROS_BROKER_SOCKET: path }, async () => ({ code: 1, unauthorized: true }))).toBe(1);
  expect(requests).toEqual([
    { kind: "report-failure", purpose: "git", rejectedToken: "fixture-rejected-user" },
    { kind: "user-token" },
    { kind: "report-failure", purpose: "gh", rejectedToken: "fixture-rejected-user" },
  ]);
});

it("fingerprints a maximum-size rejected token only inside the broker", async () => {
  const directory = await brokerDirectory(), token = "x".repeat(8192);
  const source = vi.fn(async () => ({ token: "fixture-refreshed", expiresAt: Date.now() + 120_000 }));
  const broker = new GithubBroker(join(directory, "github.sock"), source);
  await broker.start(); cleanup.push(() => broker.dispose());
  await expect(brokerRequest(broker.socketPath, "report-failure", { purpose: "git", rejectedToken: token })).resolves.toMatchObject({ token: "fixture-refreshed" });
  expect(source).toHaveBeenCalledExactlyOnceWith("git", githubTokenHash(token));
});

it.each([
  { name: "absent", rejectedToken: undefined }, { name: "null", rejectedToken: null }, { name: "empty", rejectedToken: "" },
  { name: "oversized", rejectedToken: "x".repeat(8193) }, { name: "NUL", rejectedToken: "fixture\0token" },
  { name: "CR", rejectedToken: "fixture\rtoken" }, { name: "LF", rejectedToken: "fixture\ntoken" },
])("refuses $name broker rejection before the token source", async ({ rejectedToken }) => {
  const directory = await brokerDirectory(), source = vi.fn(async () => ({ token: "fixture-refreshed", expiresAt: Date.now() + 120_000 }));
  const broker = new GithubBroker(join(directory, "github.sock"), source);
  await broker.start(); cleanup.push(() => broker.dispose());
  await expect(brokerRequest(broker.socketPath, "report-failure", { purpose: "git", rejectedToken } as never)).rejects.toThrow("GitHub authentication is unavailable");
  expect(source).not.toHaveBeenCalled();
});

it("accepts Git's repeatable authentication and capability fields without accepting duplicate authorities", async () => {
  const directory = await brokerDirectory(), token = vi.fn(async () => ({ token: "fixture-human", expiresAt: Date.now() + 120_000 }));
  const broker = new GithubBroker(join(directory, "github.sock"), token);
  await broker.start(); cleanup.push(() => broker.dispose());
  const input = "protocol=https\nhost=github.com\ncapability[]=authtype\ncapability[]=state\nwwwauth[]=Basic realm=GitHub\nwwwauth[]=Bearer\n\n";
  expect(await gitCredential("get", input, broker.socketPath)).toContain("password=fixture-human\n");
  await expect(gitCredential("get", "protocol=https\nhost=github.com\nhost=other.example\n\n", broker.socketPath)).rejects.toThrow();
  expect(token).toHaveBeenCalledOnce();
});

it.each([["pr", "create"], ["api", "user"], ["api", "repos/o/r/issues", "-X", "POST"]])("repairs a gh 401 for the next invocation without replaying %j", async (...args) => {
  const directory = await brokerDirectory(), reports: string[] = [];
  const broker = new GithubBroker(join(directory, "github.sock"), async (_purpose, hash) => {
    if (hash) reports.push(hash);
    return { token: hash ? "fixture-new" : "fixture-rejected", expiresAt: Date.now() + 120_000 };
  });
  await broker.start(); cleanup.push(() => broker.dispose());
  const execute = vi.fn(async () => ({ code: 1, unauthorized: true }));
  expect(await runGh(args, { GH_ZEROS_BROKER_SOCKET: broker.socketPath }, execute)).toBe(1);
  expect(execute).toHaveBeenCalledOnce();
  expect(reports).toEqual([githubTokenHash("fixture-rejected")]);
});

it("ends refused, offline and timed-out requests cleanly without retrying", async () => {
  const frames: CloudV2WorkerFrame[] = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame); return true; }, { timeoutMs: 15 }); cleanup.push(async () => tokens.disconnect());
  await expect(tokens.get()).rejects.toThrow("GitHub authentication is unavailable"); expect(frames).toHaveLength(0);
  tokens.connect(); const refused = tokens.get(), error = expect(refused).rejects.toThrow("GitHub authentication is unavailable");
  tokens.receive({ t: "refusal", id: (frames[0] as Extract<CloudV2WorkerFrame, { t: "request" }>).id, code: "fixture-refusal" }); await error;
  await expect(tokens.get()).rejects.toThrow("GitHub authentication is unavailable"); expect(frames).toHaveLength(2);
});

it("withdraws an in-flight credential when the selected connection is invalidated", async () => {
  const frames: CloudV2WorkerFrame[] = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame); return true; });
  cleanup.push(async () => tokens.disconnect()); tokens.connect();
  const pending = tokens.get(), rejected = expect(pending).rejects.toThrow("your selected connection changed");
  const first = frames[0] as Extract<CloudV2WorkerFrame, { t: "request" }>;
  tokens.invalidate();
  tokens.receive({ t: "reply", id: first.id, token: "fixture-retired", expiresAt: Date.now() + 120_000 });
  await rejected;
  const current = tokens.get();
  expect(frames).toHaveLength(2);
  tokens.receive({ t: "reply", id: (frames[1] as typeof first).id, token: "fixture-current", expiresAt: Date.now() + 120_000 });
  expect(await current).toMatchObject({ token: "fixture-current" });
});

it("waits for transport recovery within one deadline instead of refusing an offline caller", async () => {
  vi.useFakeTimers();
  const frames: CloudV2WorkerFrame[] = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame); return true; });
  cleanup.push(async () => tokens.disconnect());
  const result = tokens.get().then(value => ({ value }), error => ({ error }));
  await vi.advanceTimersByTimeAsync(5000);
  expect(frames).toHaveLength(0);
  tokens.connect();
  await vi.advanceTimersByTimeAsync(0);
  expect(frames).toHaveLength(1);
  tokens.receive({ t: "reply", id: (frames[0] as Extract<CloudV2WorkerFrame, { t: "request" }>).id,
    token: "fixture-after-recovery", expiresAt: Date.now() + 120_000 });
  expect(await result).toMatchObject({ value: { token: "fixture-after-recovery" } });
});

it("retries a transient credential refusal, coalesces the second caller and never caches a refusal", async () => {
  vi.useFakeTimers();
  const frames: CloudV2WorkerFrame[] = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame); return true; });
  cleanup.push(async () => tokens.disconnect()); tokens.connect();
  const first = tokens.get(), second = tokens.get();
  const result = first.then(value => ({ value }), error => ({ error }));
  expect(second).toBe(first);
  tokens.receive({ t: "refusal", id: (frames[0] as Extract<CloudV2WorkerFrame, { t: "request" }>).id, code: "unavailable" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(frames).toHaveLength(2);
  tokens.receive({ t: "reply", id: (frames[1] as Extract<CloudV2WorkerFrame, { t: "request" }>).id,
    token: "fixture-retried", expiresAt: Date.now() + 120_000 });
  expect(await result).toMatchObject({ value: { token: "fixture-retried" } });
  expect(await tokens.get()).toMatchObject({ token: "fixture-retried" });
  expect(frames).toHaveLength(2);
});

it.each([[0, 4000, [250, 500, 1000, 2000, 2000]], [0.999, 4000, [374, 749, 1499, 2999]],
  // The whole old window: seven waits are never shorter than the unjittered 250 ms doubling to 2 s (9.75 s in all).
  [0, 9700, [250, 500, 1000, 2000, 2000, 2000, 2000]]] as const)(
  "keeps asking through a control-plane drain with jittered backoff, inside the caller's deadline (random %s, drain %i ms)", async (random, drain, waits) => {
  vi.useFakeTimers();
  const started = Date.now(), sent: number[] = [];
  // A deploy: the old server answers 503 (the transport's "unavailable") while it drains, then the new one answers.
  const tokens = new GithubTokens(async frame => {
    if (frame.t !== "request") return false;
    sent.push(Date.now() - started);
    queueMicrotask(() => tokens.receive(Date.now() - started < drain ? { t: "refusal", id: frame.id, code: "unavailable" }
      : { t: "reply", id: frame.id, token: "fixture-after-drain", expiresAt: Date.now() + 120_000 }));
    return true;
  }, { random: () => random });
  cleanup.push(async () => tokens.disconnect()); tokens.connect();
  const result = tokens.get().then(value => ({ value }), error => ({ error }));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await result).toMatchObject({ value: { token: "fixture-after-drain" } });
  // Each wait is at least its step (250 ms doubling to 2 s) and less than one and a half steps.
  expect(sent.slice(1).map((at, index) => at - sent[index]!)).toEqual(waits);
});

it("passes a permanent typed refusal through the Unix broker and askpass without retrying or provider prose", async () => {
  const directory = await brokerDirectory();
  const frames: CloudV2WorkerFrame[] = [];
  const tokens = new GithubTokens(async frame => { frames.push(frame); return true; });
  cleanup.push(async () => tokens.disconnect()); tokens.connect();
  const broker = new GithubBroker(join(directory, "github.sock"), () => tokens.get());
  await broker.start(); cleanup.push(() => broker.dispose());
  const pending = askpass("Password for 'https://x-access-token@github.com': ", broker.socketPath);
  const rejected = expect(pending).rejects.toThrow("Reconnect GitHub in Zeros: your connection has expired.");
  await expect.poll(() => frames.length).toBe(1);
  tokens.receive({ t: "refusal", id: (frames[0] as Extract<CloudV2WorkerFrame, { t: "request" }>).id, code: "connection-expired" });
  await rejected;
  expect(frames).toHaveLength(1);
});

it("keeps a two-minute lease usable through a 45-second renewal at the observed Alpha request cadence", async () => {
  vi.useFakeTimers();
  const started = Date.now(), requests: number[] = [];
  const cycleMs = 127_000, renewalStartedAt = 75_000, renewalFinishedAt = renewalStartedAt + 45_000;
  const tokens = new GithubTokens(async frame => {
    if (frame.t !== "request") return false;
    const at = Date.now() - started; requests.push(at);
    const phase = at % cycleMs;
    const wait = phase >= renewalStartedAt && phase < renewalFinishedAt ? renewalFinishedAt - phase : 0;
    setTimeout(() => tokens.receive({ t: "reply", id: frame.id, token: "fixture-renewed",
      expiresAt: Date.now() + 120_000 }), wait + (requests.length === 1 ? 0 : 4000));
    return true;
  });
  cleanup.push(async () => tokens.disconnect()); tokens.connect();
  const first = tokens.get(); await vi.advanceTimersByTimeAsync(0); await first;
  for (const at of [10_000, 27_000, 43_000, 59_000, 86_000, 112_000, 138_000, 154_000, 170_000, 187_000, 213_000, 239_000, 265_000]) {
    await vi.advanceTimersByTimeAsync(Math.max(0, started + at - Date.now()));
    const observedAt = Date.now();
    let settled = false;
    const result = tokens.get().then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    if (!settled) await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toMatchObject({ value: { token: "fixture-renewed" } });
    expect(Date.now() - observedAt).toBeLessThanOrEqual(20_000);
  }
  expect(requests).toEqual([0, 112_000, 239_000]);
});

it("bounds recovery and both attempts by the caller's original twenty-second deadline", async () => {
  vi.useFakeTimers();
  const sends: Array<{ frame: CloudV2WorkerFrame; timeout: number }> = [];
  const tokens = new GithubTokens(async (frame, timeout) => { sends.push({ frame, timeout }); return true; }, { random: () => 0 });
  cleanup.push(async () => tokens.dispose());
  const result = tokens.get().catch(error => error);
  await vi.advanceTimersByTimeAsync(18_000);
  tokens.connect();
  expect(sends[0].timeout).toBe(2000);
  const id = (sends[0].frame as Extract<CloudV2WorkerFrame, { t: "request" }>).id;
  tokens.receive({ t: "refusal", id, code: "unavailable" });
  await vi.advanceTimersByTimeAsync(250);
  expect(sends[1].timeout).toBe(1750);
  await vi.advanceTimersByTimeAsync(1750);
  expect(await result).toMatchObject({ reason: "unavailable" });
  expect(sends).toHaveLength(2);
  tokens.receive({ t: "reply", id: (sends[1].frame as Extract<CloudV2WorkerFrame, { t: "request" }>).id,
    token: "fixture-late", expiresAt: Date.now() + 120_000 });
  const next = tokens.get();
  expect(sends).toHaveLength(3);
  tokens.receive({ t: "reply", id: (sends[2].frame as Extract<CloudV2WorkerFrame, { t: "request" }>).id,
    token: "fixture-new", expiresAt: Date.now() + 120_000 });
  expect(await next).toMatchObject({ token: "fixture-new" });
});

it("uses the Git credential for askpass and the human credential for gh", async () => {
  const directory = await brokerDirectory();
  const broker = new GithubBroker(join(directory, "github.sock"), async purpose => ({ token: purpose === "git" ? "fixture-installation" : "fixture-human", expiresAt: Date.now() + 120_000 }));
  await broker.start(); cleanup.push(() => broker.dispose());
  expect(await askpass("Password for 'https://x-access-token@github.com': ", broker.socketPath)).toBe("fixture-installation");
  await runGh(["pr", "create"], { PATH: "/usr/bin", GH_ZEROS_BROKER_SOCKET: broker.socketPath }, async (_args, env) => {
    expect(env.GH_TOKEN).toBe("fixture-human"); return 0;
  });
});

it("serves a private Unix socket without persisting token material", async () => {
  const directory = await brokerDirectory();
  let changes = 0;
  const broker = new GithubBroker(join(directory, "github.sock"), async () => ({ token: "fixture-private-token", expiresAt: Date.now() + 120_000 }), () => { changes++; });
  await broker.start(); cleanup.push(() => broker.dispose());
  expect((await stat(broker.socketPath)).mode & 0o777).toBe(0o600);
  expect(await brokerRequest(broker.socketPath, "token")).toMatchObject({ token: "fixture-private-token" });
  await brokerRequest(broker.socketPath, "changed"); expect(changes).toBe(1);
  expect(await readdir(directory)).toEqual(["github.sock"]);
  const second = new GithubBroker(broker.socketPath, async () => ({ token: "fixture-other", expiresAt: 0 }));
  await expect(second.start()).rejects.toThrow();
  expect(await brokerRequest(broker.socketPath, "token")).toMatchObject({ token: "fixture-private-token" });
});

it("provides askpass only to HTTPS GitHub and keeps other credentials out of gh", async () => {
  const directory = await brokerDirectory();
  let requests = 0, changes = 0;
  const broker = new GithubBroker(join(directory, "github.sock"), async () => { requests++; return { token: "fixture-own-github", expiresAt: Date.now() + 120_000 }; }, () => { changes++; });
  await broker.start(); cleanup.push(() => broker.dispose());
  expect(await askpass("Username for 'https://github.com': ", broker.socketPath)).toBe("x-access-token");
  expect(requests).toBe(0);
  expect(await askpass("Password for 'https://x-access-token@github.com': ", broker.socketPath)).toBe("fixture-own-github");
  for (const prompt of ["Password for 'https://github.com.example.invalid': ", "Password for 'http://github.com': ", "Password for 'ssh://github.com': "]) await expect(askpass(prompt, broker.socketPath)).rejects.toThrow();
  expect(requests).toBe(1);
  const source = { PATH: "/usr/bin", HOME: directory, GH_ZEROS_BROKER_SOCKET: broker.socketPath, ZEROS_WORKER_TOKEN: "fixture-worker", CURSOR_API_KEY: "fixture-cursor", ANTHROPIC_AUTH_TOKEN: "fixture-claude", GH_TOKEN: "fixture-ambient-github" };
  const code = await runGh(["pr", "create", "--title", "fixture", "--body", "fixture"], source, async (args, environment) => {
    expect(environment.GH_TOKEN).toBe("fixture-own-github");
    expect(environment).not.toHaveProperty("ZEROS_WORKER_TOKEN"); expect(environment).not.toHaveProperty("CURSOR_API_KEY"); expect(environment).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(JSON.stringify(args)).not.toContain("fixture-own-github"); return 0;
  });
  expect(code).toBe(0); expect(changes).toBe(1);
});

it.each([
  [["pr", "create", "--fill"], {}, 0, { cwd: process.cwd() }],
  [["-R", "O/R", "pr", "new"], {}, 0, { repository: "O/R" }],
  [["--repo=o/r", "pr", "create"], {}, 0, { repository: "o/r" }],
  [["pr", "create", "-R", "github.com/o/r"], {}, 0, { repository: "o/r" }],
  [["pr", "create", "--repo", "https://github.com/o/r.git"], {}, 0, { repository: "o/r" }],
  // gh never receives GH_REPO from the agent's environment: its working directory decides.
  [["pr", "create"], { GH_REPO: "o/r" }, 0, { cwd: process.cwd() }],
  // Another host, or a value that names no repository: a mutation, but no report.
  [["-R", "ghe.example.test/o/r", "pr", "create"], {}, 0, null],
  [["pr", "create", "-R", "o"], {}, 0, null],
  [["pr", "create"], {}, 1, undefined],
  [["pr", "edit", "7"], {}, 0, null],
] as const)("tells the worker which repository %j %j created a PR in, only when it succeeded", async (args, source, code, expected) => {
  const directory = await brokerDirectory(), created: unknown[] = [];
  const broker = new GithubBroker(join(directory, "github.sock"), async () => ({ token: "fixture-gh", expiresAt: Date.now() + 120_000 }),
    report => { created.push(report ?? null); });
  await broker.start(); cleanup.push(() => broker.dispose());
  const execute = vi.fn(async () => ({ code, unauthorized: false }));
  expect(await runGh([...args], { ...source, GH_ZEROS_BROKER_SOCKET: broker.socketPath }, execute)).toBe(code);
  expect(created).toEqual(expected === undefined ? [] : [expected]);
});

it("passes a created PR's repository or directory on with its execution context, and drops a malformed one", async () => {
  const directory = await brokerDirectory(), created: unknown[] = [];
  const broker = new GithubBroker(join(directory, "github.sock"), async () => ({ token: "fixture-gh", expiresAt: Date.now() + 120_000 }),
    report => { created.push(report ?? null); });
  await broker.start(); cleanup.push(() => broker.dispose());
  const contextId = randomUUID(), previous = process.env.ZEROS_EXECUTION_CONTEXT;
  process.env.ZEROS_EXECUTION_CONTEXT = contextId;
  try {
    await brokerRequest(broker.socketPath, "changed", undefined, undefined, { repository: "o/r" });
    await brokerRequest(broker.socketPath, "changed", undefined, undefined, { cwd: "/home/user/o/r/src" });
    for (const bad of [{ repository: "o/r/x" }, { repository: "../r" }, { cwd: "relative/src" }, { cwd: "/a\0b" }, { cwd: `/${"a".repeat(5000)}` }])
      await brokerRequest(broker.socketPath, "changed", undefined, undefined, bad);
  } finally { if (previous === undefined) delete process.env.ZEROS_EXECUTION_CONTEXT; else process.env.ZEROS_EXECUTION_CONTEXT = previous; }
  expect(created).toEqual([{ repository: "o/r", contextId }, { cwd: "/home/user/o/r/src", contextId }, null, null, null, null, null]);
});
