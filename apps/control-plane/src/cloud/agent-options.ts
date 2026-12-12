import { z } from "zod";
import type pg from "pg";
import { withSystemTx } from "../db.js";
import { cloudAgentPickerCatalog } from "../agent-credentials/agent-models.js";
import { CLOUD_V2_AGENTS, CloudV2AgentSchema, type CloudV2Agent } from "./agent-providers.js";
import { selectedAgentLoginAvailability, type CloudExecutionLogins } from "./execution/logins.js";
import type { CloudV2Workspace } from "./store.js";

/** The values CloudV2PromptSchema.permissionMode accepts, labelled as the desktop's cloud mode menu
 * (protocol agent-modes.ts cloudSessionModes). An omitted permissionMode runs as bypass. */
const PERMISSION_MODES = [{ id: "bypass", label: "Full access" }, { id: "plan", label: "Plan" }] as const;
const NAMES: Record<CloudV2Agent, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor" };

export const CloudAgentOptionsSchema = z.object({
  workspaceId: z.string().uuid(),
  agents: z.array(z.object({
    id: CloudV2AgentSchema, name: z.string(), available: z.boolean(), defaultModel: z.string().nullable(),
    models: z.array(z.object({ id: z.string().max(256), label: z.string(), effortLevels: z.array(z.string().max(64)),
      defaultEffort: z.string().max(64).optional() }).strict()),
  }).strict()),
  permissionModes: z.array(z.object({ id: z.enum(["bypass", "plan"]), label: z.string() }).strict()),
  defaultPermissionMode: z.literal("bypass"),
}).strict();
export type CloudAgentOptions = z.infer<typeof CloudAgentOptionsSchema>;

/** What the worker tells the desktop's picker. Activated: the Creator's logins with a complete account-scoped model list
 * (cloud-worker creatorModelMetadata). Otherwise: the Creator's own logins and no model list, so the curated rows stand. */
export type CloudAgentPresentation =
  | { mode: "active"; agentLogins: Partial<Record<CloudV2Agent, true>>; agentModels: Partial<Record<CloudV2Agent, readonly string[]>> }
  | { mode: "creator"; agentLogins: Partial<Record<CloudV2Agent, true>> };

// The desktop's normalizeModelSlug without its alias table: account lists hold catalog ids.
const slug = (id: string) => id.trim().toLowerCase().replace(/\[[^\]]*\]\s*$/, "").replace(/-\d{8}$/, "");

/** The desktop cloud picker's rows (model-catalog.ts catalogModels) for what the server knows without the worker.
 * liveRequired rows need the worker's live discovery, which a sleeping workspace cannot give, so they are left out;
 * an activated workspace's picker also leaves them out. Only selectable rows are listed. */
export function cloudAgentOptions(workspaceId: string, presentation: CloudAgentPresentation): CloudAgentOptions {
  const families = new Map(cloudAgentPickerCatalog().map(family => [family.agent, family]));
  return {
    workspaceId,
    agents: CLOUD_V2_AGENTS.map(agent => {
      const family = families.get(agent);
      const available = presentation.agentLogins[agent] === true;
      const allowed = presentation.mode === "active" ? new Set((presentation.agentModels[agent] ?? []).map(slug)) : null;
      const models = !available || !family ? [] : family.models
        .filter(model => !model.liveRequired && (!allowed || allowed.has(slug(model.id))))
        .map(model => ({ id: model.id, label: model.label, effortLevels: [...(model.effortLevels ?? [])],
          ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}) }));
      const defaultModel = models.find(model => model.id === family?.defaultModel)?.id ?? models[0]?.id ?? null;
      return { id: agent, name: NAMES[agent], available: available && models.length > 0, defaultModel, models };
    }),
    permissionModes: PERMISSION_MODES.map(mode => ({ ...mode })),
    defaultPermissionMode: "bypass",
  };
}

/** Reads the database only: never the worker, so a sleeping workspace stays asleep. The caller has already
 * authorized the person for this workspace. */
export async function readCloudAgentOptions(pool: pg.Pool, logins: Pick<CloudExecutionLogins, "presentation">,
  workspace: Pick<CloudV2Workspace, "id" | "organizationId" | "creatorUserId">): Promise<CloudAgentOptions> {
  const presentation = await withSystemTx(pool, async (tx): Promise<CloudAgentPresentation> => {
    const mode = (await tx.query<{ execution_mode: string }>("SELECT execution_mode FROM cloud_v2_workspaces WHERE id=$1",
      [workspace.id])).rows[0]?.execution_mode;
    if (mode === "active") return { mode: "active", ...await logins.presentation(workspace.id, tx) };
    return { mode: "creator", agentLogins: workspace.creatorUserId
      ? await selectedAgentLoginAvailability(tx, workspace.organizationId, workspace.creatorUserId) : {} };
  }, { consistentRead: true });
  return CloudAgentOptionsSchema.parse(cloudAgentOptions(workspace.id, presentation));
}
