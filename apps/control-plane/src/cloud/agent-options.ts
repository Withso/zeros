import { z } from "zod";
import type pg from "pg";
import type { AuthedUser } from "../auth.js";
import { withSystemTx, type Tx } from "../db.js";
import { cloudAgentPickerCatalog } from "../agent-credentials/agent-models.js";
import { CLOUD_V2_AGENTS, CloudV2AgentSchema, type CloudV2Agent } from "./agent-providers.js";
import { selectedAgentLoginAvailability, type CloudExecutionLogins } from "./execution/logins.js";
import { cloudV2OwnedWorkspace } from "./store.js";
import { PLAN_USAGE_FEATURE } from "./contract.js";
import { type CloudPlanUsage, PlanUsageSchema } from "./plan-usage.js";
import type { CloudExecutionContexts } from "./execution/store.js";

/** The values CloudV2PromptSchema.permissionMode accepts, labelled as the desktop's cloud mode menu
 * (protocol agent-modes.ts cloudSessionModes). An omitted permissionMode runs as bypass. */
const PERMISSION_MODES = [{ id: "bypass", label: "Full access" }, { id: "plan", label: "Plan" }] as const;
export const CLOUD_AGENT_NAMES: Record<CloudV2Agent, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor" };

export const CloudAgentOptionsSchema = z.object({
  workspaceId: z.string().uuid(),
  agents: z.array(z.object({
    id: CloudV2AgentSchema, name: z.string(), available: z.boolean(), defaultModel: z.string().nullable(),
    usage: PlanUsageSchema.nullable().optional(),
    models: z.array(z.object({ id: z.string().max(256), label: z.string(), effortLevels: z.array(z.string().max(64)),
      defaultEffort: z.string().max(64).optional(), supportsFast: z.boolean().optional() }).strict()),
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

// The desktop's normalizeModelSlug (model-catalog.ts).
const slug = (aliases: Readonly<Record<string, string>>, id: string) => {
  const value = id.trim().toLowerCase().replace(/\[[^\]]*\]\s*$/, "").replace(/-\d{8}$/, "");
  return Object.hasOwn(aliases, value) ? aliases[value]! : value;
};

/** The desktop cloud picker's rows (model-catalog.ts catalogModels) for what the server knows without the worker.
 * liveRequired rows need the worker's live discovery, which a sleeping workspace cannot give, so they are left out;
 * an activated workspace's picker also leaves them out. Only selectable rows are listed. */
export function cloudAgentOptions(workspaceId: string, presentation: CloudAgentPresentation, features: readonly string[] = []): CloudAgentOptions {
  const speed = features.includes("prompt-speed-v1");
  const families = new Map(cloudAgentPickerCatalog().map(family => [family.agent, family]));
  return {
    workspaceId,
    agents: CLOUD_V2_AGENTS.map(agent => {
      const family = families.get(agent);
      const available = presentation.agentLogins[agent] === true;
      const aliases = family?.aliases ?? {};
      const allowed = presentation.mode === "active" ? new Set((presentation.agentModels[agent] ?? []).map(id => slug(aliases, id))) : null;
      const models = !available || !family ? [] : family.models
        .filter(model => !model.liveRequired && !model.newRuntime && (!allowed || allowed.has(slug(aliases, model.id))))
        .map(model => ({ id: model.id, label: model.label, effortLevels: [...(model.effortLevels ?? [])],
          ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
          ...(speed ? { supportsFast: model.supportsFast === true } : {}) }));
      const defaultModel = models.find(model => model.id === family?.defaultModel)?.id ?? models[0]?.id ?? null;
      return { id: agent, name: CLOUD_AGENT_NAMES[agent], available: available && models.length > 0, defaultModel, models };
    }),
    permissionModes: PERMISSION_MODES.map(mode => ({ ...mode })),
    defaultPermissionMode: "bypass",
  };
}

type ReadDeps = { pool: pg.Pool; planUsage: CloudPlanUsage; logins: Pick<CloudExecutionLogins, "presentation">;
  execution?: Pick<CloudExecutionContexts, "active" | "workspace"> & { deps: Pick<CloudExecutionContexts["deps"], "authority"> } };

/** Database only: the worker is never asked, so a sleeping workspace stays asleep. Access is a send's: an activated
 * workspace admits its members, any other only its creator (the API's owned()). The access check and the read share
 * one snapshot, and access is checked again after it, outside that snapshot, so a removal during the read is refused. */
export async function readCloudAgentOptions(deps: ReadDeps, workspaceId: string, user: AuthedUser, features?: readonly string[]): Promise<CloudAgentOptions> {
  const { presentation, proof } = await withSystemTx(deps.pool, async tx => {
    if (deps.execution && await deps.execution.active(workspaceId, tx, user.id)) {
      const { workspace, proof } = await deps.execution.workspace(workspaceId, user.id, user, tx);
      return { proof, presentation: await withoutExpired(tx, { mode: "active", ...await deps.logins.presentation(workspaceId, tx) },
        workspace.organizationId, workspace.creatorUserId) };
    }
    const workspace = await cloudV2OwnedWorkspace(tx, workspaceId, user.id);
    return { proof: null, presentation: await withoutExpired(tx, { mode: "creator", agentLogins: workspace.creatorUserId
      ? await selectedAgentLoginAvailability(tx, workspace.organizationId, workspace.creatorUserId) : {} },
    workspace.organizationId, workspace.creatorUserId) };
  }, { consistentRead: true });
  const usage = await withSystemTx(deps.pool, async tx => {
    if (proof) await deps.execution!.deps.authority.assert(proof, tx);
    else await cloudV2OwnedWorkspace(tx, workspaceId, user.id);
    return features?.includes(PLAN_USAGE_FEATURE) ? deps.planUsage.read(tx, workspaceId, user.id) : undefined;
  });
  const options = cloudAgentOptions(workspaceId, presentation, features);
  if (usage) for (const agent of options.agents) agent.usage = agent.id === "cursor" ? null : usage[agent.id] ?? null;
  return CloudAgentOptionsSchema.parse(options);
}

/** An expired Cursor key refuses every new turn (worker providerAvailability, execution login selection); Codex
 * account logins renew, so only Cursor's stored expiry counts. */
export async function withoutExpired(tx: Tx, presentation: CloudAgentPresentation, organizationId: string, creatorUserId: string | null) {
  if (!presentation.agentLogins.cursor || !creatorUserId) return presentation;
  const expired = (await tx.query(`SELECT 1 FROM cloud_agent_organization_connections c
    JOIN cloud_agent_credentials k ON k.id=c.credential_id AND k.owner_user_id=c.owner_user_id
    JOIN cloud_agent_credential_versions v ON v.credential_id=k.id AND v.version=k.current_version
    WHERE c.org_id=$1 AND c.owner_user_id=$2 AND c.provider='cursor' AND v.material_expires_at<=statement_timestamp()`,
  [organizationId, creatorUserId])).rowCount;
  if (!expired) return presentation;
  const { cursor: _expired, ...agentLogins } = presentation.agentLogins;
  return { ...presentation, agentLogins };
}
