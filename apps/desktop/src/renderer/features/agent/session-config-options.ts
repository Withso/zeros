import type { AdvertisedModel, AgentSessionConfigOption } from "@zeros/protocol/agent-events";
import type { AgentErrorMessage, AgentSessionUpdateMessage } from "@zeros/protocol/messages";
import { accountPresentationGeneration } from "@/renderer/platform/account-presentation-cache";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import type { RuntimeClient } from "@/renderer/platform/bridge/runtime-client";
import type { ChatThread } from "@/renderer/state/store";
import { useWorkspaceStore } from "@/renderer/state/workspace-store";
import type { SessionsStoreState } from "./sessions-store";
import type { AgentSessionState } from "./use-agent-session";
import { chatEnvDriftKey, envForChat, type ModelOption } from "./model-catalog";

export type SelectSessionOption = Extract<AgentSessionConfigOption, { type: "select" }>;
type SessionConfigSnapshot = Pick<AgentSessionState, "configOptions" | "configRevision">;

export const PERMISSION_POSTURE_OPTION = "zeros.permissionPosture";

type ComposerOptionCategory = "model" | "mode" | "effort" | "permission";

function composerCategory(value?: string): ComposerOptionCategory | undefined {
  switch (value?.toLowerCase().replace(/[-_ ]/g, "")) {
    case "model": return "model";
    case "mode": case "sessionmode": case "planmode": return "mode";
    case "effort": case "thoughtlevel": case "thinkinglevel": case "thinkingeffort":
    case "reasoning": case "reasoninglevel": case "reasoningeffort": return "effort";
    case "permission": case "permissions": case "permissionmode": case "permissionsmode": case "permissionpolicy": case "permissionposture":
    case "posture": case "approval": case "approvalmode": case "approvalpolicy": return "permission";
  }
}

export function sessionOptionCategory(option: AgentSessionConfigOption): ComposerOptionCategory | undefined {
  const category = composerCategory(option.category);
  const id = composerCategory(option.id.split(/[./:]/).at(-1));
  if (option.id === PERMISSION_POSTURE_OPTION || category === "permission" || id === "permission" ||
      (!category && !id && composerCategory(option.name) === "permission")) return "permission";
  return category ?? id;
}

export function sessionComposerOptions(options?: readonly AgentSessionConfigOption[]) {
  const controls: Partial<Record<ComposerOptionCategory, SelectSessionOption>> = {};
  const otherOptions: AgentSessionConfigOption[] = [];
  for (const option of options ?? []) {
    const category = sessionOptionCategory(option);
    if (!category) {
      otherOptions.push(option);
    } else if (option.type === "select" && (category !== "permission" || option.id === PERMISSION_POSTURE_OPTION) &&
        (!controls[category] || !controls[category]?.options.length && option.options.length)) {
      controls[category] = option;
    }
  }
  return { modelOption: controls.model, modeOption: controls.mode,
    effortOption: controls.effort, permissionOption: controls.permission, otherOptions };
}

export function isSessionPlanMode(option: SelectSessionOption | undefined): boolean {
  if (!option) return false;
  const guarded = /^(?:plan|read[-_ ]?only)(?:[-_ ]mode)?$/i;
  return guarded.test(option.currentValue.trim()) || guarded.test(sessionOptionLabel(option).trim());
}

export function matchesSessionOption(option: AgentSessionConfigOption, value: string | boolean): boolean {
  return option.type === "boolean"
    ? typeof value === "boolean"
    : option.options.some(choice => choice.value === value);
}

export function sessionOptionLabel(option: SelectSessionOption): string {
  return option.options.find(choice => choice.value === option.currentValue)?.name ?? option.currentValue;
}

export function advertisedSessionModels(option: SelectSessionOption, selectedModelIds?: readonly string[]): ModelOption[] {
  return acpInventoryChoices(option.options.map(choice => ({ value: choice.value, label: choice.name, description: choice.description })),
    selectedModelIds, option.currentValue);
}

const CHAT_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max", "ultracode", "persistent"]);

/** Levels an account-listed model reports for itself, as Zeros efforts. */
function chatEfforts(levels: readonly string[] | undefined): NonNullable<ModelOption["effortLevels"]> {
  return (levels ?? []).filter((level): level is NonNullable<ModelOption["effortLevels"]>[number] => CHAT_EFFORTS.has(level));
}

export function acpInventoryChoices(
  inventory: readonly AdvertisedModel[] | undefined,
  selectedModelIds: readonly string[] | undefined,
  activeModel: string | null,
): ModelOption[] {
  const selected = selectedModelIds === undefined ? null : new Set(selectedModelIds);
  const models = (inventory ?? []).flatMap((choice): ModelOption[] => {
    const selectable = choice.selectable !== false && (!selected || selected.has(choice.value));
    return selectable || choice.value === activeModel
      ? [{ value: choice.value, label: choice.label, description: choice.description, selectable, effortLevels: chatEfforts(choice.effortLevels), supportsFast: false }]
      : [];
  });
  if (activeModel && !models.some(model => model.value === activeModel)) {
    models.push({ value: activeModel, label: activeModel, selectable: false, effortLevels: [], supportsFast: false });
  }
  return models;
}

export function newerSessionConfigSnapshot(current: SessionConfigSnapshot, incoming: SessionConfigSnapshot): boolean {
  return current.configRevision === undefined ||
    incoming.configRevision !== undefined && incoming.configRevision > current.configRevision;
}

export class PendingSessionConfigSnapshots {
  private readonly snapshots = new Map<string, SessionConfigSnapshot>();

  remember(chatId: string, executionId: string, agentId: string, snapshot: SessionConfigSnapshot) {
    const key = JSON.stringify([chatId, executionId, agentId]);
    const previous = this.snapshots.get(key);
    if (previous && !newerSessionConfigSnapshot(previous, snapshot)) return;
    this.snapshots.delete(key);
    this.snapshots.set(key, { configOptions: snapshot.configOptions, configRevision: snapshot.configRevision });
    if (this.snapshots.size > 64) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  bind(chatId: string, executionId: string, agentId: string, snapshot: SessionConfigSnapshot): SessionConfigSnapshot {
    const key = JSON.stringify([chatId, executionId, agentId]);
    const pending = this.snapshots.get(key);
    this.snapshots.delete(key);
    if (snapshot.configOptions && pending && newerSessionConfigSnapshot(snapshot, pending)) return pending;
    return { configOptions: snapshot.configOptions, configRevision: snapshot.configRevision };
  }
}

export function sessionOptionsBlockSend(slot?: Pick<AgentSessionState, "pendingConfigOption" | "rejectedConfigOption">): boolean {
  return Boolean(slot?.pendingConfigOption || slot?.rejectedConfigOption);
}

/** Whether the Local session already runs the chat's model because its provider
 *  confirmed it, in this window or another. The session then counts as started
 *  with that model, so neither the chat view nor the next send restarts it. */
export function adoptConfirmedModel(
  getStore: () => Pick<SessionsStoreState, "sessions" | "patchSession">,
  chat: ChatThread,
  previousModel: string | null,
): boolean {
  const slot = getStore().sessions[chat.id];
  if (!slot || !chat.model || slot.agentId !== chat.agentId || isCloudWorkspace(slot.cwd) ||
      sessionComposerOptions(slot.configOptions).modelOption?.currentValue !== chat.model) return false;
  if (slot.appliedChatEnvKey === chatEnvDriftKey(envForChat({ ...chat, model: previousModel }, slot.initialize))) {
    getStore().patchSession(chat.id, { appliedChatEnvKey: chatEnvDriftKey(envForChat(chat, slot.initialize)) });
  }
  return true;
}

function saveConfirmedModel(
  getStore: () => Pick<SessionsStoreState, "sessions" | "patchSession">,
  chatId: string,
  agentId: string,
  model: string,
): void {
  const { chats, dispatch } = useWorkspaceStore.getState();
  const chat = chats.find(candidate => candidate.id === chatId);
  if (!chat || chat.agentId !== agentId || chat.model === model) return;
  dispatch({ type: "UPDATE_CHAT_SETTINGS", id: chatId, updates: { model } });
  adoptConfirmedModel(getStore, { ...chat, model }, chat.model);
}

export async function changeSessionConfigOption(
  bridge: Pick<RuntimeClient, "request"> | null,
  getStore: () => Pick<SessionsStoreState, "sessions" | "patchSession" | "applyBridgeUpdate">,
  chatId: string,
  configId: string,
  value: string | boolean,
  admitting = false,
): Promise<void> {
  const slot = getStore().sessions[chatId];
  const executionId = slot?.executionId ?? slot?.sessionId;
  if (!bridge || !slot?.agentId || !executionId || isCloudWorkspace(slot.cwd) ||
      (slot.status !== "ready" && !(admitting && slot.status === "warming"))) {
    throw new Error("Session options are unavailable.");
  }
  if (slot.pendingConfigOption) throw new Error("A session option is already changing.");
  const option = slot.configOptions?.find(item => item.id === configId);
  if (!option || !(option.currentValue === value || matchesSessionOption(option, value))) {
    throw new Error("This option is unavailable.");
  }
  if (option.currentValue === value) {
    if (slot.rejectedConfigOption === configId) getStore().patchSession(chatId, { rejectedConfigOption: undefined });
    return;
  }

  const stillOwnsOption = () => {
    const current = getStore().sessions[chatId];
    return current?.cwd === slot.cwd && current?.agentId === slot.agentId &&
      (current.executionId ?? current.sessionId) === executionId && current.pendingConfigOption === configId;
  };
  const account = accountPresentationGeneration();
  getStore().patchSession(chatId, { pendingConfigOption: configId });
  try {
    // The bridge resolves the RPC only by its generated requestId. An option
    // push or a response for another execution cannot confirm this choice.
    const response = await bridge.request<AgentSessionUpdateMessage | AgentErrorMessage>({
      type: "AGENT_UPDATE_CONFIG",
      agentId: slot.agentId,
      sessionId: executionId,
      executionId,
      env: {},
      option: { configId, value, ...(slot.configRevision === undefined ? {} : { revision: slot.configRevision }) },
    }, 30_000);
    if (!stillOwnsOption()) return;
    if (response.type === "AGENT_ERROR") throw new Error(response.message);
    const notification = response.notification;
    const update = notification?.update;
    if (response.type !== "AGENT_SESSION_UPDATE" || !response.requestId || response.agentId !== slot.agentId ||
        (response.chatId !== undefined && response.chatId !== chatId) ||
        (response.executionId !== undefined && response.executionId !== executionId) ||
        notification?.sessionId !== executionId || (notification.executionId ?? executionId) !== executionId ||
        update?.sessionUpdate !== "session_config_options_update" || !newerSessionConfigSnapshot(slot, update)) {
      throw new Error("The agent did not confirm the change.");
    }
    getStore().applyBridgeUpdate({ ...notification, ...{ chatId } });
    if (update.configOptions.find(item => item.id === configId)?.currentValue !== value) {
      throw new Error("The agent rejected the selected value.");
    }
    if (typeof value === "string" && account === accountPresentationGeneration() &&
        sessionComposerOptions(update.configOptions).modelOption?.id === configId) {
      saveConfirmedModel(getStore, chatId, slot.agentId, value);
    }
    if (getStore().sessions[chatId]?.rejectedConfigOption === configId) {
      getStore().patchSession(chatId, { rejectedConfigOption: undefined });
    }
  } catch (error) {
    if (!stillOwnsOption()) return;
    if (sessionOptionCategory(option) === "model") getStore().patchSession(chatId, { rejectedConfigOption: configId });
    throw error;
  } finally {
    if (stillOwnsOption()) getStore().patchSession(chatId, { pendingConfigOption: undefined });
  }
}

/** A live session lists its models without effort levels; take each model's
 *  from the account list (Antigravity) when that list has them. */
export function withAccountEfforts(models: ModelOption[], account: readonly ModelOption[] | undefined): ModelOption[] {
  if (!account) return models;
  const levels = new Map(account.map((option) => [option.value, option.effortLevels]));
  return models.map((option) => {
    const known = levels.get(option.value);
    return known?.length && !option.effortLevels?.length ? { ...option, effortLevels: known } : option;
  });
}
