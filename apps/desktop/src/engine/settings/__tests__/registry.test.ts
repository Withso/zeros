import { describe, expect, it } from "vitest";
import { z } from "zod";
import { personalPreferencesSchema } from "@zeros/protocol/personal-preferences";
import {
  NOT_STORED_TOP_LEVEL_KEYS,
  SETTINGS_REGISTRY,
  type StoredSettingsLayer,
} from "../registry";
import {
  repoLocalSettingsSchema,
  sanitizeLayer,
  userSettingsSchema,
  workspaceLocalSettingsSchema,
} from "../schema";

function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  while (current instanceof z.ZodOptional || current instanceof z.ZodDefault || current instanceof z.ZodNullable)
    current = current.unwrap() as z.ZodType;
  return current;
}

function leaves(schema: z.ZodType, prefix: string[] = []): string[][] {
  const inner = unwrap(schema);
  if (!(inner instanceof z.ZodObject)) return [prefix];
  return Object.entries(inner.shape as Record<string, z.ZodType>).flatMap(([key, child]) => leaves(child, [...prefix, key]));
}

function covered(path: string[]): boolean {
  if (path.length === 1 && NOT_STORED_TOP_LEVEL_KEYS.includes(path[0]!)) return true;
  return SETTINGS_REGISTRY.some(
    (entry) => entry.path.length <= path.length && entry.path.every((part, index) => part === path[index]),
  );
}

const STORED_LAYERS: StoredSettingsLayer[] = ["user", "repo-local", "workspace-local"];

describe("settings key registry", () => {
  it("registers every schema leaf, directly or inside a JSON collection", () => {
    const schemaLeaves = [
      ...leaves(userSettingsSchema),
      ...leaves(repoLocalSettingsSchema),
      ...leaves(workspaceLocalSettingsSchema),
      ...leaves(personalPreferencesSchema, ["preferences"]),
    ];
    const missing = schemaLeaves.filter((path) => !covered(path)).map((path) => path.join("."));
    expect(missing).toEqual([]);
    expect(schemaLeaves.length).toBeGreaterThan(80);
  });

  it("uses unique flat snake_case keys that cannot collide with store bookkeeping or internal flags", () => {
    const keys = SETTINGS_REGISTRY.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^[a-z][a-z0-9_]*$/);
    for (const internal of ["legacy-agent-history-migrated", "state-db-migrated", "code-review.local-human.v1", "settings_toml_import_complete", "repo_local_settings_import_complete"])
      expect(keys).not.toContain(internal);
  });

  it("registers only schema paths or tables of them, except retired keys", () => {
    const known = new Set(
      [...leaves(userSettingsSchema), ...leaves(repoLocalSettingsSchema), ...leaves(personalPreferencesSchema, ["preferences"])].flatMap((p) => p.map((_, i) => p.slice(0, i + 1).join("."))),
    );
    const unknown = SETTINGS_REGISTRY.filter((entry) => !entry.deprecated && !known.has(entry.path.join(".")));
    expect(unknown.map((entry) => entry.key)).toEqual([]);
  });

  it("allows each key in exactly the layers the resolver accepts it from", () => {
    const refused = (warnings: string[], top: string) =>
      warnings.some((w) => w.startsWith(`${top}: user-only key`) || w.startsWith(`${top}: not read from repo settings`));
    for (const entry of SETTINGS_REGISTRY) {
      if (entry.path[0] === "settings_migration_notes") continue;
      const [top] = entry.path;
      for (const layer of STORED_LAYERS) {
        const { warnings } = sanitizeLayer({ [top!]: entry.path.length > 1 ? {} : "probe" }, layer);
        let accepted = !refused(warnings, top!);
        // Repository layers accept only the review model, its effort and Fast from the models table.
        if (top === "models" && layer !== "user") accepted = ["review", "review_effort", "review_fast"].includes(entry.path[1]!);
        expect({ key: entry.key, layer, accepted }).toEqual({ key: entry.key, layer, accepted: entry.layers.includes(layer) });
      }
    }
  });

  it("records the built-in defaults the resolver applies", () => {
    const byKey = new Map(SETTINGS_REGISTRY.map((entry) => [entry.key, entry]));
    expect(byKey.get("git_remote")?.default).toBe("origin");
    expect(byKey.get("git_base_branch")?.default).toBe("main");
    expect(byKey.get("browser_claude_enabled")?.default).toBe(false);
    expect(byKey.get("prompts_general")?.default).toBeUndefined();
  });
});
