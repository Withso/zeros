import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { Config } from "./config.js";
import { createReleaseIdentityRoutes } from "./release-identity.js";

const sha = "a".repeat(40);
const manifest = [{ name: "0001_initial.sql", checksum: `sha256:${"b".repeat(64)}` }];
const rollbackManifest = [...manifest, { name: "0121_cloud_github_connection_authority.sql", checksum: `sha256:${"c".repeat(64)}` }];
const config = { deploymentChannel: "alpha", databaseMaintenanceMode: false, cloudV2: null } as Config;
function harness(overrides: Partial<Config> = {}, ledger: Array<{ name: string; checksum: string | null; phase?: string | null }> = manifest, expected = manifest) {
  const readLedger = vi.fn(async () => ledger);
  const app = createReleaseIdentityRoutes({ ...config, ...overrides }, {} as pg.Pool, {
    sourceSha: sha, readManifest: async () => expected, readLedger,
  });
  return { app, readLedger };
}
describe("public release readiness", () => {
  it("allows the exact earlier session records alias alongside its verified canonical entry", async () => {
    const current = { name: "0333_cloud_v2_session_records.sql", checksum: `sha256:${"c".repeat(64)}` };
    const alias = { ...current, name: "0331_cloud_v2_session_records.sql" };
    for (const [checksum, status] of [[current.checksum, 200], [null, 503], [manifest[0]!.checksum, 503]] as const) {
      const { app } = harness({}, [{ ...alias, checksum }, current], [current]);
      expect((await app.request("/v1/release-identity")).status).toBe(status);
    }
  });

  it.each(["alpha", "production"] as const)("advertises build-drain v1 for a ready configured cloud service (%s)", async deploymentChannel => {
    const { app, readLedger } = harness({ deploymentChannel, cloudV2: { runtime: { sha256: "c".repeat(64) } } as NonNullable<Config["cloudV2"]> });
    const responses = await Promise.all([app.request("/v1/release-identity"), app.request("/v1/release-identity")]);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ready: true, runtimeBuildDrainVersion: 1 });
    }
    expect(readLedger).toHaveBeenCalledOnce();
  });

  it.each(["disabled", "maintenance", "invalid-source", "unknown-source", "pending-migrations", "unknown-migrations"] as const)(
    "withholds build-drain capability when readiness is %s", async state => {
      const readLedger = vi.fn(async () => state === "pending-migrations" ? []
        : state === "unknown-migrations" ? [{ ...manifest[0]!, checksum: null }] : manifest);
      const app = createReleaseIdentityRoutes({ ...config, databaseMaintenanceMode: state === "maintenance",
        cloudV2: state === "disabled" ? null : { runtime: { sha256: "c".repeat(64) } } as NonNullable<Config["cloudV2"]> }, {} as pg.Pool, {
        sourceSha: state === "invalid-source" ? "invalid" : state === "unknown-source" ? "" : sha,
        readManifest: async () => manifest, readLedger,
      });
      const response = await app.request("/v1/release-identity");
      expect(response.status).toBe(state === "disabled" ? 200 : 503);
      expect(await response.json()).toMatchObject({ runtimeBuildDrainVersion: null });
      expect(readLedger).toHaveBeenCalledOnce();
    },
  );

  it.each(["alpha", "production"] as const)("advertises canary support only on a configured Alpha (%s)", async deploymentChannel => {
    const { app } = harness({ deploymentChannel, cloudV2: { runtime: { sha256: "c".repeat(64) }, runtimeCanary: {} } as NonNullable<Config["cloudV2"]> });
    expect(await (await app.request("/v1/release-identity")).json()).toMatchObject({ runtimeCanaryAdmission: deploymentChannel === "alpha" ? 1 : null });
  });

  it("reports the live runtime pin without claiming legacy pins were qualified", async () => {
    const { app } = harness({ cloudV2: { runtime: { sha256: "c".repeat(64) } } as NonNullable<Config["cloudV2"]> });
    const response = await app.request("/v1/release-identity");
    expect(await response.json()).toMatchObject({ worker: { sha256: "c".repeat(64), sourceSha: null }, workerQualified: false });
  });

  it.each([true, false])("binds qualification to the exact live runtime digest (matching=%s)", async matching => {
    const release = { version: 1, sha256: "c".repeat(64), sourceSha: "d".repeat(40), sourceSha256: "e".repeat(64),
      qualification: { channel: "alpha", runId: "123456", runAttempt: 1, completedAt: "2026-11-01T10:00:00.000Z",
        receiptSha256: "f".repeat(64), deleted: true } };
    const live = matching ? release.sha256 : "a".repeat(64);
    const { app } = harness({ cloudV2: { runtime: { sha256: live, release } } as unknown as NonNullable<Config["cloudV2"]> });
    const response = await app.request("/v1/release-identity");
    expect(await response.json()).toMatchObject({ worker: { sha256: live, sourceSha: matching ? release.sourceSha : null }, workerQualified: matching });
  });

  it("reports a verified exact identity without authentication and shares polls", async () => {
    const { app, readLedger } = harness();
    const [a, b] = await Promise.all([app.request("/v1/release-identity"), app.request("/v1/release-identity")]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(await a.json()).toMatchObject({ version: 1, ready: true, sourceSha: sha, channel: "alpha", maintenance: false,
      migrations: { state: "current", head: "0001_initial.sql", expectedHead: "0001_initial.sql" }, cloud: { enabled: false }, worker: null });
    expect(readLedger).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["one", ["0122_migration_phases.sql"]],
    ["multiple unordered", ["0123_future_expand.sql", "0122_migration_phases.sql"]],
  ] as const)("reports a ready rollback identity with %s newer expand rows", async (_label, names) => {
    const ledger = [...rollbackManifest, ...names.map(name => ({ name, checksum: `sha256:${"d".repeat(64)}`, phase: "expand" }))];
    const { app } = harness({}, ledger, rollbackManifest);
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ready: true, migrations: {
      state: "current", head: [...names].sort().at(-1), expectedHead: "0121_cloud_github_connection_authority.sql",
      manifestSha256: createHash("sha256").update(JSON.stringify(rollbackManifest)).digest("hex"),
    } });
  });
  it.each(["contract", "legacy", "unexpected", undefined, null])("rejects a newer row with phase %s", async phase => {
    const { app } = harness({}, [...rollbackManifest, { name: "0122_future.sql", checksum: `sha256:${"d".repeat(64)}`, phase }], rollbackManifest);
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, migrations: { state: "unknown", head: null } });
  });
  it.each(["0000_unknown_expand.sql", "0002_unknown_expand.sql", "0121_unknown_expand.sql", "0123_invalid-name.sql"])(
    "rejects historical, interleaved or malformed expand row %s", async name => {
      const { app } = harness({}, [...rollbackManifest, { name, checksum: `sha256:${"d".repeat(64)}`, phase: "expand" }], rollbackManifest);
      const response = await app.request("/v1/release-identity");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ready: false, migrations: { state: "unknown", head: null } });
    },
  );
  it.each([`sha256:${"e".repeat(64)}`, null])("rejects known checksum drift %s even with newer expand rows", async checksum => {
    const { app } = harness({}, [{ ...rollbackManifest[0]!, checksum }, rollbackManifest[1]!,
      { name: "0122_migration_phases.sql", checksum: `sha256:${"d".repeat(64)}`, phase: "expand" }], rollbackManifest);
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, migrations: { state: "unknown", head: null } });
  });
  it("does not count newer expand rows as missing packaged migrations", async () => {
    const { app } = harness({}, [rollbackManifest[0]!,
      { name: "0122_migration_phases.sql", checksum: `sha256:${"d".repeat(64)}`, phase: "expand" }], rollbackManifest);
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, migrations: {
      state: "pending", head: "0122_migration_phases.sql", expectedHead: "0121_cloud_github_connection_authority.sql",
    } });
  });
  it("rejects duplicate ledger rows even when they are newer expand migrations", async () => {
    const newer = { name: "0122_migration_phases.sql", checksum: `sha256:${"d".repeat(64)}`, phase: "expand" };
    const { app } = harness({}, [...rollbackManifest, newer, newer], rollbackManifest);
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, migrations: { state: "unknown", head: null } });
  });
  it("reads a pre-0122 ledger without requiring a phase column", async () => {
    const query = vi.fn(async (text: string) => ({ rows: text.startsWith("SELECT name, checksum") ? rollbackManifest : [] }));
    const client = { query, release: vi.fn() };
    const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool;
    const app = createReleaseIdentityRoutes(config, pool, { sourceSha: sha, readManifest: async () => rollbackManifest });
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ready: true, migrations: {
      state: "current", head: "0121_cloud_github_connection_authority.sql", expectedHead: "0121_cloud_github_connection_authority.sql",
    } });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("COALESCE(to_jsonb(schema_migrations)->>'phase', 'legacy') AS phase"));
  });
  it("reports maintenance and pending schemas as unready", async () => {
    const { app } = harness({ databaseMaintenanceMode: true }, []);
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, maintenance: true, migrations: { state: "pending" } });
  });
  it("coalesces a hundred anonymous polls even with different query strings", async () => {
    const readLedger = vi.fn(async () => manifest);
    const app = createReleaseIdentityRoutes({ ...config, cloudV2: {} as NonNullable<Config["cloudV2"]> }, {} as pg.Pool, {
      sourceSha: sha, readManifest: async () => manifest, readLedger,
    });
    const responses = await Promise.all(Array.from({ length: 100 }, (_, n) => app.request(`/v1/release-identity?uncached=${n}`)));
    expect(responses.every(response => response.status === 200)).toBe(true);
    expect(readLedger).toHaveBeenCalledOnce();
  });
  it("rejects checksum drift and never reflects ledger data or driver errors", async () => {
    const { app } = harness({}, [{ name: "postgres://private", checksum: "secret" }]);
    const response = await app.request("/v1/release-identity");
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private");
    const failed = createReleaseIdentityRoutes(config, {} as pg.Pool, { sourceSha: sha,
      readManifest: async () => manifest, readLedger: async () => { throw new Error("sensitive-driver-message"); } });
    expect(await (await failed.request("/v1/release-identity")).text()).not.toContain("sensitive");
  });

  it("exposes controlled state and rejects unknown source identity", async () => {
    const app = createReleaseIdentityRoutes(config, {} as pg.Pool, {
      sourceSha: "untrusted\nvalue", readManifest: async () => manifest, readLedger: async () => [],
      migrationStatus: { state: "controlled_migration_pending", migration: "0001_initial.sql", dependentRuntime: "cloud_workspaces" },
    });
    expect(await (await app.request("/v1/release-identity")).json()).toMatchObject({ ready: false, sourceSha: null, migrations: { state: "controlled" } });
  });

});
