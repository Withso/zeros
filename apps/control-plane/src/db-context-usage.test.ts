import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Integration tests connect as a superuser, which bypasses row-level security,
// so a raw pool read of a FORCE RLS table returns rows in tests and none in
// production. Every connection the application takes from a pool must go
// through withSystemTx, withSystemStatement or withUserTx, which set the
// RLS context. A raw `pool.query`, `pool.connect()` or dedicated `pg.Client`
// is allowed only at a reviewed site below.

/** `file#function` → why the raw connection is safe there. */
const ALLOWED: Record<string, string> = {
  "src/db.ts#withUserTx": "The helper itself: sets the user RLS context on the acquired client.",
  "src/db.ts#withSystemStatement": "The helper itself: sets the system RLS context on the acquired client.",
  "src/db.ts#withSystemTx": "The helper itself: sets the system RLS context on the acquired client.",
  "src/db.ts#createPool": "Wraps pool.query only to name its caller in the wire census; the caller's own query is the reviewed site.",
  "src/app.ts#createApp": "Health and readiness probes run SELECT 1 only.",
  "src/cloud/rehearsal/live.ts#liveDatabase":
    "The rehearsal (operator tooling, never the server): its own read client sets app.system as its own statement in each read transaction (SET_APP_SYSTEM).",
  "src/cloud/rehearsal/live.ts#localDatabase":
    "The rehearsal against a local Dev stack: the same client, and each read or write transaction sets app.system first (SET_APP_SYSTEM).",
  "src/cloud/rehearsal/live.ts#asTableOwner":
    "The rehearsal's Pro operator: reads the table's owner from pg_class (no RLS), then hands the pool to manageAccountPro, which sets its own context.",
  "src/postgres-notifications.ts#acquire": "Dedicated LISTEN session; it issues only LISTEN/UNLISTEN.",
  "src/workos-provider-locks.ts#connectBeforeDeadline": "Session holder for WorkOS advisory locks; it never reads tables.",
  "src/cloud/computer.ts#withBuildLock": "Session holder for Computer build/erasure advisory locks only; table access uses separate withSystemTx connections.",
  "src/cloud/runtime-build-drain.ts#operatorTransaction":
    "Release operator retains the migration role and sets app.system in its own transaction; the runtime role cannot write drain leases.",
  "src/development-environment.ts#assertHostedDatabaseOwnership":
    "Reads zeros_development_identity (no RLS) and pg_roles to prove runtime privileges.",
  "src/dev-connections/bootstrap.ts#bootstrapDevConnectionDatabase":
    "Administrative bootstrap of the separate dev_connections database.",
  "src/dev-connections/migrate.ts#migrateDevConnections": "Migration owner of the separate dev_connections database.",
  "src/dev-connections/migrate.ts#checkDevConnectionsSchema": "Reads the dev_connections migration ledger, which has no RLS.",
  "src/dev-connections/quarantine.ts#quarantineRestoredConnections":
    "Separate dev_connections database; sets its own broker authority per transaction.",
  "src/dev-connections/store.ts#tx": "Separate dev_connections database; sets role and broker authority per transaction.",
  "src/migrate.ts#withMigrationClient": "Migration runner on the migration-owner connection.",
  "src/migrate.ts#planMigrations": "Migration planner on the migration-owner connection.",
  "src/reset-database.ts#resetPublicSchema": "Operator database reset on the owner connection.",
  "src/reset-database.ts#inspectRowCounts": "Operator reset approval counts on the owner connection.",
  // Operator CLIs open their own transaction and set app.system before any
  // table access, on the pool the operator supplies.
  "src/account-pro.ts#manageAccountPro": "Guarded Pro transaction; sets app.system before accessing account tables.",
  "src/manage-cloud-execution.ts#manageCloudExecution": "Migration-owner CLI; sets the central transaction-local system/protocol context before accessing tables.",
  "src/manage-cloud-workspace-entitlement.ts#manageCloudWorkspaceEntitlement":
    "Operator CLI; sets app.system in its own transaction.",
  "src/manage-staff.ts#staffTransaction": "Both staff operations set app.system before reading accounts in their shared transaction helper.",
  "src/manage-workos-provider-erasure.ts#inspectWorkOSProviderErasureReadiness":
    "Operator CLI; sets app.system in its own transaction.",
  "src/manage-workos-provider-erasure.ts#manageWorkOSProviderErasureEvidenceUnlocked":
    "Operator CLI; sets app.system in its own transaction.",
};

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return sources(file);
    return entry.name.endsWith(".ts") && !/test|fixture|\.measure\.ts$/.test(entry.name) ? [file] : [];
  });
}

function enclosingFunctionName(node: ts.Node): string {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name)
      return current.name.getText();
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isVariableDeclaration(current.parent))
      return current.parent.name.getText();
    if (ts.isConstructorDeclaration(current)) return "constructor";
  }
  return "<module>";
}

const POOL_RECEIVER = /pool$/i;

/** Raw connection sites in one source file, as `file#function:line` keys. */
export function rawConnectionSites(file: string, text: string): Array<{ key: string; line: number }> {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const sites: Array<{ key: string; line: number }> = [];
  const record = (node: ts.Node) =>
    sites.push({
      key: `${file}#${enclosingFunctionName(node)}`,
      line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    });
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      const receiverName = ts.isPropertyAccessExpression(receiver)
        ? receiver.name.text
        : ts.isIdentifier(receiver)
          ? receiver.text
          : ts.isCallExpression(receiver) || receiver.kind === ts.SyntaxKind.SuperKeyword
            ? ""
            : receiver.getText();
      if ((method === "query" || method === "connect") && POOL_RECEIVER.test(receiverName)) record(node);
    }
    // The receiver check above is name-based; this keeps it sound by making
    // every Pool-typed binding carry a name it recognizes.
    if (
      (ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.type &&
      /^(?:Pick<\s*)?(?:pg\.)?Pool\b/.test(node.type.getText()) &&
      !POOL_RECEIVER.test(node.name.getText())
    )
      record(node);
    if (ts.isNewExpression(node)) {
      const created = node.expression.getText();
      if (created === "Client" || created === "pg.Client") record(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return sites;
}

describe("database context usage", () => {
  it("flags a raw pool read of an RLS table outside the context helpers", () => {
    const source = `
      import { withSystemTx } from "./db.js";
      export async function readRevision(pool: pg.Pool, id: string) {
        return (await pool.query("SELECT revision FROM cloud_workspaces WHERE id = $1", [id])).rows;
      }
      export async function viaHelper(pool: pg.Pool) {
        return withSystemTx(pool, async client => client.query("SELECT 1"));
      }
      export async function renamed(db: pg.Pool) {
        return db.query("SELECT 1");
      }
      export class Store {
        constructor(private readonly pool: pg.Pool) {}
        async lease() { const client = await this.pool.connect(); client.release(); }
      }
    `;
    expect(rawConnectionSites("src/example.ts", source)).toEqual([
      { key: "src/example.ts#readRevision", line: 4 },
      { key: "src/example.ts#renamed", line: 9 },
      { key: "src/example.ts#lease", line: 14 },
    ]);
  });

  it("reviews independent operator pools for seat-affecting writes", () => {
    const commands = ["src", "../../scripts/release"].flatMap(dir => readdirSync(dir)
      .filter(name => name.endsWith(".ts") && name !== "db.ts" && !name.startsWith("test-") && !name.includes(".test"))
      .filter(name => /\b(?:createMigrationPool|new (?:pg\.)?Pool)\s*\(/.test(readFileSync(path.join(dir, name), "utf8"))));
    expect(commands.sort()).toEqual([
      // Benefit writers, which all use the first two transaction entry points below, and the execution command.
      "alpha-test-pro.ts", "alpha-test-staff.ts", "dev-preview-pro.ts", "manage-account-pro.ts",
      "manage-staff.ts", "staff-owner-bootstrap-cli.ts", "manage-cloud-execution.ts",
      // Server pools, legacy workspace quotas, provider evidence and schema administration.
      "index.ts", "manage-cloud-workspace-entitlement.ts", "manage-release-migration.ts",
      "manage-workos-provider-erasure.ts", "migrate.ts", "migration-cli.ts", "reset-database.ts",
    ].sort());
    for (const file of ["account-pro.ts", "manage-staff.ts", "manage-cloud-execution.ts"])
      expect(readFileSync(path.join("src", file), "utf8")).toContain("operatorDatabaseContext(pool)");
  });

  it("takes every pool connection through an RLS context helper or a reviewed site", () => {
    const root = path.resolve(".");
    const unreviewed: string[] = [];
    const used = new Set<string>();
    for (const file of sources(path.resolve("src"))) {
      const relative = path.relative(root, file).split(path.sep).join("/");
      for (const site of rawConnectionSites(relative, readFileSync(file, "utf8"))) {
        if (ALLOWED[site.key]) used.add(site.key);
        else unreviewed.push(`${site.key}:${site.line}`);
      }
    }
    expect(unreviewed).toEqual([]);
    expect(Object.keys(ALLOWED).filter(key => !used.has(key))).toEqual([]);
    for (const reason of Object.values(ALLOWED)) expect(reason.length).toBeGreaterThan(10);
  });
});
