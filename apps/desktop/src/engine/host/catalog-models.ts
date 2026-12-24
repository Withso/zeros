import modelCatalogJson from "../../../../../catalogs/models-v1.json";
import { modelNeedsNewerProgram } from "@zeros/protocol/model-version";

type CatalogModel = { value: string; label: string; minCliVersion?: string; liveRequired?: boolean };

const FAMILIES = (modelCatalogJson as unknown as { families: Partial<Record<string, CatalogModel[]>> }).families;

/** Catalog ids keep `[1m]` for chats Local saved with it; providers list, and host sessions are given, the id without it. */
const withoutContext = (id: string) => id.replace(/\[1m\]$/i, "");

/** The catalog's name for a model a provider lists, when the catalog knows that model. */
export function catalogModelName(provider: string, id: string): string | undefined {
  const base = withoutContext(id);
  return FAMILIES[provider]?.find(model => withoutContext(model.value) === base)?.label;
}

/**
 * The catalog's models for a provider that `version` of its program knows,
 * under the ids a host session is given. A model the catalog offers only once
 * the provider's own list has it is left out. An unknown version leaves
 * nothing out.
 */
export function catalogModels(provider: string, version: string | null): Array<{ id: string; name: string }> {
  const models: Array<{ id: string; name: string }> = [];
  for (const model of FAMILIES[provider] ?? []) {
    const id = withoutContext(model.value);
    if (model.liveRequired || modelNeedsNewerProgram(model, version) || models.some(listed => listed.id === id)) continue;
    models.push({ id, name: model.label });
  }
  return models;
}
