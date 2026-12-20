import { DatabaseSync } from "node:sqlite";
import { commandLinkLive, syncCheckInDue, syncLinkLive } from "../local-commands/connection-window.js";
import { beforeAll, expect, it } from "vitest";
import { DIRECT_TERMINALS_FEATURE, SYNC_FEATURE, SYNC_HEADER, SYNC_WANTED_HEADER, SyncFlagSchema, SyncGrantReplySchema, SyncWantedFlagSchema,
  DeviceSyncConnectionSchema, DeviceSyncConnectionsReplySchema } from "./contract.js";

let protocol: Record<string, any>;
beforeAll(async () => {
  // The standalone CP uses an exact mirror; integration resolves the real
  // worker/desktop schema without a production package dependency.
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("workspace-sync.ts", root).href);
});

it("matches the direct-grant feature and strict reply schema", () => {
  expect(SYNC_FEATURE).toBe(protocol.SYNC_FEATURE);
  expect(SYNC_HEADER).toBe("x-zeros-sync");
  expect(SYNC_WANTED_HEADER).toBe("x-zeros-sync-wanted");
  const reply = { url: "https://route.example.test/", portAuth: "synthetic-port-credential", grant: "v1.eA.eA", expiresAt: "2026-11-11T01:00:00.000Z" };
  const cases: Array<[unknown, boolean]> = [[reply, true], [{ ...reply, extra: true }, false]];
  for (const url of ["http://route.example.test/", "wss://route.example.test/", "https://user@route.example.test/", "https://route.example.test/private",
    "https://route.example.test/?secret=fixture", "https://route.example.test/#fragment"])
    cases.push([{ ...reply, url }, false]);
  for (const portAuth of ["short", "x".repeat(8193), "x".repeat(20) + "\r\n", "x".repeat(20) + ";"])
    cases.push([{ ...reply, portAuth }, false]);
  for (const grant of ["v2.eA.eA", "v1.eA.eA\n", "v1..eA", "v1." + "x".repeat(4096) + ".eA"])
    cases.push([{ ...reply, grant }, false]);
  cases.push([{ ...reply, expiresAt: "tomorrow" }, false]);
  for (const [value, valid] of cases) {
    const local = SyncGrantReplySchema.safeParse(value), shared = protocol.SyncGrantReplySchema.safeParse(value);
    expect(local.success).toBe(valid); expect(shared.success).toBe(valid);
    if (valid) expect(local.data).toEqual(shared.data);
  }
});

it("accepts only a boolean sync flag", () => {
  for (const syncing of [true, false]) expect(SyncFlagSchema.parse({ syncing })).toEqual({ syncing });
  for (const value of [{}, { syncing: 1 }, { syncing: true, path: "/private" }, null]) expect(SyncFlagSchema.safeParse(value).success).toBe(false);
});

it("accepts opted-in desired state or self-report, requiring at least one boolean and no unknown fields", () => {
  for (const value of [{ syncing: false }, { wanted: true }, { syncing: true, wanted: false }])
    expect(SyncWantedFlagSchema.parse(value)).toEqual(value);
  for (const value of [{}, { wanted: 1 }, { syncing: null, wanted: true }, { wanted: false, path: "/private" }, null])
    expect(SyncWantedFlagSchema.safeParse(value).success).toBe(false);
});

it("mirrors the device discovery bounds, optional self-report and forward-compatible replies", () => {
  const row = { workspaceId: "11111111-1111-4111-8111-111111111111", repository: "example/project", number: 1,
    name: "Workspace", syncWanted: false };
  const examples: Array<[unknown, boolean]> = [
    [row, true], [{ ...row, number: null, syncing: true }, true], [{ ...row, name: "x".repeat(120) }, true],
    [{ ...row, repository: `${"a".repeat(100)}/${"b".repeat(100)}` }, true], [{ ...row, future: true }, true],
    ...[0, -1, 1.5, "1", undefined].map(number => [{ ...row, number }, false] as [unknown, boolean]),
    ...["repo", "https://example/project", "a/b/c", "a/ b", `${"a".repeat(101)}/${"b".repeat(100)}`]
      .map(repository => [{ ...row, repository }, false] as [unknown, boolean]),
    ...["", "x".repeat(121)].map(name => [{ ...row, name }, false] as [unknown, boolean]),
    [{ ...row, workspaceId: "wrong" }, false], [{ ...row, syncWanted: undefined }, false],
    [{ ...row, syncWanted: 1 }, false], [{ ...row, syncing: null }, false],
  ];
  for (const [value, valid] of examples) {
    const local = DeviceSyncConnectionSchema.safeParse(value), shared = protocol.DeviceSyncConnectionSchema.safeParse(value);
    expect(local.success).toBe(valid); expect(shared.success).toBe(valid);
    if (valid) expect(local.data).toEqual(shared.data);
  }
  for (const [value, valid] of [
    [{ connections: [], nextCursor: null }, true], [{ connections: Array(200).fill(row), nextCursor: row.workspaceId }, true],
    [{ connections: [row], nextCursor: null, future: "allowed" }, true],
    [{ connections: Array(201).fill(row), nextCursor: null }, false], [{ connections: [], nextCursor: "wrong" }, false],
    [{ connections: [] }, false],
  ] as Array<[unknown, boolean]>) {
    const local = DeviceSyncConnectionsReplySchema.safeParse(value), shared = protocol.DeviceSyncConnectionsReplySchema.safeParse(value);
    expect(local.success).toBe(valid); expect(shared.success).toBe(valid);
    if (valid) expect(local.data).toEqual(shared.data);
  }
});

it("mirrors the direct-terminals feature and keeps the terminal grant reply the sync reply's shape", async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../../packages/protocol/src/", import.meta.url);
  const terminal = await import(new URL("cloud-v2-terminal.ts", root).href);
  expect(DIRECT_TERMINALS_FEATURE).toBe(terminal.DIRECT_TERMINALS_FEATURE);
  expect(terminal.TerminalGrantReplySchema).toBe(protocol.SyncGrantReplySchema);
});

it("mirrors the repository identity, the grant request and both replies of sync-repositories-v1", async () => {
  const local = await import("./contract.js");
  expect(local.SYNC_REPOSITORIES_FEATURE).toBe(protocol.SYNC_REPOSITORIES_FEATURE);
  const repository = { position: 1, repositoryId: "43", folder: "api" };
  const reply = { url: "https://route.example.test/", portAuth: "synthetic-port-credential", grant: "v1.eA.eA", expiresAt: "2026-11-11T01:00:00.000Z" };
  const requests: unknown[] = [{}, { repository }, { repository: { ...repository, folder: ".." } }, { repository: { ...repository, position: 10 } },
    { repository: { ...repository, repositoryId: "0" } }, { repository: { ...repository, folder: null } }, { repository, extra: 1 }, null];
  const replies: unknown[] = [reply, { ...reply, repository }, { ...reply, repository, extra: 1 }, { ...reply, repository: { ...repository, folder: "a/b" } }];
  const listed = { position: 0, repository: "example/project", repositoryId: null, folder: null };
  const lists: unknown[] = [{ repositories: [listed] }, { repositories: [{ ...listed, later: true }] }, { repositories: [] },
    { repositories: [{ ...listed, folder: ".git" }] }, { repositories: Array.from({ length: 11 }, () => listed) }];
  for (const [mine, shared, values] of [[local.SyncGrantRequestSchema, protocol.SyncGrantRequestSchema, requests],
    [local.SyncRepositoryGrantReplySchema, protocol.SyncRepositoryGrantReplySchema, replies],
    [local.SyncRepositoryListSchema, protocol.SyncRepositoryListSchema, lists]] as const)
    for (const value of values) {
      const a = mine.safeParse(value), b = shared.safeParse(value);
      expect(a.success, JSON.stringify(value)).toBe(b.success);
      if (a.success) expect(a.data).toEqual(b.data);
    }
});

it("keeps a checked-in sync link through a 13-hour gap without extending commands or a replaced registration", () => {
  // Run the production predicates with a local clock, expressing PostgreSQL intervals in seconds.
  const db = new DatabaseSync(":memory:");
  try {
    const hour = 3600;
    let now = 0;
    db.function("clock_timestamp", () => now);
    db.function("greatest", (a, b) => Math.max(Number(a), Number(b)));
    const query = db.prepare(`WITH c(workspace_id, user_id, device_id, registration_id, connected_at, last_used_at,
        is_latest_sender, disconnected_at) AS (VALUES (1, 2, 3, 4, 0, 0, 0, NULL)),
      cloud_v2_sync_check_ins(workspace_id, user_id, device_id, registration_id, checked_at) AS (VALUES (1, 2, 3, 4, ?))
      SELECT ${commandLinkLive("c", "?")} AS commands, ${syncLinkLive("c", "?")} AS sync, ${syncCheckInDue("c")} AS due FROM c`
      .replaceAll(/interval '([^']+)'/g, "unixepoch('1970-01-01', '+$1')"));
    const live = (checkedAt: number | null, registration = 4) => query.get(checkedAt, registration, registration);
    expect(live(0)).toEqual({ commands: 1, sync: 1, due: 0 });
    now = 12 * hour - 1;
    expect(live(0)).toMatchObject({ commands: 1, sync: 1 });
    now++;
    expect(live(0)).toMatchObject({ commands: 0, sync: 1 });
    now = 13 * hour;
    expect(live(null)).toMatchObject({ commands: 0, sync: 0 });
    expect(live(0)).toEqual({ commands: 0, sync: 1, due: 1 });
    expect(live(now)).toEqual({ commands: 0, sync: 1, due: 0 });
    expect(live(now, 5)).toMatchObject({ commands: 0, sync: 0 });
    now += 7 * 24 * hour;
    expect(live(13 * hour)).toMatchObject({ commands: 0, sync: 0 });
  } finally { db.close(); }
});
