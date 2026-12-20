import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type * as Engine from "@zeros/design-engine/host/settings-ops";
import { GitError } from "@zeros/design-engine/git-errors";
import { designHost } from "../host-state";

type Doc = Record<string, unknown>;
type Layer = Parameters<typeof Engine.opSettingsWrite>[0];

// Design reads only its `[design]` table. The VM keeps the desktop's two
// private layers (repository, then this checkout) in its own data directory:
// never in the checkout, where they would be committed or shared.
const LAYERS = ["repo-local", "workspace-local"] as const;
const isRecord = (value: unknown): value is Doc => !!value && typeof value === "object" && !Array.isArray(value);
const storePath = () => join(designHost().dataDir, "design-settings.json");
const layerPath = (layer: string, root: string) => `zeros-settings://${layer}${resolve(root)}`;

function readStore(): Record<string, Doc> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(storePath(), "utf8"));
    return isRecord(parsed) ? parsed as Record<string, Doc> : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, Doc>): void {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, JSON.stringify(store), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function writable(layer: Layer, patch: Doc): void {
  if (!(LAYERS as readonly string[]).includes(layer))
    throw new GitError({ code: "SETTINGS_BAD_LAYER", message: "Cloud workspaces keep only personal Design settings." });
  if (!isRecord(patch) || Object.keys(patch).some(key => key !== "design") || (patch.design !== undefined && !isRecord(patch.design)))
    throw new GitError({ code: "SETTINGS_BAD_PATCH", message: "Cloud workspaces accept only Design settings here." });
}

function apply(current: Doc, patch: Doc): Doc {
  const next: Doc = Object.assign(Object.create(null), current);
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (value === null) delete next[key];
    // A null removes its key at any depth, also inside a table this patch creates.
    else if (isRecord(value)) next[key] = apply(isRecord(next[key]) ? next[key] as Doc : {}, value);
    else next[key] = value;
  }
  return next;
}

function resolveLayers(docs: readonly [string, Doc | undefined][]): ReturnType<typeof Engine.opSettingsResolve> {
  const effective: Doc = Object.create(null);
  const sources: Record<string, string> = Object.create(null);
  const visit = (doc: Doc, layer: string, prefix: string, into: Doc) => {
    for (const [key, value] of Object.entries(doc)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (isRecord(value)) {
        const child = isRecord(into[key]) ? into[key] as Doc : (into[key] = Object.create(null));
        visit(value, layer, `${prefix}${key}.`, child as Doc);
      } else {
        into[key] = value;
        sources[`${prefix}${key}`] = layer;
      }
    }
  };
  for (const [layer, doc] of docs) if (doc) visit(doc, layer, "", effective);
  return { effective, sources, warnings: [] } as ReturnType<typeof Engine.opSettingsResolve>;
}

function layers(repoRoot: string | undefined, mainRepoRoot: string | undefined, override?: { path: string; doc: Doc }) {
  const store = readStore();
  const read = (layer: string, root: string | undefined): [string, Doc | undefined] => {
    if (!root) return [layer, undefined];
    const path = layerPath(layer, root);
    return [layer, override?.path === path ? override.doc : store[path]];
  };
  // A VM checkout is its own repository root, so its checkout layer always applies over the repository layer.
  return [read("repo-local", mainRepoRoot ?? repoRoot), read("workspace-local", repoRoot)] as const;
}

function prepare(layer: Layer, patch: Doc, repoRoot: string | undefined) {
  writable(layer, patch);
  if (!repoRoot) throw new GitError({ code: "SETTINGS_REPO_REQUIRED", message: "Design settings need a checkout." });
  const path = layerPath(layer, repoRoot);
  return { layer, path, doc: apply(readStore()[path] ?? {}, patch), warnings: [] as string[] };
}

export const opSettingsResolve: typeof Engine.opSettingsResolve = (repoRoot, mainRepoRoot) => resolveLayers(layers(repoRoot, mainRepoRoot));

export const opSettingsResolveWithOverride: typeof Engine.opSettingsResolveWithOverride = (repoRoot, mainRepoRoot, override) =>
  resolveLayers(layers(repoRoot, mainRepoRoot, override));

export const opSettingsPreviewWrite: typeof Engine.opSettingsPreviewWrite = (layer, patch, repoRoot) => prepare(layer, patch, repoRoot);

export const opSettingsWrite: typeof Engine.opSettingsWrite = (layer, patch, repoRoot) => {
  const prepared = prepare(layer, patch, repoRoot);
  const store = readStore();
  store[prepared.path] = prepared.doc;
  writeStore(store);
  return prepared;
};
