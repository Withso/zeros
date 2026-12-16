import { useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { RepositoryBehaviorSchema } from "@zeros/protocol/cloud-v2-relay";
import { cloudAccountRequest } from "../../platform/cloud-workspaces";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { toast } from "../../shared/ui/primitives/elements";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { modelsForAgent } from "../agent/model-catalog";
import { BehaviorRows } from "../repositories/repository-behavior-settings";
import { reviewProviders } from "../repositories/review-model-menu";
import { usableCloudOrganization } from "../team/cloud-owner";
import { getTeamStoreState, subscribeOrganizationSnapshots, useActiveOrganization, useTeams } from "../team/team-store";
import { cloudOrganizationConnectionsCache, readCloudOrganizationConnections } from "./cloud-provider-connection";
import { settingsOwnerKey } from "./settings-scope";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { SettingsActions, SettingsField, SettingsGroup } from "./settings-ui";
import { useSyncedDraft } from "./use-settings";
import { ACTION_PROMPTS } from "../repositories/action-prompt-fields";
import { Button, Textarea } from "../../shared/ui";

const prompt = z.string().optional();
// Absent from servers that predate cloud prompts, and whenever none is saved.
const promptsSchema = z.object({ create_pr: prompt, code_review: prompt, fix_errors: prompt, resolve_merge_conflicts: prompt });
const document = z.object({ repositoryId: z.string(), settings: RepositoryBehaviorSchema, prompts: promptsSchema.optional() });
const cache = new KeyedAsyncCache<z.infer<typeof document>>(32);
type CloudPrompts = z.infer<typeof promptsSchema>;
type CloudPromptKey = keyof CloudPrompts;
const CLOUD_PROMPTS = ACTION_PROMPTS.filter((field): field is typeof field & { key: CloudPromptKey } => field.key !== "general");
const NO_PROMPTS: CloudPrompts = Object.freeze({});
// fields=review-effort: servers hide review_effort and review_fast from desktops that would reject them.
const documentPath = (organizationId: string, repository: string) =>
  `/v1/cloud-v2/organizations/${organizationId}/repository-behavior?repository=${encodeURIComponent(repository)}&fields=review-effort`;

const signedInUserId = () => getTeamStoreState().me?.user.id ?? null;

/** The person's saved cloud prompts for one repository, from the same keyed
 *  document cloud repository settings show. */
export function useCloudRepositoryPrompts(organizationId: string | null, repository: string | null, enabled: boolean): CloudPrompts {
  const userId = useSyncExternalStore(subscribeOrganizationSnapshots, signedInUserId, signedInUserId);
  const scope = userId && organizationId && repository ? JSON.stringify([settingsOwnerKey(userId, organizationId), repository]) : null;
  const snapshot = useRecoveringRead(cache, scope, () => cloudAccountRequest(documentPath(organizationId!, repository!), document),
    { enabled: enabled && !!scope, maxAgeMs: 30_000 });
  return scope && snapshot.data?.prompts ? snapshot.data.prompts : NO_PROMPTS;
}
type Connection = { provider: string; connected: boolean; allModels?: boolean; models: readonly string[] };
/** The common catalog, with only models the owner's connections allow selectable. */
export function cloudReviewProviders(connections: readonly Connection[] | undefined) {
  return reviewProviders(Object.fromEntries(["claude", "codex"].map(id => {
    const connection = connections?.find(row => row.provider === id && row.connected);
    return [id, modelsForAgent(id, null).map(model =>
      connection && (connection.allModels || connection.models.includes(model.value)) ? model : { ...model, selectable: false })];
  })));
}

/** `prompts`: the person's action prompts, which go with Actions rather than Run actions. */
type Part = { part: "git" | "actions" | "prompts"; active: boolean };
export function CloudBehaviorSettings({ repository, expectedOrganization, ...props }: Part & { repository: string; expectedOrganization?: string }) {
  const organization = usableCloudOrganization(useActiveOrganization());
  const { me } = useTeams();
  if (!me || !organization || expectedOrganization && expectedOrganization !== organization.id) return null;
  const owner = settingsOwnerKey(me.user.id, organization.id);
  const scope = JSON.stringify([owner, repository]);
  return <ScopedSettings key={scope} scope={scope} owner={owner} organizationId={organization.id} repository={repository} {...props} />;
}

function ScopedSettings({ scope, owner, organizationId, repository, part, active }: Part & {
  scope: string; owner: string; organizationId: string; repository: string;
}) {
  const path = documentPath(organizationId, repository);
  const snapshot = useRecoveringRead(cache, scope, () => cloudAccountRequest(path, document), { enabled: active, maxAgeMs: 30_000 });
  const connections = useRecoveringRead(cloudOrganizationConnectionsCache, owner, () => readCloudOrganizationConnections(organizationId),
    { enabled: active && part === "git", maxAgeMs: 30_000 });
  const providers = cloudReviewProviders(connections.data?.connections);
  const [saving, setSaving] = useState(false);
  const patch = async (body: { changes: Record<string, boolean | string | null> } | { prompts: Partial<Record<CloudPromptKey, string | null>> }) => {
    if (!snapshot.data) return false;
    setSaving(true);
    try {
      const updated = await cloudAccountRequest(path, document, { method: "PATCH", idempotencyKey: crypto.randomUUID(),
        body: { repositoryId: snapshot.data.repositoryId, ...body } });
      cache.setData(scope, updated);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn't save cloud repository settings");
      return false;
    } finally { setSaving(false); }
  };
  const disabled = saving || !snapshot.data || !!snapshot.readError;
  if (part === "prompts") return <CloudPromptFields saved={snapshot.data?.prompts ?? NO_PROMPTS} disabled={disabled}
    save={async (prompts) => { if (await patch({ prompts })) toast.success("Preferences saved"); }} />;
  return <SettingsGroup>
    {snapshot.error && <MessageRow tone="error" role="alert" flush>Cloud repository settings could not be refreshed.</MessageRow>}
    <BehaviorRows part={part} cloud providers={providers} disabled={disabled}
      value={(_table, key) => snapshot.data?.settings[key as keyof z.infer<typeof RepositoryBehaviorSchema>]}
      save={async (_table, changes) => { await patch({ changes }); }} />
  </SettingsGroup>;
}

function CloudPromptFields({ saved, disabled, save }: {
  saved: CloudPrompts; disabled: boolean;
  save(prompts: Partial<Record<CloudPromptKey, string | null>>): Promise<void>;
}) {
  const drafts: Record<CloudPromptKey, [string, (value: string) => void]> = {
    create_pr: useSyncedDraft(saved.create_pr ?? ""),
    code_review: useSyncedDraft(saved.code_review ?? ""),
    fix_errors: useSyncedDraft(saved.fix_errors ?? ""),
    resolve_merge_conflicts: useSyncedDraft(saved.resolve_merge_conflicts ?? ""),
  };
  const changed = CLOUD_PROMPTS.filter(({ key }) => drafts[key][0].trim() !== (saved[key] ?? ""));
  return <div className="flex flex-col gap-2"><SettingsGroup aria-label="Action prompts">
    {CLOUD_PROMPTS.map(({ key, label, hint, placeholder, rows }) => {
      const [draft, setDraft] = drafts[key];
      const id = `cloud-prompts-${key}`;
      return <SettingsField key={key} htmlFor={id} label={<span className="flex flex-col gap-0.5">
        {label}<span className="text-fg2 text-xs font-normal">{hint}</span></span>}>
        <Textarea id={id} value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={placeholder}
          rows={rows} maxLength={2000} spellCheck={false} className="font-mono" disabled={disabled} />
      </SettingsField>;
    })}
  </SettingsGroup>
    <SettingsActions>
      <Button variant="secondary" disabled={disabled || changed.length === 0}
        onClick={() => void save(Object.fromEntries(changed.map(({ key }) => [key, drafts[key][0].trim() || null])))}>
        Save
      </Button>
    </SettingsActions>
  </div>;
}
