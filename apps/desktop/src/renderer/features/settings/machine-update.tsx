import { useEffect, useRef, useState } from "react";
import type { HostUpdate } from "@zeros/protocol/remote-host-update";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { remoteUnavailableError } from "../../platform/bridge/remote-unavailable";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { toast } from "../../shared/ui/primitives/elements";
import { useDocumentActive } from "../../state/use-document-active";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { NOT_CONNECTED } from "../remote-hosts/remote-chat-words";
import type { RemoteMachine } from "../remote-hosts/remote-workspaces-sync";
import { heardOfUpdate } from "../remote-hosts/updating-computers";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { Action } from "./machine-agents";
import { agentsRefusalText, installOutcomeText } from "./machine-agents-model";
import { SettingsRow } from "./settings-ui";

const updates = new KeyedAsyncCache<HostUpdate | "none">({ maxEntries: 16 });
const POLL_MS = 3_000;
/** A computer asks for its newest version once somebody looks here, and has the answer a moment later. */
const NEWS_MS = [3_000, 15_000];

/** A build without a name of its own says "Build 41". */
const version = (name: string) => name.startsWith("Build ") ? name : `Version ${name}`;

function waitingFor(blockers: HostUpdate["blockers"]): string {
  const parts: string[] = [];
  const add = (count: number, noun: string, verb = "finished") => {
    if (count) parts.push(`${count} ${noun}${count === 1 ? " is" : "s are"} ${verb}`);
  };
  if (blockers) {
    add(blockers.terminals, "terminal", "closed");
    add(blockers.agents, "agent");
    add(blockers.signIns, "sign-in");
    add(blockers.installations, "installation");
  }
  return parts.length ? "once " + new Intl.ListFormat("en").format(parts) : "when nothing runs";
}

export function machineUpdateView({ version: now, available, state, blockers }: HostUpdate): { line: string; offers: "update" | "cancel" | "now" | null; off?: string } {
  // Only one that says what runs there can say that nothing does.
  if (state === "waiting" && available && blockers && !Object.values(blockers).some(Boolean)) return { line: "Updates when it’s quiet", offers: "now" };
  if (state === "waiting" && available) return { line: `Updates to ${available} ${waitingFor(blockers)}`, offers: "cancel" };
  if (state === "updating" && available) return { line: `Updating to ${available}…`, offers: null };
  if (!available) return { line: version(now), offers: null };
  return { line: `${version(now)} · ${available} available`, offers: "update", ...(state === "by-hand" && { off: "Update it on that computer." }) };
}

/** What a computer says of its own Zeros, read once for its row in the list and for its drawer. */
function useHostUpdate({ hostId, pairing, connected }: RemoteMachine, enabled: boolean) {
  const account = getOrganizationStoreGeneration(), key = JSON.stringify([account, hostId, pairing]);
  const ask = async () => {
    const bridge = activeRemoteHostBridge();
    if (!bridge) throw remoteUnavailableError();
    const said = await bridge.hostUpdate.show(hostId, true);
    heardOfUpdate(hostId, pairing, account, said);
    return said;
  };
  const read = useRecoveringRead(updates, key, ask, { enabled, connected, maxAgeMs: 1_000 });
  return { account, key, ask, shown: typeof read.data === "object" ? read.data : undefined };
}

/** What its row says beside "Online". */
export function useUpdateNews(machine: RemoteMachine, enabled: boolean): string | null {
  const { shown } = useHostUpdate(machine, enabled);
  if (!enabled || !shown?.available) return null;
  return shown.state === "updating" ? `Updating to ${shown.available}…` : `${shown.available} available`;
}

/** Zeros itself on a computer, for whoever may manage it. Nothing at all where it can't say. */
export function MachineUpdate({ machine, computer, surfaceActive }: { machine: RemoteMachine; computer: string; surfaceActive: boolean }) {
  const { hostId, pairing, connected } = machine, { account, key, ask, shown } = useHostUpdate(machine, surfaceActive), active = useDocumentActive(surfaceActive);
  const [busy, setBusy] = useState(false);
  const reload = () => updates.load(key, ask, { force: true }).catch(() => undefined);

  const moving = shown?.state === "waiting" || shown?.state === "updating", poll = moving && active && connected;
  useEffect(() => {
    if (!poll) return;
    const timer = setInterval(() => void reload(), POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `reload` follows the key.
  }, [poll, key]);

  const news = !!shown && !shown.available && !moving && active && connected;
  useEffect(() => {
    if (!news) return;
    const timers = NEWS_MS.map(ms => setTimeout(() => void reload(), ms));
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `reload` follows the key.
  }, [news, key]);

  /** The press of this device: what ran then, and when the last one before had ended. */
  const asked = useRef<{ kept: string; before?: number } | null>(null);
  useEffect(() => {
    const mine = asked.current, last = shown?.lastUpdate;
    if (!mine || !last || last.at === mine.before) return;
    asked.current = null;
    toast[last.outcome === "updated" ? "success" : "error"](installOutcomeText(last.outcome, "Zeros", computer, mine.kept));
  }, [shown, computer]);

  if (!shown) return null;
  const run = async (work: () => Promise<unknown>, done: (now: HostUpdate) => boolean) => {
    setBusy(true);
    const failed = await work().then(() => undefined, (error: unknown) => ({ error }));
    const now = await reload();
    setBusy(false);
    // An answer that was lost on its way changed it all the same.
    const happened = !failed || (typeof now === "object" && done(now));
    if (!happened) toast.error(agentsRefusalText(failed.error));
    return happened ? now : null;
  };
  const start = async () => {
    asked.current = { kept: shown.version, before: shown.lastUpdate?.at };
    if (await run(async () => activeRemoteHostBridge()!.hostUpdate.start(hostId), now => now.state !== shown.state || now.lastUpdate?.at !== shown.lastUpdate?.at) === null) asked.current = null;
  };
  const cancel = async () => {
    // Pressed as it began, it goes on, and still says how it ended.
    const now = await run(async () => {
      await activeRemoteHostBridge()!.hostUpdate.cancel(hostId);
      heardOfUpdate(hostId, pairing, account, null);
    }, now => now.state === "idle");
    if (typeof now === "object" && now?.state === "idle") asked.current = null;
  };
  const { line, offers, off } = machineUpdateView(shown), reason = connected ? off : NOT_CONNECTED;
  return (
    <SettingsRow label="Zeros" hint={line}>
      {offers === "update" && <Action label="Update" name="Zeros" off={reason} disabled={busy} onPress={() => void start()} />}
      {(offers === "cancel" || offers === "now") && <Action label="Cancel" name="Zeros" off={reason} disabled={busy} quiet={offers === "now"} onPress={() => void cancel()} />}
      {offers === "now" && <Action label="Update now" name="Zeros" off={reason} disabled={busy} onPress={() => void start()} />}
    </SettingsRow>
  );
}
