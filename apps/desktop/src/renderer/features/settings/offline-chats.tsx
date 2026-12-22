import { useEffect, useRef, useState } from "react";
import { activeRemoteHostBridge, type OfflineChats as Kept } from "../../platform/bridge/remote-host-bridge";
import { toast } from "../../shared/ui/primitives/elements";
import { useRemoteMachines } from "../remote-hosts/remote-workspaces-sync";
import { OfflineChatsGroup, StopSavingChats } from "./machine-controls";

export function OfflineChats({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const machines = useRemoteMachines();
  const [kept, setKept] = useState<Kept | null>(null);
  const [asked, setAsked] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState<number | null>(null);
  const reads = useRef(0);

  const read = async () => {
    const turn = ++reads.current;
    const next = await activeRemoteHostBridge()?.offlineChats() ?? null;
    if (turn === reads.current) setKept(next);
    return next;
  };
  useEffect(() => {
    if (surfaceActive) void read();
    return () => { reads.current += 1; };
  }, [surfaceActive, machines]);

  const change = async (act: () => Promise<boolean> | undefined, failure: string) => {
    setBusy(true);
    if (!await act()) toast.error(failure);
    await read();
    setAsked(null);
    setBusy(false);
  };
  const keep = (on: boolean) => {
    setAsked(on);
    void change(() => activeRemoteHostBridge()?.keepChats(on), on ? "Couldn't save chats on this Mac." : "Couldn't delete the saved chats.");
  };
  if (!kept) return null;
  return (<>
    <OfflineChatsGroup
      enabled={asked ?? kept.on}
      busy={busy}
      // One can be saved after the last look, so the count is read again before it decides.
      onChange={on => on ? keep(on) : void read().then(now => now?.count ? setStopping(now.count) : keep(false))}
      saved={{ ...kept, onClear: () => void change(() => activeRemoteHostBridge()?.clearSavedChats(), "Couldn't delete the saved chats.") }}
      prohibited={machines.filter(machine => machine.historyProhibited)}
    />
    {stopping !== null && surfaceActive && (
      <StopSavingChats count={stopping} onAnswer={stop => {
        setStopping(null);
        if (stop) keep(false);
      }} />
    )}
  </>);
}
