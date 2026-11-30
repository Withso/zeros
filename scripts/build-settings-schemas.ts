// Build the published settings JSON-schema artifacts from the zod source of
// truth (apps/desktop/src/engine/settings/schema.ts). Output is committed into the
// marketing site so the files serve from zeros.build/schemas/ — the URLs
// every settings.toml references via "$schema".
//
//   pnpm schemas:build        (runs under tsx — no bun required, Node-portable)
//
// Re-run whenever the zod schemas change; CI/diff review catches drift.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  RETIRED_SETTINGS,
  repoLocalSettingsSchema,
  workspaceLocalSettingsSchema,
  SCHEMA_URL_WORKSPACE,
  SCHEMA_URL_REPO,
  SCHEMA_URL_USER,
  userSettingsSchema,
} from "../apps/desktop/src/engine/settings/schema";
import { designManifestSchema } from "../apps/desktop/src/engine/design/manifest";
import { designDirectoryRegistrySchema } from "../apps/desktop/src/engine/design/metadata";

// `import.meta.dir` is bun-only; derive the script dir portably so this runs
// under tsx/node too.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(HERE, "..", "apps", "marketing", "public", "schemas");

type JsonSchema = Record<string, unknown> & {
  properties?: Record<string, JsonSchema>;
  patternProperties?: Record<string, JsonSchema>;
};

function acceptRetiredSettings(schema: JsonSchema, scope: "repo" | "user" | "workspace") {
  for (const key of RETIRED_SETTINGS) {
    const [table, field] = key.split(".");
    if (key === "workspaces" && scope === "workspace") continue;
    const target = field ? schema.properties?.[table] : schema;
    if (!target) continue;
    // Keep old files valid without advertising retired names as editor completions.
    (target.patternProperties ??= {})[`^${field ?? table}$`] = {
      deprecated: true,
      description: `Retired setting. Zeros ignores ${key}.`,
    };
  }
}

function emit(
  fileName: string,
  schema: z.ZodType,
  id: string,
  title: string,
  description: string,
  settingsScope?: "repo" | "user" | "workspace",
) {
  const json = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
  }) as JsonSchema;
  if (settingsScope) acceptRetiredSettings(json, settingsScope);
  const out = {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: id,
    title,
    description,
    ...json,
  };
  delete (out as Record<string, unknown>)["$defs"]; // zod emits none here; keep output minimal if it appears empty
  const file = path.join(OUT_DIR, fileName);
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`, "utf8");
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
}

mkdirSync(OUT_DIR, { recursive: true });
emit(
  "settings.repo.schema.json",
  repoLocalSettingsSchema,
  SCHEMA_URL_REPO,
  "Zeros repository settings",
  "Personal repository settings (<repo>/.zeros/settings.local.toml). Excluded through Git's local info/exclude; inherited by linked local worktrees unless their private overrides replace a value. Never commit this file.",
  "repo",
);
emit(
  "settings.schema.json",
  userSettingsSchema,
  SCHEMA_URL_USER,
  "Zeros user settings",
  "User-wide Zeros settings (~/.zeros/settings.toml). Includes user-only keys (models, tool approvals) that repository settings may not set.",
  "user",
);

emit(
  "settings.workspace.schema.json",
  workspaceLocalSettingsSchema,
  SCHEMA_URL_WORKSPACE,
  "Zeros workspace settings",
  "Private overrides for this checkout (.zeros/settings.toml; settings.local.toml if the branch tracks the old shared filename). Unset values inherit repository and user defaults. Never commit this file.",
  "workspace",
);

// Keep the published schema URL stable for existing editor integrations even
// though new Design folders carry their own design.toml.
emit(
  "design-dir.schema.json",
  designDirectoryRegistrySchema,
  "https://zeros.build/schemas/design-dir.schema.json",
  "Zeros Design directory registry",
  "Legacy central Design directory registry. New Design folders carry their own design.toml manifest with stable identity and document metadata. Entries must remain unique and non-overlapping during migration.",
);

emit(
  "design.schema.json",
  designManifestSchema,
  "https://zeros.build/schemas/design.schema.json",
  "Zeros Design folder manifest",
  "Each Design folder carries design.toml: format zeros-design, envelope version 1, a stable ID and the complete document metadata. Optional nulls are JSON pointers into document for lossless TOML encoding. Commit this file with the Design source; .zeros contains private state.",
);
