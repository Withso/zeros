import modelCatalogJson from "../../../../../catalogs/models-v1.json";
import { modelNeedsNewerProgram } from "@zeros/protocol/model-version";
import { RemoteAgentEffortSchema, type RemoteAgentModel } from "@zeros/protocol/remote-agents";

type CatalogModel = { value: string; label: string; minCliVersion?: string; liveRequired?: boolean; effortLevels?: string[]; supportsFast?: boolean };

const FAMILIES = (modelCatalogJson as unknown as { families: Partial<Record<string, CatalogModel[]>> }).families;

/** Catalog ids keep `[1m]` for chats Local saved with it; providers list, and host sessions are given, the id without it. */
const withoutContext = (id: string) => id.replace(/\[1m\]$/i, "");

/** What the catalog says of a model a provider lists, when it knows that model. */
const inCatalog = (provider: string, id: string) => FAMILIES[provider]?.find(model => withoutContext(model.value) === withoutContext(id));

/** The catalog's name for a model a provider lists, when the catalog knows that model. */
export function catalogModelName(provider: string, id: string): string | undefined {
  return inCatalog(provider, id)?.label;
}

/** Whether the catalog has this model only for a newer program than `version`. */
export function needsNewerProgram(provider: string, id: string, version: string | null): boolean {
  const known = inCatalog(provider, id);
  return !!known && modelNeedsNewerProgram(known, version);
}

/** Starts many agents by itself, whose work a chat on a host can't show yet. */
const NOT_ON_A_HOST = "ultracode";

type Said = { effortLevels?: unknown; supportsFast?: unknown; supportsUltrafast?: unknown };
/** What a chat on a host may choose for a model, from what its provider or the catalog says of it. */
function settings({ effortLevels, supportsFast, supportsUltrafast }: Said) {
  const efforts = (Array.isArray(effortLevels) ? effortLevels : [])
    .filter((effort): effort is string => RemoteAgentEffortSchema.safeParse(effort).success && effort !== NOT_ON_A_HOST).slice(0, 16);
  const speeds = [...(supportsFast === true ? ["fast" as const] : []), ...(supportsUltrafast === true ? ["ultrafast" as const] : [])];
  return { ...(efforts.length ? { efforts } : {}), ...(speeds.length ? { speeds } : {}) };
}

/** A model as a provider lists it, under the catalog's name where that knows it. What the provider doesn't say about it, the catalog does. */
export function listedModel(provider: string, entry: Said & { value: string; label?: unknown }): RemoteAgentModel {
  const known = inCatalog(provider, entry.value);
  return {
    id: entry.value, name: known?.label ?? (typeof entry.label === "string" && entry.label.trim() ? entry.label.trim().slice(0, 256) : entry.value),
    ...settings({ effortLevels: entry.effortLevels ?? known?.effortLevels, supportsFast: entry.supportsFast ?? known?.supportsFast, supportsUltrafast: entry.supportsUltrafast }),
  };
}

/**
 * The catalog's models for a provider that `version` of its program knows,
 * under the ids a host session is given. A model the catalog offers only once
 * the provider's own list has it is left out. An unknown version leaves
 * nothing out.
 */
export function catalogModels(provider: string, version: string | null): RemoteAgentModel[] {
  const models: RemoteAgentModel[] = [];
  for (const model of FAMILIES[provider] ?? []) {
    const id = withoutContext(model.value);
    if (model.liveRequired || modelNeedsNewerProgram(model, version) || models.some(listed => listed.id === id)) continue;
    models.push({ id, name: model.label, ...settings(model) });
  }
  return models;
}
