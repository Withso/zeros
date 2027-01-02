import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowRight } from "lucide-react";
import { remoteWorkspaceKey, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import type { RemoteInterruption } from "../../platform/bridge/remote-transcripts";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { Button } from "../../shared/ui/primitives/button";
import { toast } from "../../shared/ui/primitives/elements";
import { workspaceWork } from "../../state/create-draft-notes";
import { AgentNotice, AGENT_NOTICE_NEUTRAL_ACTION } from "../agent/agent-notice";
import { sendingFrom, subscribeSends } from "./box-sends";
import { sentChoice } from "./offered-agents";
import { refusalText } from "./remote-chat-words";

const CONTINUE = "Continue. Your last change may be unfinished, so check it first.";
// One UUIDv8 per interrupted prompt across reopens and devices. A save can
// have succeeded even when the following queue read failed.
async function continueId(chatId: string, turnId: string, what: string) {
  const key = new TextEncoder().encode(JSON.stringify([what, chatId, turnId]));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", key), 0, 16);
  bytes[6] = (bytes[6]! & 15) | 128;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

const never = () => () => {};

export function RemoteInterruptionNotice({ chatId, turnId, target, interruption, active, last, provider }: {
  chatId: string; turnId: string; target: RemoteWorkspaceTarget; interruption: RemoteInterruption; active: boolean; last: boolean; provider?: string | null;
}) {
  const watch = active ? onRemoteRouterChange : never;
  const bridge = useSyncExternalStore(watch, activeRemoteHostBridge, () => null);
  const name = useSyncExternalStore(watch, () => bridge?.host(target.hostId)?.name, () => undefined);
  const restart = name && (interruption === "restart" || interruption === "restart-saved");
  const message = restart ? `${name} restarted before this reply finished.${interruption === "restart-saved" ? " The work up to here is saved." : ""}`
    : "This reply stopped before it finished.";
  return (
    <AgentNotice message={message} tone="neutral" className="my-2 first:mt-0">
      {last && active && bridge && <ContinueReply chatId={chatId} turnId={turnId} target={target} provider={provider} />}
    </AgentNotice>
  );
}

/** What the computer is called, while this app knows it. */
export const useComputerName = (hostId: string, active: boolean) =>
  useSyncExternalStore(active ? onRemoteRouterChange : never, () => activeRemoteHostBridge()?.host(hostId)?.name, () => undefined);

export interface SendThereRequest {
  chatId: string; turnId: string;
  /** Null for a chat that runs here or in Cloud. */
  target: RemoteWorkspaceTarget | null;
  provider?: string | null;
  /** This chat is in front, and the answer is its last one. */
  active: boolean;
}
/** Sends Continue, or the same message once more, to the computer the chat runs on. Null while this person can't. */
export function useSendThere({ chatId, turnId, target, provider, active: shown }: SendThereRequest): ((again?: string) => Promise<void>) | null {
  const active = shown && !!target;
  const bridge = useSyncExternalStore(active ? onRemoteRouterChange : never, activeRemoteHostBridge, () => null);
  const hostId = target?.hostId ?? "", key = target ? remoteWorkspaceKey(target) : "", queues = bridge?.queues;
  const watch = useCallback((listen: () => void) => {
    if (!active || !bridge || !queues) return () => {};
    const stops = [onRemoteRouterChange(listen), bridge.rows.subscribe(listen), queues.subscribe(chatId, listen), subscribeSends(listen)];
    return () => { for (const stop of stops) stop(); };
  }, [active, bridge, chatId, queues]);
  const ready = () => {
    const host = active ? bridge?.host(hostId) : undefined;
    if (!bridge || !host || host.expired || host.noAccess || host.unconfirmed || host.takenOff || host.state === "access-revoked" ||
        (host.grant.expiresAt !== undefined && host.grant.expiresAt <= Date.now())) return false;
    const row = bridge.rows.view().find(row => row.key === key && row.pairing === host.pairing);
    const rights = row && host.grant.repositories[row.repository.repositoryId];
    return !!rights?.includes("read") && rights.includes("run-agent") && sendingFrom(chatId) === undefined && bridge.queues.canContinue(chatId);
  };
  const available = useSyncExternalStore(watch, ready, () => false);
  const scope = useSyncExternalStore(active ? onRemoteRouterChange : never, () => active ? bridge?.accessKey(key) ?? "" : "", () => "");
  const check = active && !!bridge?.host(hostId)?.organizationId && bridge.connected(key);
  const [permission, setPermission] = useState<{ scope: string; allowed: boolean }>();
  useEffect(() => {
    if (!check || !bridge) return;
    let current = true;
    void Promise.resolve().then(() => bridge.panelHost(key).access()).then(({ may }) => {
      if (current) setPermission({ scope, allowed: may.agents });
    }, () => { if (current) setPermission({ scope, allowed: false }); });
    return () => { current = false; };
  }, [bridge, check, key, scope]);

  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  if (!available || saving || (check ? permission?.scope !== scope || !permission.allowed : permission?.allowed === false)) return null;
  return async (again) => {
    if (pending.current || !bridge || !ready() || bridge !== activeRemoteHostBridge() || bridge.accessKey(key) !== scope) return;
    pending.current = true;
    setSaving(true);
    try {
      const operationId = await continueId(chatId, turnId, again === undefined ? "continue" : "again");
      if (!ready() || bridge !== activeRemoteHostBridge() || bridge.accessKey(key) !== scope) return;
      const choice = bridge.queues.choice(chatId);
      const agent = bridge.agentLists?.view(hostId)?.agents.find(row => row.provider === provider) ?? null;
      await bridge.queues.act(chatId, { do: "save", operationId, text: again ?? CONTINUE, ...(choice && sentChoice(agent, choice)) });
      workspaceWork(key);
    } catch (error) {
      throw new Error(refusalText(error instanceof RemoteRefusedError ? error.reason : undefined, bridge.host(hostId)?.name));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
}

function ContinueReply({ chatId, turnId, target, provider }: {
  chatId: string; turnId: string; target: RemoteWorkspaceTarget; provider?: string | null;
}) {
  const send = useSendThere({ chatId, turnId, target, provider, active: true });
  if (!send) return null;
  return (
    <div className="mt-1 flex">
      <Button type="button" variant="ghost" className={AGENT_NOTICE_NEUTRAL_ACTION}
        onClick={() => void send().catch((error: Error) => toast.error(error.message))}>
        Continue <ArrowRight className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}
