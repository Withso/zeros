import type pg from "pg";
import { cloudAgentPickerCatalog } from "../agent-credentials/agent-models.js";
import { HttpError } from "../authz.js";
import { withSystemTx } from "../db.js";
import { CLOUD_V2_AGENTS } from "./agent-providers.js";
import { withoutExpired } from "./agent-options.js";
import { authorizeCloudBotOwner, type CloudBotCreate } from "./bots.js";
import { selectedAgentPresentation } from "./execution/logins.js";

type Presentation = Awaited<ReturnType<typeof selectedAgentPresentation>>;
export type BotAgent = ReturnType<typeof botAgentChoices>[number];

export function requireBotModel(agents: readonly BotAgent[], input: Pick<CloudBotCreate, "agent" | "model" | "effort" | "fast">) {
  const model = agents.find(a => a.id === input.agent)?.models.find(m => m.id === input.model);
  if (input.agent === "codex" || !model || (input.effort !== null && !model.effortLevels.includes(input.effort)) ||
      (input.fast && !model.supportsFast))
    throw new HttpError(422, "bot_model_unavailable", "Choose an available agent and model configuration.");
  return input.agent;
}

const claude56 = new Set(["claude-opus-5-6[1m]", "claude-sonnet-5-6[1m]"]);

// A project-bound Bot can still wake on the previous pin. The immutable
// archives, not a particular running worker, must support the saved choice.
export function botClaude56Ready(runtime: { sha256: string; previousSha256?: string },
  features: (pin: string) => Promise<readonly string[] | undefined>) {
  const pins = runtime.previousSha256 ? [runtime.sha256, runtime.previousSha256] : [runtime.sha256];
  let pending: Promise<boolean> | undefined;
  return () => pending ??= Promise.all(pins.map(pin => features(pin))).then(records => {
    if (records.some(record => !record)) pending = undefined;
    return records.every(record => record?.includes("bot-claude-56-v1") === true);
  }).catch(() => {
    pending = undefined;
    return false;
  });
}

export function botAgentChoices({ agentLogins, agentModels }: Presentation, ready = false) {
  return CLOUD_V2_AGENTS.flatMap(id => {
    const family = cloudAgentPickerCatalog().find(f => f.agent === id);
    if (id === "codex" || !family || !agentLogins[id]) return [];
    // The parent has no worker yet. Only offer catalog models authorized by this owner's connection.
    const allowed = new Set(agentModels[id]);
    const models = family.models.filter(m => !m.liveRequired && allowed.has(m.id) &&
      (!m.newRuntime || (ready && id === "claude" && claude56.has(m.id)))).map(m => ({
      id: m.id, label: m.label, effortLevels: m.effortLevels ?? [], defaultEffort: m.defaultEffort ?? null,
      supportsFast: m.supportsFast === true,
    }));
    if (!models.length) return [];
    const defaultModel = models.find(m => m.id === family.defaultModel) ?? models[0]!;
    return [{ id, defaultModel: defaultModel.id, models }];
  });
}

export async function readBotAgents(pool: pg.Pool, org: string, user: string, ready?: () => Promise<boolean>): Promise<BotAgent[]> {
  const presentation = await withSystemTx(pool, async tx => {
    await authorizeCloudBotOwner(tx, org, user, false);
    const selection = await selectedAgentPresentation(tx, org, user);
    const current = await withoutExpired(tx, { mode: "active", ...selection }, org, user);
    return { ...selection, agentLogins: current.agentLogins };
  }, { consistentRead: true });
  const needsCheck = presentation.agentLogins.claude && presentation.agentModels.claude?.some(id => claude56.has(id));
  return botAgentChoices(presentation, needsCheck && await ready?.());
}
