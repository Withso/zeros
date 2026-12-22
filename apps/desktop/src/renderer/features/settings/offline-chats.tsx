import { useEffect, useRef, useState } from "react";
import { activeRemoteHostBridge, type OfflineChats as Kept } from "../../platform/bridge/remote-host-bridge";
import { toast } from "../../shared/ui/primitives/elements";
import { useRemoteMachines } from "../remote-hosts/remote-workspaces-sync";
import { OfflineChatsGroup } from "./machine-controls";

export function OfflineChats({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const machines = useRemoteMachines();
  const [kept, setKept] = useState<Kept | null>(null);
  const [asked, setAsked] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const reads = useRef(0);

  const read = async () => {
    const turn = ++reads.current;
    const next = await activeRemoteHostBridge()?.offlineChats() ?? null;
    if (turn === reads.current) setKept(next);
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
  if (!kept) return null;
  return (
    <OfflineChatsGroup
      enabled={asked ?? kept.on}
      busy={busy}
      onChange={on => {
        setAsked(on);
        void change(() => activeRemoteHostBridge()?.keepChats(on), on ? "Couldn't save chats on this Mac." : "Couldn't delete the saved chats.");
      }}
      saved={{ ...kept, onClear: () => void change(() => activeRemoteHostBridge()?.clearSavedChats(), "Couldn't delete the saved chats.") }}
      prohibited={machines.filter(machine => machine.historyProhibited)}
    />
  );
}
