import { useEffect, useState } from "react";
import { toast } from "../../shared/ui/primitives/elements";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { Switch } from "../../shared/ui/primitives/switch";
import { useBridge } from "../../platform/bridge/use-bridge";
import type { AgentAgentsListMessage } from "../../platform/bridge/messages";
import { loadAgents, useAgentsSnapshot } from "../agent/agents-cache";
import { isSelectableAgent } from "../agent/agent-runnable";
import { modelsForAgent, type ModelOption } from "../agent/model-catalog";
import { SettingsRow } from "../settings/settings-ui";
import { useResolvedSettings, useSettingsLayer } from "../settings/use-settings";

export function localReviewModels(registry: ReturnType<typeof useAgentsSnapshot>) {
  // The optional registry entry lets Bedrock restrict the Local catalog when available.
  const catalog: (id: string, initialize: null, agent?: NonNullable<typeof registry>[number]) => ModelOption[] = modelsForAgent;
  return ["claude", "codex"].flatMap(id => {
    const agent = registry?.find(row => row.id === id);
    return catalog(id, null, agent).map(model =>
      agent && isSelectableAgent(agent) ? model : { ...model, selectable: false });
  });
}

export function RepositoryBehaviorSettings({ root, part, active = true }: {
  root: string; part: "git" | "actions"; active?: boolean;
}) {
  const resolved = useResolvedSettings(root, undefined, active);
  const layer = useSettingsLayer("repo-local", root, active);
  const [saving, setSaving] = useState(false);
  const registry = useAgentsSnapshot();
  const bridge = useBridge();
  useEffect(() => {
    if (active && part === "git" && bridge) void loadAgents(async force => {
      const reply = await bridge.request<AgentAgentsListMessage>({ type: "AGENT_LIST_AGENTS", force: force ?? false }, 30_000);
      return reply.agents;
    }).catch(() => {});
  }, [active, part, bridge]);
  const models = localReviewModels(registry);
  const effective = resolved.resolved?.effective;
  const disabled = saving || !layer.layer || !effective || !!layer.readError || !!resolved.readError;
  const save = async (table: string, key: string, value: boolean | string | null) => {
    setSaving(true);
    try { await layer.write({ [table]: { [key]: value } }); resolved.refresh(); }
    catch (error) { toast.error(error instanceof Error ? error.message : "Couldn't save repository settings"); }
    finally { setSaving(false); }
  };
  const value = (table: string, key: string) =>
    (effective?.[table] as Record<string, unknown> | undefined)?.[key];
  return <BehaviorRows part={part} cloud={false} models={models} disabled={disabled} value={value} save={save} />;
}

export function BehaviorRows({ part, cloud, models, disabled, value, save }: {
  part: "git" | "actions"; cloud: boolean; models: readonly ModelOption[]; disabled: boolean;
  value(table: string, key: string): unknown;
  save(table: string, key: string, value: boolean | string | null): Promise<void>;
}) {
  const toggle = (label: string, hint: string, table: string, key: string) => (
    <SettingsRow label={label} hint={hint}>
      <Switch aria-label={label} checked={value(table, key) === true} disabled={disabled}
        onCheckedChange={on => void save(table, key, on)} />
    </SettingsRow>
  );
  if (part === "actions") return <>
    {toggle("Auto-run after setup", "Start the default run action automatically after setup.", "scripts", "auto_run_after_setup")}
    {!cloud && <SettingsRow label="Run mode" hint="Whether run actions of multiple workspaces may run at once.">
      <Select value={value("scripts", "run_mode") === "nonconcurrent" ? "nonconcurrent" : "concurrent"}
        disabled={disabled} onValueChange={mode => void save("scripts", "run_mode", mode)}>
        <SelectTrigger width="fixed" aria-label="Run mode"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="nonconcurrent">One at a time</SelectItem>
          <SelectItem value="concurrent">In parallel</SelectItem>
        </SelectContent>
      </Select>
    </SettingsRow>}
  </>;
  const review = value("models", "review");
  const selected = typeof review === "string" && review ? review : "inherit";
  return <>
    {toggle("Delete branch on archive", "Delete the branch when archiving.", "git", "delete_branch_on_archive")}
    {toggle("Archive on merge", "Archive a workspace automatically when its PR merges.", "git", "archive_on_merge")}
    <SettingsRow label="Review model" hint="Model used for code reviews in this repository.">
      <Select value={selected} disabled={disabled} onValueChange={model => void save("models", "review", model === "inherit" ? null : model)}>
        <SelectTrigger width="fixed" aria-label="Review model"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="inherit">Agent default</SelectItem>
          {selected !== "inherit" && !models.some(model => model.value === selected) &&
            <SelectItem value={selected} disabled>{selected}</SelectItem>}
          {models.map(model => <SelectItem key={model.value} value={model.value}
            disabled={model.selectable === false}>{model.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </SettingsRow>
  </>;
}
