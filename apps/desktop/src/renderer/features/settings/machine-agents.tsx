import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { HostAgentRow, HostAgentsList } from "@zeros/protocol/remote-host-agents";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { remoteUnavailableError } from "../../platform/bridge/remote-unavailable";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { useDocumentActive } from "../../state/use-document-active";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { AgentIcon } from "../agent/agent-icon";
import { NOT_CONNECTED, offlineLine } from "../remote-hosts/remote-chat-words";
import type { RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { CopyableCode } from "./copyable-code";
import { MachineAgentSignIn, type SignInEnd } from "./machine-agent-sign-in";
import { agentsRefusalText, installOutcomeText, machineAgentView, signInOutcomeText } from "./machine-agents-model";
import { askedForMachineAgent, askForMachineAgent, subscribeAskedMachine } from "./settings-navigation";
import { SettingsEmpty, SettingsGroup, SettingsRow } from "./settings-ui";

/** The key names the account and the pairing, so neither another person's nor an earlier pairing's list shows. */
const lists = new KeyedAsyncCache<HostAgentsList | keyof typeof NOT_LISTED>({ maxEntries: 16 });
const NOT_LISTED = { update: "Update Zeros on that computer to see its agents.", there: "Manage its agents in Zeros on that Mac." };
const SIGNING_IN_POLL_MS = 3_000, INSTALLING_POLL_MS = 1_000;

/** The agents of a computer, for whoever may manage them. `own`: it belongs to this person alone. */
export function MachineAgents({ machine, computer, own, surfaceActive }: { machine: RemoteMachine; computer: string; own: boolean; surfaceActive: boolean }) {
  const { hostId, pairing, connected } = machine, key = JSON.stringify([getOrganizationStoreGeneration(), hostId, pairing]);
  const ask = (refresh: boolean) => async () => {
    const bridge = activeRemoteHostBridge();
    if (!bridge) throw remoteUnavailableError();
    return bridge.hostAgents.list(hostId, refresh);
  };
  // Checked again whenever the page opens: a command at that computer can change any of it.
  const read = useRecoveringRead(lists, key, ask(true), { enabled: surfaceActive, connected, maxAgeMs: 1_000 });
  const [busy, setBusy] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<HostAgentRow | null>(null);
  /** The installations asked for here, with the version each would replace, when the last one before had ended, whether it was seen running, and whether a sign-in follows. */
  const asked = useRef(new Map<HostAgentRow["provider"], { kept: string | null; before?: number; ran?: boolean; signIn: boolean }>());
  const reload = (refresh = false) => lists.load(key, ask(refresh), { force: true }).catch(() => undefined);
  const shown = read.data, list = typeof shown === "object" ? shown : undefined, active = useDocumentActive(surfaceActive);
  // Leaving the page closes its dialog, which ends the sign-in: coming back must not start another one by itself.
  useEffect(() => {
    if (surfaceActive) return;
    setSigningIn(null);
    for (const mine of asked.current.values()) mine.signIn = false;
  }, [surfaceActive]);

  const askedAgent = useSyncExternalStore(subscribeAskedMachine, askedForMachineAgent, askedForMachineAgent), askedHere = askedAgent?.hostId === hostId ? askedAgent.provider : null, askedRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!surfaceActive || !list || !askedHere) return;
    askedRow.current?.scrollIntoView({ block: "center" });
    askedRow.current?.querySelector("button")?.focus({ preventScroll: true });
    askForMachineAgent(null);
  }, [askedHere, list, surfaceActive]);

  // Another device's sign-in ends there, and so does an installation: nothing tells this one.
  const installing = !!list?.agents.some(row => row.installing), waiting = (installing || !!list?.agents.some(row => row.signingIn)) && active && connected && !signingIn;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void reload(), installing ? INSTALLING_POLL_MS : SIGNING_IN_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `reload` follows the key.
  }, [waiting, installing, key]);

  useEffect(() => {
    for (const row of list?.agents ?? []) {
      const { provider, installing: runs, lastInstall } = row;
      const mine = asked.current.get(provider);
      if (!mine) continue;
      mine.ran ||= !!runs;
      const ended = !!lastInstall && lastInstall.at !== mine.before;
      // While another agent installs, this may be a list from before the computer had the press.
      if (runs || !ended && !mine.ran) continue;
      asked.current.delete(provider);
      // One that was cancelled leaves the last one's end, and says nothing.
      if (!ended) continue;
      const { outcome } = lastInstall, done = outcome === "installed" || outcome === "updated";
      if (done && mine.signIn && row.ways.length && row.unavailable.includes("signed-out")) setSigningIn(row);
      else toast[done ? "success" : "error"](installOutcomeText(outcome, AGENT_PROVIDERS[provider].name, computer, mine.kept));
      void activeRemoteHostBridge()?.agentLists.refresh(hostId);
    }
  }, [list, computer, hostId]);

  const run = async (row: HostAgentRow, change: () => Promise<void>, done: (now: HostAgentRow | undefined) => boolean) => {
    setBusy(row.provider);
    const failed = await change().then(() => null, (error: unknown) => ({ error }));
    const now = await reload(), rows = typeof now === "object" ? now.agents : undefined;
    setBusy(null);
    void activeRemoteHostBridge()?.agentLists.refresh(hostId);
    // An answer that was lost on its way changed it all the same.
    const happened = !failed || done(rows?.find(({ provider }) => provider === row.provider));
    if (!happened) toast.error(agentsRefusalText(failed.error));
    return happened;
  };
  const allow = (row: HostAgentRow, allowed: boolean) => run(row, async () => activeRemoteHostBridge()!.hostAgents.allow(hostId, row.provider, allowed), now => now?.allowed === allowed);
  const install = async (row: HostAgentRow, signIn = false) => await run(row, async () => {
    const usable = !row.unavailable.some(reason => ["not-installed", "unsupported-version", "untrusted-location", "changed"].includes(reason));
    // Before the answer, which can be lost on its way while the installation runs.
    asked.current.set(row.provider, { kept: usable ? row.runtime?.version ?? null : null, before: row.lastInstall?.at, signIn });
    await activeRemoteHostBridge()!.hostAgents.install(hostId, row.provider);
  }, now => !!now && (!!now.installing || now.lastInstall?.at !== row.lastInstall?.at)) || asked.current.delete(row.provider);
  const cancelInstall = (row: HostAgentRow) => run(row, async () => activeRemoteHostBridge()!.hostAgents.cancelInstall(hostId, row.provider), now => !!now && !now.installing);
  const cancel = (row: HostAgentRow) => run(row, async () => {
    const mine = row.signingIn;
    if (mine && mine.by !== "another-device") await activeRemoteHostBridge()!.hostAgents.cancel(hostId, "signInId" in mine ? { signInId: mine.signInId } : { terminalId: mine.terminalId });
  }, now => !!now && !now.signingIn);
  const ended = ({ provider }: HostAgentRow, end: SignInEnd) => {
    // A terminal's outcome comes after its dialog closed, and another agent's may be open by now.
    setSigningIn(open => open?.provider === provider ? null : open);
    if ("error" in end) toast.error(agentsRefusalText(end.error));
    else if (end.outcome === "signed-in") toast.success(signInOutcomeText(end.outcome, provider, computer));
    else toast.error(signInOutcomeText(end.outcome, provider, computer));
    void reload().then(() => activeRemoteHostBridge()?.agentLists.refresh(hostId));
  };

  if (typeof shown === "string") return <Agents><SettingsEmpty title={NOT_LISTED[shown]} /></Agents>;
  if (!list) {
    if (!connected) return <Agents><SettingsEmpty title={offlineLine("Offline. Connect to see its agents.", machine.paused)} /></Agents>;
    if (read.error) return <Agents><MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" onClick={() => read.refresh()}>Retry</Button>}>Couldn’t load this computer’s agents.</MessageRow></Agents>;
    return (
      <div aria-busy="true" aria-label="Agents">
        <Agents>{["claude", "codex", "opencode"].map(id => <div key={id} className="flex min-h-13 items-center gap-3"><SkeletonLine className="w-40" /></div>)}</Agents>
      </div>
    );
  }
  return (
    <Agents>
      {list.agents.filter(row => row.offered).map(row => {
        const { name } = AGENT_PROVIDERS[row.provider], { line, offers, brings, off, newer, command } = machineAgentView(row, own, list.command), reason = connected ? off : NOT_CONNECTED;
        const button = (label: string, press: () => void) => <Action label={label} name={name} off={reason} disabled={busy !== null} onPress={press} />;
        return (
          <SettingsRow key={row.provider} rowRef={row.provider === askedHere ? askedRow : undefined} label={name} hint={line} wraps={!!command} leading={<span className="flex shrink-0" aria-hidden><AgentIcon agentId={row.provider} iconUrl={null} size={16} /></span>}>
            {offers === "sign-in" ? button("Sign in", () => brings ? void install(row, true) : setSigningIn(row))
              : offers === "cancel" ? button("Cancel", () => void cancel(row))
              : offers === "install" ? button("Install", () => void install(row))
              : offers === "retry-install" ? button("Retry", () => void install(row, own))
              : offers === "update" ? button("Update", () => void install(row))
              : offers === "cancel-install" ? button("Cancel", () => void cancelInstall(row))
              : offers === "retry" ? button("Retry", () => { setBusy(row.provider); void reload(true).then(() => setBusy(null)); })
              : command ? <CopyableCode value={command} label="Copy command" />
              : offers && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton size="inline" label={`More actions for ${name}`} disabled={busy !== null}><Ellipsis /></IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {newer && <DropdownMenuItem disabledReason={connected ? undefined : NOT_CONNECTED} onSelect={() => void install(row)}>Update to {newer}</DropdownMenuItem>}
                    {offers === "menu" && <DropdownMenuItem disabledReason={reason} onSelect={() => setSigningIn(row)}>Sign in again</DropdownMenuItem>}
                    <DropdownMenuItem disabledReason={connected ? undefined : NOT_CONNECTED} onSelect={() => void allow(row, offers === "allow")}>
                      {offers === "allow" ? "Allow here" : "Don’t allow here"}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
          </SettingsRow>
        );
      })}
      {surfaceActive && signingIn && <MachineAgentSignIn hostId={hostId} row={signingIn} computer={computer} onEnd={end => ended(signingIn, end)}
        onClose={() => { setSigningIn(null); void reload(); }} />}
    </Agents>
  );
}

const Agents = ({ children }: { children: ReactNode }) => <SettingsGroup title="Agents">{children}</SettingsGroup>;

export function Action({ label, name, off, disabled, quiet, onPress }: { label: string; name: string; off?: string; disabled: boolean; quiet?: boolean; onPress(): void }) {
  const button = <Button variant={quiet ? "ghost" : "secondary"} aria-label={`${label}: ${name}`} disabled={disabled} aria-disabled={!!off || undefined} onClick={off ? undefined : onPress}>{label}</Button>;
  return off ? <Tooltip label={off}>{button}</Tooltip> : button;
}
