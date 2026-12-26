import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { docToRows, EXTRA_ROW_KEY, rowsToDoc, type StoredSettingsLayer } from "../registry";
import { resolveSettings, type ResolvedSettings, type SettingsLayers } from "../resolve";
import type { RawSettingsDoc } from "../schema";

const ENGINE = path.resolve(__dirname, "../..");
const SETTINGS_SECTIONS = new Set([
  "scripts", "git", "prompts", "design", "models", "workspaces", "browser", "computer_use", "simulators",
  "github", "providers", "env", "env_files", "file_include_globs", "mcp", "tool_approvals_enabled",
  "preferences", "preferences_version", "agent_preferences_version", "settings_version", "settings_migration_notes",
]);

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : testFiles(full);
    return entry.name.endsWith(".test.ts") ? [full] : [];
  });
}

/** Constant strings only: literals, substitution-free templates and `[...].join("\n")` arrays. */
function constantText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "join" &&
    ts.isArrayLiteralExpression(node.expression.expression) &&
    node.arguments.length === 1
  ) {
    const separator = constantText(node.arguments[0]!);
    const parts = node.expression.expression.elements.map(constantText);
    if (separator === null || parts.some((part) => part === null)) return null;
    return parts.join(separator);
  }
  return null;
}

/** Every settings document written as a TOML fixture by the engine's existing tests. */
function harvestFixtures(): Array<{ name: string; doc: RawSettingsDoc }> {
  const fixtures = new Map<string, { name: string; doc: RawSettingsDoc }>();
  for (const file of testFiles(ENGINE)) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const text = constantText(node);
      if (text !== null && /[=\]]/.test(text) && text.includes("\n")) {
        try {
          const doc = parseToml(text) as RawSettingsDoc;
          if (Object.keys(doc).some((key) => SETTINGS_SECTIONS.has(key)) && !fixtures.has(text)) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            fixtures.set(text, { name: `${path.relative(ENGINE, file)}:${line + 1}`, doc });
          }
        } catch {
          // Not TOML.
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...fixtures.values()];
}

const EDGE_CASES = `
"$schema" = "https://zeros.build/schemas/settings.schema.json"
settings_version = 2
settings_migration_notes = ["imported from the committed file"]
future_key = "from-a-newer-zeros"
reviewed_on = 2026-01-02
tool_approvals_enabled = "yes"
env_files = [".env", 3]
file_include_globs = [".env*"]

[future_table]
knob = 1
when = 1979-05-27T07:32:00Z
ratio = inf

[prompts]

[git]
remote = "upstream"
base_branch = 7
fetch_submodules = true

[scripts]
setup = "pnpm i"
archive_timeout_seconds = 30
unknown_script = "kept"
run_actions = [{ id = "dev", name = "Dev", command = "pnpm dev", default = true }]

[design]
directory_id = "d_1234567890abcdef"
isolation = "branch"
style_builds = [{ output = ".zeros/design-styles/app.css", command = "pnpm css" }]

[models]
default = "opus"
review = "sonnet"
chat_title_model = "haiku"
model_preferences = [{ agent = "claude", model = "opus", effort = "high" }]
[models.claude_code]
budget_cap_usd = 5.5
idle_timeout_minutes = 60
mystery = true

[browser]
enabled = false
codex_enabled = false
show_agent_cursor = false

[computer_use]
blocked_apps = ["com.example.secret"]
app_access = "ask"

[env]
API_KEY = "\${zeros.secret}"
PLAIN = "1"

[providers.claude]
bedrock = true
aws_region = "us-east-1"
vertex = false
vertex_project = "fixture-project"
vertex_region = "global"

[[mcp.servers]]
name = "docs"
transport = "http"
url = "https://example.invalid/mcp"
headers = { Authorization = "\${zeros.secret}" }

[preferences]
follow_up_behavior = "steer"
appearance = { mode = "dark", codeThemes = { dark = "night" } }
analytics_opt_out = true
`;

function layersFor(layer: StoredSettingsLayer, doc: RawSettingsDoc): SettingsLayers {
  if (layer === "user") return { user: doc };
  if (layer === "repo-local") return { repoLocal: doc };
  return { workspaceLocal: doc };
}

/** Warnings follow document key order, which a row store does not keep; their content must match. */
function comparable(resolved: ResolvedSettings) {
  return { ...resolved, warnings: [...resolved.warnings].sort() };
}

function roundTrip(layer: StoredSettingsLayer, doc: RawSettingsDoc) {
  const rows = docToRows(layer, doc);
  const back = rowsToDoc(rows);
  expect(back.warnings).toEqual([]);
  return { rows, doc: back.doc };
}

describe("settings rows round-trip", () => {
  const fixtures = harvestFixtures();

  it("finds the existing TOML fixtures", () => {
    expect(fixtures.length).toBeGreaterThan(20);
  });

  for (const layer of ["user", "repo-local", "workspace-local"] as const) {
    it(`resolves every existing fixture identically from rows (${layer})`, () => {
      for (const fixture of fixtures) {
        const { doc } = roundTrip(layer, fixture.doc);
        expect({ fixture: fixture.name, resolved: comparable(resolveSettings(layersFor(layer, doc))) }).toEqual({
          fixture: fixture.name,
          resolved: comparable(resolveSettings(layersFor(layer, fixture.doc))),
        });
      }
    });

    it(`keeps unknown keys, wrong types, dates, infinities and empty tables (${layer})`, () => {
      const original = parseToml(EDGE_CASES) as RawSettingsDoc;
      const { rows, doc } = roundTrip(layer, original);
      expect(rows.has(EXTRA_ROW_KEY)).toBe(true);
      expect(comparable(resolveSettings(layersFor(layer, doc)))).toEqual(comparable(resolveSettings(layersFor(layer, original))));
      const { $schema: _schema, settings_version: _version, ...stored } = original;
      expect(sortDeep(doc)).toEqual(sortDeep(stored));
      expect((doc.future_table as { when: unknown }).when).toBeInstanceOf(Date);
      expect(sortDeep(rowsToDoc(docToRows(layer, doc)).doc)).toEqual(sortDeep(doc));
    });
  }

  it("stores registered values as typed rows and strings as written", () => {
    const rows = docToRows("user", parseToml(EDGE_CASES) as RawSettingsDoc);
    expect(rows.get("scripts_setup")).toBe("pnpm i");
    expect(rows.get("git_fetch_submodules")).toBe("true");
    expect(rows.get("scripts_archive_timeout_seconds")).toBe("30");
    expect(rows.get("env")).toBe('{"API_KEY":"${zeros.secret}","PLAIN":"1"}');
    expect(rows.has("git_base_branch")).toBe(false);
    expect(rows.has("tool_approvals_enabled")).toBe(false);
    expect(rows.has("settings_migration_notes")).toBe(false);
    expect(docToRows("repo-local", parseToml(EDGE_CASES) as RawSettingsDoc).get("settings_migration_notes")).toBe(
      '["imported from the committed file"]',
    );
  });

  it("keeps a value a layer may not hold out of its typed rows", () => {
    const rows = docToRows("repo-local", { env: { A: "1" }, models: { default: "opus", review: "sonnet" } });
    expect([...rows.keys()].sort()).toEqual([EXTRA_ROW_KEY, "models_review"]);
    expect(rowsToDoc(rows).doc).toEqual({ env: { A: "1" }, models: { default: "opus", review: "sonnet" } });
  });

  it("reports an unreadable row instead of throwing", () => {
    const { doc, warnings } = rowsToDoc([["git_fetch_submodules", "not json"], ["git_remote", "origin"]]);
    expect(doc).toEqual({ git: { remote: "origin" } });
    expect(warnings).toHaveLength(1);
  });
});

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep((value as Record<string, unknown>)[key])]));
  return value;
}

describe("settings residual row", () => {
  it("never copies prototype keys out of the residual row", () => {
    const { doc } = rowsToDoc([[EXTRA_ROW_KEY, '[__proto__]\npolluted = true\n[constructor]\npolluted = true\n']]);
    expect(Object.hasOwn(doc, "__proto__")).toBe(false);
    expect(Object.hasOwn(doc, "constructor")).toBe(false);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });
});
