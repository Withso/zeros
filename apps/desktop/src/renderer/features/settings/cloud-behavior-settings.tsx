import { useState } from "react";
import { z } from "zod";
import { RepositoryBehaviorSchema } from "@zeros/protocol/cloud-v2-relay";
import { cloudAccountRequest } from "../../platform/cloud-workspaces";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { toast } from "../../shared/ui/primitives/elements";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { modelsForAgent } from "../agent/model-catalog";
import { BehaviorRows } from "../repositories/repository-behavior-settings";
import { usableCloudOrganization } from "../team/personal-cloud";
import { useActiveOrganization, useTeams } from "../team/team-store";
import { cloudOrganizationConnectionsCache, readCloudOrganizationConnections } from "./cloud-provider-connection";
import { settingsOwnerKey } from "./settings-scope";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { SettingsGroup } from "./settings-ui";

const document = z.object({ repositoryId: z.string(), settings: RepositoryBehaviorSchema });
const cache = new KeyedAsyncCache<z.infer<typeof document>>(32);
type Part = { part: "git" | "actions"; active: boolean };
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
  const path = `/v1/cloud-v2/organizations/${organizationId}/repository-behavior?repository=${encodeURIComponent(repository)}`;
  const snapshot = useRecoveringRead(cache, scope, () => cloudAccountRequest(path, document), { enabled: active, maxAgeMs: 30_000 });
  const connections = useRecoveringRead(cloudOrganizationConnectionsCache, owner, () => readCloudOrganizationConnections(organizationId),
    { enabled: active && part === "git", maxAgeMs: 30_000 });
  const models = ["claude", "codex"].flatMap(id => {
    const connection = connections.data?.connections.find(row => row.provider === id && row.connected);
    return modelsForAgent(id, null).map(model =>
      connection && (connection.allModels || connection.models.includes(model.value)) ? model : { ...model, selectable: false });
  });
  const [saving, setSaving] = useState(false);
  const save = async (_table: string, key: string, value: boolean | string | null) => {
    if (!snapshot.data) return;
    setSaving(true);
    try {
      const updated = await cloudAccountRequest(path, document, { method: "PATCH", idempotencyKey: crypto.randomUUID(),
        body: { repositoryId: snapshot.data.repositoryId, changes: { [key]: value } } });
      cache.setData(scope, updated);
    } catch (error) { toast.error(error instanceof Error ? error.message : "Couldn't save cloud repository settings"); }
    finally { setSaving(false); }
  };
  return <SettingsGroup>
    {snapshot.error && <MessageRow tone="error" role="alert" flush>Cloud repository settings could not be refreshed.</MessageRow>}
    <BehaviorRows part={part} cloud models={models} disabled={saving || !snapshot.data || !!snapshot.readError}
      value={(_table, key) => snapshot.data?.settings[key as keyof z.infer<typeof RepositoryBehaviorSchema>]} save={save} />
  </SettingsGroup>;
}
