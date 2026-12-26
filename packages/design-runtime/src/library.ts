import { createHash, randomUUID } from "node:crypto";
import postcss from "postcss";
import { DESIGN_LIMITS, type DesignLibraryAction, type DesignLibraryResult } from "@zeros/protocol/cloud-design";
import { previewScene } from "./canvas-file";
import { TOKENS_SEED } from "./document-seeds";
import { DESIGN_MANIFEST_FILE, HIDDEN_DESIGN_MANIFEST_FILE, parseDesignManifest, serializeDesignRegistration } from "./manifest";
import { DESIGN_RULES } from "./project-rules";
import { DesignSourceConflict, type DesignFileHost } from "./source-store";
import { readDesignStyleSourceCatalog } from "./style-catalog";
import { readDesignThemeCatalog } from "./themes";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type Publish = (host: DesignFileHost, edits: { path: string; before: string | null; after: string | null }[], live: () => boolean) => Promise<void>;

export async function updateLibrary(host: DesignFileHost, action: DesignLibraryAction, live: () => boolean, publish: Publish): Promise<DesignLibraryResult> {
  const { directory } = action;
  const marker = directory + "/meta/" + DESIGN_MANIFEST_FILE;
  const inactive = directory + "/meta/" + HIDDEN_DESIGN_MANIFEST_FILE;
  const path = directory + "/meta/canvas.json";
  const tokens = directory + "/tokens.css";
  const check = () => { if (!live()) throw new DesignSourceConflict(); };
  check();
  if (action.kind === "new") {
    const directoryId = "design_" + randomUUID().replaceAll("-", "");
    const canvas = JSON.stringify({ version: 2, frames: {},
      pages: [{ id: "main", title: "Page 1", folder: "page", frames: [] }] }, null, 2) + "\n";
    if (!await host.reserve?.(directory)) throw new DesignSourceConflict();
    await publish(host, [
      { path, before: null, after: canvas },
      { path: tokens, before: null, after: TOKENS_SEED },
      { path: directory + "/rules.md", before: null, after: DESIGN_RULES },
      { path: marker, before: null, after: serializeDesignRegistration(directoryId, 3) },
    ], live);
    return { directory, directoryId, revision: digest(canvas) };
  }
  const before = await host.read(path);
  previewScene(before);
  const revision = digest(before);
  const registration = await host.read(action.kind === "register" ? inactive : marker);
  const parsed = parseDesignManifest(registration);
  if (parsed?.version !== 3) throw new DesignSourceConflict();
  const directoryId = parsed.id;
  if (action.kind !== "register" && (revision !== action.revision || directoryId !== action.directoryId))
    throw new DesignSourceConflict();
  const result = { directory, directoryId, revision };
  check();
  if (action.kind === "unregister" || action.kind === "register") {
    const removing = action.kind === "unregister";
    // Retain the exact marker so registration is reversible without losing identity.
    await publish(host, [
      { path: removing ? inactive : marker, before: null, after: registration },
      { path: removing ? marker : inactive, before: registration, after: null },
    ], live);
    return result;
  }
  if (action.kind === "rename") {
    if (await host.read(marker) !== registration || !await host.rename?.(directory, action.name)) throw new DesignSourceConflict();
    return { ...result, directory: action.name };
  }
  const doc = JSON.parse(before);
  const original = await host.read(tokens).catch(() => null);
  const current = original ?? null;
  if (current !== null && Buffer.byteLength(current) > DESIGN_LIMITS.source) throw new Error("Styles exceed the edit limit.");
  const version = current === null ? null : digest(current);
  if (action.kind === "styles") {
    const sources = readDesignStyleSourceCatalog(doc).declarations.map(({ title, path }) => ({ title, path }));
    check();
    return { ...result, styles: { css: current ?? "", version, sources, themes: readDesignThemeCatalog(doc).themes } };
  }
  if (version !== action.expected || Buffer.byteLength(action.css) > DESIGN_LIMITS.source) throw new DesignSourceConflict();
  postcss.parse(action.css);
  if (action.themes) {
    const validated = readDesignThemeCatalog({ themes: action.themes });
    if (validated.errors.length || validated.themes.length !== action.themes.length) throw new DesignSourceConflict();
    if (action.themes.length) doc.themes = validated.themes;
    else delete doc.themes;
  }
  const after = action.themes ? JSON.stringify(doc, null, 2) + "\n" : before;
  if (await host.read(marker) !== registration || await host.read(path) !== before) throw new DesignSourceConflict();
  await publish(host, [
    ...(action.css !== current ? [{ path: tokens, before: current, after: action.css }] : []),
    ...(before !== after ? [{ path, before, after }] : []),
  ], live);
  return { ...result, revision: digest(after) };
}
