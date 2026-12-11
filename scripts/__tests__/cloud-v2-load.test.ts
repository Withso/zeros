import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { derive, routeOf, tallyTransactions } from "../load/lib/metrics.ts";
import { assertDisposable, describeTarget, driverDatabaseUrl, parseDuration, parseOptions, readDatabaseUrl, redact } from "../load/lib/options.ts";
import { dialRefusable, nextStreamRetry } from "../load/lib/mac-sim.ts";
import { publicToLoopback } from "../load/lib/server.ts";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const urlFile = (content: string, mode: number) => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-v2-load-")); scratch.push(dir);
  const path = join(dir, "url.env");
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
};

describe("cloud v2 load harness options", () => {
  it("parses the run shape and keeps every phase by default", () => {
    const options = parseOptions(["--users", "100", "--busy", "0.3", "--duration", "15m", "--turn", "90s", "--github-token-every", "5m"]);
    expect(options).toMatchObject({ users: 100, busyFraction: 0.3, durationMs: 900_000, turnMs: 90_000, githubTokenEveryMs: 300_000,
      phases: ["empty", "idle", "wake", "busy"], allowRemote: false });
  });

  it("does not drop the first argument when --phases is absent", () => {
    expect(parseOptions(["--database-url-file", "/x/url.env", "--users", "3"])).toMatchObject({ databaseUrlFile: "/x/url.env", users: 3 });
    expect(parseOptions(["--phases", "wake,busy", "--allow-remote"])).toMatchObject({ phases: ["wake", "busy"], allowRemote: true });
    expect(() => parseOptions(["--phases", "wake,soak"])).toThrow(/--phases/);
  });

  it("refuses a database URL in argv without echoing it", () => {
    let message = "";
    try { parseOptions(["postgres://user:hunter2@db.example.test/x"]); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/never argv/);
    expect(message).not.toContain("hunter2");
    expect(() => parseOptions(["--bogus=hunter2"])).toThrow(/Unknown option --bogus\?hunter2/);
  });

  it("parses durations", () => {
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("2")).toBe(2_000);
    expect(parseDuration("1.5h")).toBe(5_400_000);
    expect(() => parseDuration("soon")).toThrow(/Invalid duration/);
  });
});

describe("cloud v2 load harness database URL", () => {
  it("reads a private file holding a bare URL or one assignment", () => {
    expect(readDatabaseUrl({ databaseUrlFile: urlFile("# target\npostgres://u@127.0.0.1:5/load\n", 0o600) }, {})).toBe("postgres://u@127.0.0.1:5/load");
    expect(readDatabaseUrl({ databaseUrlFile: urlFile("export DATABASE_URL='postgres://u@h.example.test/x?sslmode=require'\n", 0o600) }, {}))
      .toBe("postgres://u@h.example.test/x?sslmode=require");
  });

  it("refuses a file readable by group or others", () => {
    expect(() => readDatabaseUrl({ databaseUrlFile: urlFile("postgres://u@h.example.test/x\n", 0o644) }, {})).toThrow(/chmod 600/);
  });

  it("falls back to LOAD_DATABASE_URL and refuses anything else", () => {
    expect(readDatabaseUrl({ databaseUrlFile: null }, { LOAD_DATABASE_URL: "postgresql://u@localhost/x" })).toBe("postgresql://u@localhost/x");
    expect(() => readDatabaseUrl({ databaseUrlFile: null }, {})).toThrow();
  });

  it("drops libpq's sslrootcert=system and keeps verify-full", () => {
    expect(driverDatabaseUrl("postgres://u:p@h.example.test:5432/db?sslmode=verify-full&sslrootcert=system"))
      .toBe("postgres://u:p@h.example.test:5432/db?sslmode=verify-full");
    expect(driverDatabaseUrl("postgres://u@h.example.test/db?sslrootcert=/etc/ca.pem")).toBe("postgres://u@h.example.test/db?sslrootcert=/etc/ca.pem");
  });

  it("describes a target without its credentials", () => {
    expect(describeTarget("postgres://u:pw@127.0.0.1:5/load")).toEqual({ host: "127.0.0.1", loopback: true, database: "load" });
    expect(describeTarget("postgres://u:pw@branch.example.test/db?sslmode=require")).toMatchObject({ loopback: false, database: "db" });
  });

  it("refuses a URL whose parameters could move node-postgres off its loopback host", () => {
    for (const query of ["host=db.example.test", "hostaddr=192.0.2.1", "HOST=db.example.test", "port=6543", "database=other", "user=admin"])
      expect(() => describeTarget(`postgres://u:pw@localhost/load?${query}`), query).toThrow(/may only carry/);
    expect(() => describeTarget("postgres://u:pw@/load")).toThrow();
    expect(() => describeTarget("postgres://u:pw@%2Ftmp/load")).toThrow(/one TCP host/);
    expect(describeTarget("postgres://u:pw@localhost/load?sslmode=verify-full&application_name=x&connect_timeout=5")).toMatchObject({ loopback: true });
  });

  it("refuses a target holding users the harness did not create unless overridden", () => {
    expect(() => assertDisposable(0, false)).not.toThrow();
    expect(() => assertDisposable(3, false)).toThrow(/3 user\(s\).*--i-know-this-db-is-disposable/);
    expect(() => assertDisposable(3, true)).not.toThrow();
    expect(parseOptions(["--i-know-this-db-is-disposable"]).disposableOverride).toBe(true);
    expect(parseOptions([]).disposableOverride).toBe(false);
  });
});

describe("cloud v2 load harness Mac", () => {
  it("reports a refused upgrade and releases its connection, as the desktop's dial does", async () => {
    // The server keeps its side open after the 503, so the connection ends only if the client lets it go.
    let open = 0, released!: () => void;
    const allReleased = new Promise<void>(resolve => { released = resolve; });
    const server = createServer((_request, response) => { response.writeHead(426).end(); });
    server.on("connection", (socket: Socket) => { open++; socket.once("end", () => { if (--open === 0) released(); }); });
    server.on("upgrade", (_request, socket) => { socket.write("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: keep-alive\r\n\r\n"); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const ws = dialRefusable(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/cloud/account-stream`, "p", { handshakeTimeout: 5_000 });
      const status = await new Promise<number>(resolve => ws.on("refused", resolve));
      expect(status).toBe(503);
      await allReleased;
    } finally { server.close(); }
  });

  it("reconnects like the desktop client after a refusal or close", () => {
    const state = { attempt: 0, revoked: 0 };
    expect(nextStreamRetry(state, 400, true)).toEqual({ action: "halt" });
    expect(nextStreamRetry(state, 401, true)).toEqual({ action: "now", waitMs: 0 });
    expect(nextStreamRetry(state, 401, true)).toEqual({ action: "later", waitMs: 1_000 });
    expect(nextStreamRetry(state, 503, true)).toEqual({ action: "later", waitMs: 2_000 });
    expect(nextStreamRetry(state, 1013, false)).toEqual({ action: "later", waitMs: 4_000 });
    for (let index = 0; index < 8; index++) nextStreamRetry(state, 1013, false);
    expect(nextStreamRetry(state, 1013, false)).toEqual({ action: "later", waitMs: 60_000 });
    expect(nextStreamRetry({ attempt: 0, revoked: 0 }, 4001, false)).toEqual({ action: "now", waitMs: 0 });
  });
});

describe("cloud v2 load harness types", () => {
  it("type-checks with the control-plane and worker modules it imports", () => {
    const root = join(import.meta.dirname, "..", "..");
    execFileSync(join(root, "node_modules", ".bin", "tsgo"), ["--noEmit", "-p", join(root, "scripts", "load", "tsconfig.json")],
      { cwd: root, stdio: "pipe", timeout: 120_000 });
  }, 150_000);
});

describe("cloud v2 load harness output", () => {
  it("redacts URLs and tokens from output lines", () => {
    const line = redact(`connect postgres://u:pw@h.example.test/x failed; Authorization: Bearer abc.def token=zzz zw2a_${"k".repeat(24)}`);
    expect(line).not.toMatch(/pw@|abc\.def|zzz|kkkk/);
  });
});

describe("cloud v2 load harness measurement", () => {
  it("templates routes", () => {
    expect(routeOf("post", "http://127.0.0.1:1/v1/cloud-v2/workspaces/0e6a9f4d-0000-4000-8000-000000000001/prompts?chatId=x"))
      .toBe("POST /v1/cloud-v2/workspaces/:id/prompts");
    expect(routeOf("GET", "https://x/boat/api/v1/sandboxes/bx_2abc/commands/17")).toBe("GET /boat/api/v1/sandboxes/:sandbox/commands/:n");
  });

  it("maps the public origin to loopback and leaves other hosts alone", () => {
    expect(publicToLoopback("https://cp.load.test/v2/cloud/worker/hello", 9)).toBe("http://127.0.0.1:9/v2/cloud/worker/hello");
    expect(publicToLoopback("wss://cp.load.test", 9)).toBe("ws://127.0.0.1:9");
    expect(publicToLoopback("https://cp.load.test.evil/x", 9)).toBe("https://cp.load.test.evil/x");
  });

  it("tallies the control plane's per-minute transaction lines", () => {
    const line = (series: unknown[], droppedSpans = 0) => `2026-12-10T00:00:00Z [database] timing ${JSON.stringify({ windowMs: 60_000, series, droppedSpans })}`;
    const tally = tallyTransactions([
      line([{ method: "POST", route: "/v2/cloud/worker/history/batch", client: "worker", kind: "transaction", count: 3, failed: 1, sumMs: 30, maxMs: 20 },
        { method: "BACKGROUND", route: "pool", client: "none", kind: "pool-wait", count: 2, failed: 0, sumMs: 4, maxMs: 3 }]),
      "unrelated line",
      line([{ method: "POST", route: "/v2/cloud/worker/history/batch", client: "worker", kind: "transaction", count: 2, failed: 0, sumMs: 10, maxMs: 25 },
        { method: "POST", route: "/v1/cloud-v2/workspaces/:id/prompts", client: "desktop", kind: "transaction", count: 1, failed: 0, sumMs: 5, maxMs: 5 }], 4),
    ]);
    expect(tally.labels["POST /v2/cloud/worker/history/batch"]).toEqual({ tx: 5, failed: 1, sumMs: 40, maxMs: 25 });
    expect(tally.labels["POST /v1/cloud-v2/workspaces/:id/prompts [desktop]"]).toMatchObject({ tx: 1 });
    expect(tally.droppedSpans).toBe(4);
    expect(tally.poolWait.count).toBe(2);
  });

  it("takes marginal costs from adjacent phases", () => {
    const phase = (commitsPerMinute: number, extra: object = {}) => ({ windowMs: 120_000, commits: commitsPerMinute * 2, commitsPerMinute,
      dbCpu: { msPerTransaction: 4 }, ...extra });
    expect(derive({ empty: phase(20), idle: phase(30), wake: phase(130, { wakes: 5 }), busy: phase(110, { busyAgents: 5 }) }, 10)).toEqual({
      fixedTxPerMinute: 20, idleMacTxPerMinute: 1, txPerWakeUpperBound: 40, busyAgentTxPerMinute: 16,
      dbCpuMsPerTransaction: { empty: 4, idle: 4, wake: 4, busy: 4 } });
    expect(derive({ busy: phase(110, { busyAgents: 5 }) }, 10)).toMatchObject({ fixedTxPerMinute: null, busyAgentTxPerMinute: null });
  });
});
