import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
    "const root = \"/v1/organizations/:org/bots\";",
    "const messages = `${root}/:id/messages`;",
    "app.get(messages, read, handler);",
    "cache.get(key);",
    "for (const action of [\"stop\", \"pause\"] as const) app.on(\"POST\", `${root}/:id/${action}`, write, handler);",
  ].join("\n"),
  "apps/control-plane/src/__tests__/bot-routes.test.ts": "app.get(\"/test-only\", handler);\n",
};

describe("route inventory", () => {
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
