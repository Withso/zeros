import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { parseRunActions } from "@zeros/protocol/run-actions";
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
import { useResolvedSettings, useSyncedDraft } from "./use-settings";
import { RunActionsEditor, toDraft, toTomlTable, withSingleDefault } from "../repositories/run-actions-section";
import { useLocalCopyRoot } from "../repositories/run-action-dialog";
import { ACTION_PROMPTS } from "../repositories/action-prompt-fields";
import { Button, Textarea } from "../../shared/ui";

const prompt = z.string().optional();
// Absent from servers that predate cloud prompts, and whenever none is saved.
const promptsSchema = z.object({ create_pr: prompt, code_review: prompt, fix_errors: prompt, resolve_merge_conflicts: prompt });
const document = z.object({ repositoryId: z.string(), settings: RepositoryBehaviorSchema, prompts: promptsSchema.optional() });
const cache = new KeyedAsyncCache<z.infer<typeof document>>(32);
/** The person's settings document for one cloud repository, keyed by owner and repository. */
export const cloudRepositoryBehaviorCache = cache;
export const cloudRepositoryBehaviorKey = (userId: string, organizationId: string, repository: string) =>
  JSON.stringify([settingsOwnerKey(userId, organizationId), repository]);
type CloudPrompts = z.infer<typeof promptsSchema>;
type CloudPromptKey = keyof CloudPrompts;
const CLOUD_PROMPTS = ACTION_PROMPTS.filter((field): field is typeof field & { key: CloudPromptKey } => field.key !== "general");
const NO_PROMPTS: CloudPrompts = Object.freeze({});
// fields: servers hide newer behavior fields (review effort, run actions) from desktops that would reject them.
const documentPath = (organizationId: string, repository: string) =>
  `/v1/cloud-v2/organizations/${organizationId}/repository-behavior?repository=${encodeURIComponent(repository)}&fields=review-effort,run-actions`;

const signedInUserId = () => getTeamStoreState().me?.user.id ?? null;

/** The person's saved cloud prompts for one repository, from the same keyed
 *  document cloud repository settings show. */
export function useCloudRepositoryPrompts(organizationId: string | null, repository: string | null, enabled: boolean): CloudPrompts {
  const userId = useSyncExternalStore(subscribeOrganizationSnapshots, signedInUserId, signedInUserId);
  const scope = userId && organizationId && repository ? cloudRepositoryBehaviorKey(userId, organizationId, repository) : null;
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
  const scope = cloudRepositoryBehaviorKey(me.user.id, organization.id, repository);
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
  const rows = <SettingsGroup>
    {snapshot.error && <MessageRow tone="error" role="alert" flush>Cloud repository settings could not be refreshed.</MessageRow>}
    <BehaviorRows part={part} cloud providers={providers} disabled={disabled}
      value={(_table, key) => snapshot.data?.settings[key as keyof z.infer<typeof RepositoryBehaviorSchema>]}
      save={async (_table, changes) => { await patch({ changes }); }} />
  </SettingsGroup>;
  if (part !== "actions") return rows;
  // The editor reports its own success and failure, so this write only throws.
  const writeRunActions = async (runActions: Record<string, unknown>[]) => {
    if (!snapshot.data) throw new Error("Cloud repository settings are not loaded");
    const updated = await cloudAccountRequest(path, document, { method: "PATCH", idempotencyKey: crypto.randomUUID(),
      body: { repositoryId: snapshot.data.repositoryId, changes: { run_actions: runActions.length ? runActions : null } } });
    cache.setData(scope, updated);
  };
  return <CloudRunActions repository={repository} saved={snapshot.data?.settings.run_actions}
    loading={!snapshot.data} active={active} write={writeRunActions}>{rows}</CloudRunActions>;
}

/** The person's run actions for every cloud workspace of this repository, with a copy of this Mac's folder's. */
function CloudRunActions({ repository, saved, loading, active, write, children }: {
  repository: string; saved: readonly unknown[] | undefined; loading: boolean; active: boolean;
  write(runActions: Record<string, unknown>[]): Promise<void>; children: ReactNode;
}) {
  const seed = useMemo(() => parseRunActions({ run_actions: saved ?? [] }).map(toDraft), [saved]);
  const localRoot = useLocalCopyRoot(repository);
  const local = useResolvedSettings(localRoot, undefined, active && !!localRoot);
  const localActions = useMemo(() => (localRoot ? parseRunActions(local.resolved?.effective.scripts).map(toDraft) : []),
    [localRoot, local.resolved]);
  const [copying, setCopying] = useState(false);
  const copy = async () => {
    const names = new Set(seed.map(action => action.name.trim().toLowerCase()));
    const ids = new Set(seed.map(action => action.id));
    const copied = localActions.filter(action => !ids.has(action.id) && !names.has(action.name.trim().toLowerCase()));
    if (copied.length === 0) { toast.success("Run actions already copied"); return; }
    setCopying(true);
    try {
      const savedDefault = seed.find(action => action.isDefault)?.id;
      await write(withSingleDefault([...seed, ...copied], savedDefault ?? copied.find(action => action.isDefault)?.id).map(toTomlTable));
      toast.success(copied.length === 1 ? "Copied 1 run action" : `Copied ${copied.length} run actions`);
    } catch { toast.error("Couldn't copy run actions"); }
    finally { setCopying(false); }
  };
  return <RunActionsEditor projectId={`cloud-${repository}`} seed={seed} loading={loading} write={write}
    description="Private to you, in every cloud workspace you create or open."
    extraAction={localActions.length > 0
      ? <Button variant="ghost" onClick={() => void copy()} disabled={loading || copying}>Copy from this Mac</Button>
      : undefined}>
    {children}
  </RunActionsEditor>;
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
