import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REMOTE_OPERATIONS } from "../../packages/protocol/src/remote-host";
import { diffRevisions, inventory, SURFACES } from "./route-inventory.mjs";

type Row = { surface: string; key: string; files: string[]; attrs?: Record<string, unknown> };

let repo = "";
afterEach(() => { if (repo) rmSync(repo, { recursive: true, force: true }); repo = ""; });

function commit(files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("add", "-A");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  return git("rev-parse", "HEAD");
}

const base = {
  "apps/desktop/electron/ipc/router.ts": "const table = {\n  app_info: notImpl(\"app_info\", 1),\n  keychain_get: notImpl(\"keychain_get\", 1),\n};\n",
  "apps/desktop/electron/main.ts": "setCommand(\"browser:open-window\", handler);\nsetCommand(\"app_info\", handler);\n",
  "apps/desktop/electron/preload.ts": "const ALLOWED_COMMANDS = new Set<string>([\n  \"app_info\", // reachable\n]);\n",
  "apps/desktop/src/engine/workspace/service.ts": [
    "const WRITE_OPS = new Set<string>([\"git.commit\"]);",
    "const REMOTE_READABLE = new Set<string>([\"git.status\"]);",
    "switch (op) {", "  case \"git.status\":", "  case \"git.commit\":", "  case \"browser.open\":", "}",
  ].join("\n"),
  "apps/cloud-worker/src/worker-features.ts": "export const CLOUD_WORKER_FEATURES = [\"sync-v1\", /** note [x] */ BOT_FEATURE];\n",
  "apps/control-plane/src/cloud/bot-routes.ts": [
    "const app = new Hono();",
    "const root = \"/v1/organizations/:org/bots\";",
    "const messages = `${root}/:id/messages`;",
    "app.get(messages, read, handler);",
    "cache.get(key);",
    "for (const action of [\"stop\", \"pause\"] as const) app.on(\"POST\", `${root}/:id/${action}`, write, handler);",
  ].join("\n"),
  "apps/control-plane/src/__tests__/bot-routes.test.ts": "app.get(\"/test-only\", handler);\n",
};

function rowsOf(files: Record<string, string>, surface: string) {
  repo = mkdtempSync(join(tmpdir(), "route-inventory-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const { rows } = inventory({ cwd: repo, rev: commit(files) }) as { rows: Row[] };
  return rows.filter(row => row.surface === surface).map(({ key, attrs }) => attrs ? { key, attrs } : { key });
}

describe("route inventory", () => {
  it("keeps exact source paths in registrations and diffs while excluding test files", () => {
    repo = mkdtempSync(join(tmpdir(), "route-inventory-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "core.quotePath", "true"], { cwd: repo });
    const desktop = "apps/desktop/electron/検索 menu.ts";
    const cloud = "apps/control-plane/src/cloud/検索.ts";
    const before = commit({
      [desktop]: 'ipcMain.handle("search", lookup);',
      [cloud]: 'app.get("/search", lookup);',
      "apps/control-plane/src/cloud/__tests__/nested/routes.ts": 'app.get("/fixture", lookup);',
      "apps/control-plane/src/cloud/routes.test.ts": 'app.get("/test", lookup);',
      "apps/desktop/electron/search.spec.mts": 'ipcMain.handle("spec", lookup);',
      "apps/desktop/electron/search.measure.tsx": 'ipcMain.handle("measure", lookup);',
    });
    const after = commit({ [cloud]: 'app.get("/find", lookup);' });
    const { rows } = inventory({ cwd: repo, rev: before }) as { rows: Row[] };
    expect(rows.map(row => [row.key, row.files])).toEqual([["GET /search", [cloud]], ["search", [desktop]]]);
    const diff = diffRevisions({ cwd: repo, base: before, head: after });
    expect(diff.touchedOwners).toEqual([{ file: cloud, rows: 1 }]);
    expect(diff.added).toEqual([{ surface: "control-plane.route", key: "GET /find", files: [cloud] }]);
  });

  it("reports renderer reachability as unknown without a preload allowlist", () => {
    expect(rowsOf({ "apps/desktop/electron/ipc/router.ts": base["apps/desktop/electron/ipc/router.ts"] }, "electron.command"))
      .toEqual([{ key: "app_info", attrs: { renderer: null, table: true } }, { key: "keychain_get", attrs: { renderer: null, table: true } }]);
  });

  it("reads quoted and uppercase paired-host operations and agrees with the committed catalog", () => {
    const catalog = "export const REMOTE_OPERATIONS = Object.freeze(Object.assign(Object.create(null), {\n" +
      "  'git.status': 'read',\n  // comment: 'not.this': 'read'\n  AGENT_PROMPT: 'run-agent', PTY_LIST: 'terminal',\n}));\n";
    expect(rowsOf({ "packages/protocol/src/remote-host.ts": catalog }, "host.operation")).toEqual([
      { key: "AGENT_PROMPT", attrs: { capability: "run-agent" } },
      { key: "PTY_LIST", attrs: { capability: "terminal" } },
      { key: "git.status", attrs: { capability: "read" } },
    ]);
    const committed = (inventory({ rev: "HEAD" }) as { rows: Row[] }).rows.filter(row => row.surface === "host.operation");
    expect(Object.fromEntries(committed.map(row => [row.key, row.attrs?.capability]))).toEqual({ ...REMOTE_OPERATIONS });
  });

  it("lists only Hono registrations and marks paths it cannot resolve", () => {
    const routes = [
      "const app = new Hono(), listed = \"/v1/approvals\", decided = `${listed}/:id`;",
      "app.get(listed, read, handler);",
      "app.post(decided, write, handler);",
      "const owner = boundary(false);",
      "owner.post(\"/v1/remote/revoke\", handler);",
      "for (const action of names) owner.post(\"/v1/remote/\" + action, handler);",
      "export function mount(app: Hono, path: string) { app.post(`${path}/stop`, handler); }",
      "const cached = store.get(key, fallback), pr = await api.get(canonical, number);",
      "limits.get(`${bucket}:${identity}`, now);",
      "const base = \"/v1/ios\";",
      "app.put(base + \"/installations\", handler);",
      "app.post(PATHS[operation], handler);",
    ].join("\n");
    expect(rowsOf({ "apps/control-plane/src/cloud/routes.ts": routes }, "control-plane.route")).toEqual([
      { key: "GET /v1/approvals" },
      { key: "POST ${path}/stop", attrs: { unresolved: true } },
      { key: "POST /v1/approvals/:id" },
      { key: "POST /v1/remote/revoke" },
      { key: "POST /v1/remote/{action}", attrs: { unresolved: true } },
      { key: "POST {PATHS[operation]}", attrs: { unresolved: true } },
      { key: "PUT /v1/ios/installations" },
    ]);
  });

  it("reads registrations and their restrictions from a committed revision", () => {
    repo = mkdtempSync(join(tmpdir(), "route-inventory-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const revision = commit(base);
    const { rows } = inventory({ cwd: repo, rev: revision }) as { rows: Row[] };
    const find = (surface: string, key: string) => rows.find(row => row.surface === surface && row.key === key);

    expect(find("electron.command", "app_info")).toEqual({
      surface: "electron.command", key: "app_info", attrs: { renderer: true, table: true },
      files: ["apps/desktop/electron/ipc/router.ts", "apps/desktop/electron/main.ts"],
    });
    expect(find("electron.command", "keychain_get")?.attrs).toEqual({ renderer: false, table: true });
    expect(find("electron.command", "browser:open-window")?.attrs).toEqual({ renderer: false, table: false });
    expect(["git.status", "git.commit", "browser.open"].map(op => find("engine.workspace-op", op)?.attrs?.remote))
      .toEqual(["read", "write", "local-only"]);
    expect(rows.filter(row => row.surface === "worker.feature").map(row => row.key)).toEqual(["BOT_FEATURE", "sync-v1"]);
    expect(rows.filter(row => row.surface === "control-plane.route").map(row => row.key)).toEqual([
      "GET /v1/organizations/:org/bots/:id/messages",
      "ON `/v1/organizations/:org/bots/:id/${action}`",
    ]);
  });

  it("reports added, removed and changed registrations with the owners that changed", () => {
    repo = mkdtempSync(join(tmpdir(), "route-inventory-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const before = commit(base);
    const after = commit({
      "apps/desktop/electron/preload.ts": "const ALLOWED_COMMANDS = new Set<string>([\"app_info\", \"keychain_get\"]);\n",
      "apps/desktop/src/engine/workspace/service.ts": base["apps/desktop/src/engine/workspace/service.ts"].replace("  case \"browser.open\":", "  case \"browser.close\":"),
    });
    const diff = diffRevisions({ cwd: repo, base: before, head: after });
    const keys = (rows: Row[]) => rows.map(row => `${row.surface}|${row.key}`);

    expect(keys(diff.added)).toEqual(["engine.workspace-op|browser.close"]);
    expect(keys(diff.removed)).toEqual(["engine.workspace-op|browser.open"]);
    expect(diff.changed).toEqual([{ surface: "electron.command", key: "keychain_get", before: { renderer: false, table: true }, after: { renderer: true, table: true } }]);
    expect(diff.touchedOwners).toEqual([{ file: "apps/desktop/src/engine/workspace/service.ts", rows: 3 }]);
    expect(Object.keys(diff.counts.head)).toEqual(SURFACES.map((spec: { surface: string }) => spec.surface));
  });
});
