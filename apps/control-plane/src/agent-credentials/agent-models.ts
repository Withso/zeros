// The control plane deploys independently of desktop/protocol packages.
// Mirror the curated provider identities; agent-models.test.ts enforces parity
// with catalogs/models-v1.json. Runtime/credential qualification is still required.
type CloudAgentCatalogModel = { id: string; label: string; supportsFast?: true; effortLevels?: readonly string[]; defaultEffort?: string;
  /** The desktop lists it only once live discovery says the execution can send it (curated `liveRequired`). */
  liveRequired?: true;
  /** Only the current runtime's program knows it. A machine may still wake on the previous runtime, so lists made without asking the worker leave it out. */
  newRuntime?: true };
type CloudAgentCatalogFamily = { agent: string; defaultModel: string; aliases: Readonly<Record<string, string>>; models: readonly CloudAgentCatalogModel[] };
const catalog: readonly CloudAgentCatalogFamily[] = [
  { agent: "claude", defaultModel: "claude-opus-5-5[1m]",
    aliases: { "opus": "claude-opus-4-8", "sonnet": "claude-sonnet-5", "haiku": "claude-haiku-4-5", "haiku-5.5": "claude-haiku-5-5", "fable": "claude-fable-5-2", "best": "claude-opus-5-6", "default": "claude-opus-4-8", "opus-4.8": "claude-opus-4-8", "opus-5": "claude-opus-5", "opus-5.5": "claude-opus-5-5", "opus-5.6": "claude-opus-5-6", "sonnet-5": "claude-sonnet-5", "sonnet-5.5": "claude-sonnet-5-5", "sonnet-5.6": "claude-sonnet-5-6", "fable-5": "claude-fable-5", "fable-5.1": "claude-fable-5-1", "fable-5.2": "claude-fable-5-2" },
    models: [
    { id: "claude-fable-5-2[1m]", label: "Claude Fable 5.2", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], defaultEffort: "medium" },
    { id: "claude-fable-5-1[1m]", label: "Claude Fable 5.1", effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "claude-fable-5[1m]", label: "Claude Fable 5", effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "claude-opus-5-6[1m]", label: "Claude Opus 5.6", effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], defaultEffort: "medium", newRuntime: true },
    { id: "claude-opus-5-5[1m]", label: "Claude Opus 5.5", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], defaultEffort: "medium" },
    { id: "claude-opus-5[1m]", label: "Claude Opus 5", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "claude-opus-4-8[1m]", label: "Claude Opus 4.8", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "claude-sonnet-5-6[1m]", label: "Claude Sonnet 5.6", effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", newRuntime: true },
    { id: "claude-sonnet-5-5[1m]", label: "Claude Sonnet 5.5", effortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "claude-sonnet-5[1m]", label: "Claude Sonnet 5", effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }
  ] },
  { agent: "codex", defaultModel: "gpt-6.1-sol",
    aliases: {},
    models: [
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode", "persistent"] },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "gpt-6-astra", label: "GPT-6 Astra", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], defaultEffort: "max" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], defaultEffort: "max" },
    { id: "gpt-6-sol", label: "GPT-6 Sol", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"] },
    { id: "gpt-6-luna", label: "GPT-6 Luna", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "gpt-daybreak-blue-latest", label: "Daybreak Blue", effortLevels: ["low", "medium", "high", "xhigh"], liveRequired: true },
    { id: "gpt-daybreak-red-latest", label: "Daybreak Red", effortLevels: ["low", "medium", "high", "xhigh"], liveRequired: true }
  ] },
  { agent: "cursor", defaultModel: "grok-4.7",
    aliases: { "auto": "default", "grok-4.5-xhigh": "grok-4.5" },
    models: [
    { id: "default", label: "Auto", supportsFast: true },
    { id: "grok-4.7", label: "Grok 4.7", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "xhigh" },
    { id: "grok-4.6", label: "Grok 4.6", supportsFast: true, effortLevels: ["low", "medium", "high", "xhigh"] },
    { id: "composer-2.5", label: "Composer 2.5", supportsFast: true },
    { id: "grok-4.5", label: "Cursor Grok 4.5", supportsFast: true, effortLevels: ["low", "medium", "high"], liveRequired: true },
    { id: "claude-fable-5-2", label: "Claude Fable 5.2", liveRequired: true },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", liveRequired: true },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", liveRequired: true },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", liveRequired: true },
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", liveRequired: true },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", liveRequired: true },
    { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", liveRequired: true },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", liveRequired: true },
    { id: "gpt-6-astra", label: "GPT-6 Astra", liveRequired: true },
    { id: "gpt-6-sol", label: "GPT-6 Sol", liveRequired: true },
    { id: "gpt-6-luna", label: "GPT-6 Luna", liveRequired: true },
    { id: "gemini-4-argon", label: "Gemini 4 Argon", liveRequired: true },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon", liveRequired: true },
    { id: "gemini-4-neon", label: "Gemini 4 Neon", liveRequired: true },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", liveRequired: true },
    { id: "muse-wonder", label: "Muse Wonder", liveRequired: true }
  ] }
];
const models: Readonly<Record<string, readonly string[]>> = Object.fromEntries(catalog.map(entry => [entry.agent, entry.models.map(model => model.id)]));
type CloudAgentCatalogEntry = { agent: string; models: readonly { id: string; effortLevels?: readonly string[] }[] };
const publicCatalog: readonly CloudAgentCatalogEntry[] = catalog.map(family => ({ agent: family.agent,
  models: family.models.map(({ id, effortLevels }) => ({ id, ...(effortLevels ? { effortLevels } : {}) })) }));
/** The public API's list (GET /models, list_models): identities and effort levels only. */
export function cloudAgentCatalog(): readonly CloudAgentCatalogEntry[] { return publicCatalog; }
/** The curated rows the desktop's cloud picker starts from, with labels and its default model (`defaultFavorites`). */
export function cloudAgentPickerCatalog(): readonly CloudAgentCatalogFamily[] { return catalog; }
export function cloudAgentModels(providerOrKind: string): readonly string[] {
  return models[providerOrKind.split("-")[0]!] ?? [];
}
export function cloudAgentEfforts(provider: string, model: string): readonly string[] {
  return publicCatalog.find(({ agent }) => agent === provider)?.models.find(({ id }) => id === model)?.effortLevels ?? [];
}
export function cloudAgentModelAllowed(kind: string, model: string, explicit: readonly string[], allModels: boolean): boolean {
  return (allModels ? cloudAgentModels(kind) : explicit).includes(model);
}
