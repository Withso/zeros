import { useEffect, useState } from "react";
import { toast } from "../../shared/ui/primitives/elements";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { Switch } from "../../shared/ui/primitives/switch";
import { useBridge } from "../../platform/bridge/use-bridge";
import type { AgentAgentsListMessage } from "../../platform/bridge/messages";
import { loadAgents, useAgentsSnapshot } from "../agent/agents-cache";
import { isSelectableAgent } from "../agent/agent-runnable";
import { modelsForAgent, type ModelOption } from "../agent/model-catalog";
import { ResetToInherited, SettingsRow, SourceTag, type SettingsSource } from "../settings/settings-ui";
import type { MenuProvider } from "../settings/models-dock";
import { ReviewModelMenu, reviewProviders } from "./review-model-menu";
import { useResolvedSettings, useSettingsLayer } from "../settings/use-settings";

export function localReviewModels(registry: ReturnType<typeof useAgentsSnapshot>) {
  // The optional registry entry lets Bedrock restrict the Local catalog when available.
  const catalog: (id: string, initialize: null, agent?: NonNullable<typeof registry>[number]) => ModelOption[] = modelsForAgent;
  return reviewProviders(Object.fromEntries(["claude", "codex"].map(id => {
    const agent = registry?.find(row => row.id === id);
    return [id, catalog(id, null, agent).map(model =>
      agent && isSelectableAgent(agent) ? model : { ...model, selectable: false })];
  })));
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
  const save = async (table: string, changes: Record<string, boolean | string | null>) => {
    setSaving(true);
    try { await layer.write({ [table]: changes }); resolved.refresh(); }
    catch (error) { toast.error(error instanceof Error ? error.message : "Couldn't save repository settings"); }
    finally { setSaving(false); }
  };
  const value = (table: string, key: string) =>
    (effective?.[table] as Record<string, unknown> | undefined)?.[key];
  const source = (table: string, key: string) =>
    resolved.resolved?.sources[`${table}.${key}`] as SettingsSource | undefined;
  return <BehaviorRows part={part} cloud={false} providers={models} disabled={disabled} value={value} source={source} save={save} />;
}

export function BehaviorRows({ part, cloud, providers, disabled, value, source, save }: {
  part: "git" | "actions"; cloud: boolean; providers: readonly MenuProvider[]; disabled: boolean;
  value(table: string, key: string): unknown;
  /** Local only: the settings layer a value comes from. This page edits `repo-local`. */
  source?(table: string, key: string): SettingsSource | undefined;
  /** Several keys of one table save together. */
  save(table: string, changes: Record<string, boolean | string | null>): Promise<void>;
}) {
  // Inherited values name their layer; values this repository sets offer Reset,
  // which removes the key from this file so the inherited value applies again.
  const origin = (table: string, key: string) => {
    const from = source?.(table, key);
    return { tag: from && from !== "repo-local" && from !== "default" ? from : undefined, here: from === "repo-local" };
  };
  const named = (label: string, tag: SettingsSource | undefined) =>
    tag ? <span className="flex items-center gap-2">{label}<SourceTag source={tag} /></span> : label;
  const reset = (here: boolean, table: string, keys: readonly string[]) => here && !disabled
    ? <ResetToInherited onReset={() => void save(table, Object.fromEntries(keys.map(key => [key, null])))} />
    : null;
  const toggle = (label: string, hint: string, table: string, key: string) => {
    const { tag, here } = origin(table, key);
    return <SettingsRow label={named(label, tag)} hint={hint}>
      {reset(here, table, [key])}
      <Switch aria-label={label} checked={value(table, key) === true} disabled={disabled}
        onCheckedChange={on => void save(table, { [key]: on })} />
    </SettingsRow>;
  };
  const runMode = origin("scripts", "run_mode");
  const reviewKeys = ["review", "review_effort", "review_fast"] as const;
  const reviewHere = reviewKeys.some(key => origin("models", key).here);
  const review = { tag: reviewHere ? undefined : origin("models", "review").tag, here: reviewHere };
  if (part === "actions") return <>
    {toggle("Auto-run after setup", "Start the default run action automatically after setup.", "scripts", "auto_run_after_setup")}
    {!cloud && <SettingsRow label={named("Run mode", runMode.tag)} hint="Whether run actions of multiple workspaces may run at once.">
      {reset(runMode.here, "scripts", ["run_mode"])}
      <Select value={value("scripts", "run_mode") === "nonconcurrent" ? "nonconcurrent" : "concurrent"}
        disabled={disabled} onValueChange={mode => void save("scripts", { run_mode: mode })}>
        <SelectTrigger width="fixed" aria-label="Run mode"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="nonconcurrent">One at a time</SelectItem>
          <SelectItem value="concurrent">In parallel</SelectItem>
        </SelectContent>
      </Select>
    </SettingsRow>}
  </>;
  const text = (key: string) => { const saved = value("models", key); return typeof saved === "string" && saved ? saved : null; };
  return <>
    {toggle("Delete branch on archive", "Delete the branch when archiving.", "git", "delete_branch_on_archive")}
    {toggle("Archive on merge", "Archive a workspace automatically when its PR merges.", "git", "archive_on_merge")}
    <SettingsRow label={named("Review model", review.tag)} hint="Model, effort and Fast for code reviews in this repository.">
      {reset(review.here, "models", reviewKeys)}
      <ReviewModelMenu providers={providers} disabled={disabled}
        value={{ model: text("review"), effort: text("review_effort"), fast: value("models", "review_fast") === true }}
        onChange={changes => void save("models", changes)} />
    </SettingsRow>
  </>;
}
