import { useState } from "react";
import type { RemoteAccessPause } from "@zeros/protocol/remote-machines";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { CONTROL_PLANE_URL, controlPlane, ControlPlaneError } from "../team/control-plane";
import { getOrganizationStoreGeneration, useTeams } from "../team/team-store";
import { SettingsRow } from "./settings-ui";

/** Null: Zeros offers no connections between computers there. */
const pauses = new KeyedAsyncCache<RemoteAccessPause | null>({ maxEntries: 2 });
const read = () => controlPlane.remoteAccessPause().catch((error: unknown) => {
  if (error instanceof ControlPlaneError && error.status === 404) return null;
  throw error;
});

const LABEL = "Connections between computers";
const since = (at: string) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function pausedText({ paused, byServer, changedAt, changedBy }: RemoteAccessPause): string | undefined {
  if (!paused) return byServer ? "Paused in the server’s settings." : undefined;
  return `Paused${changedAt ? ` since ${since(changedAt)}` : ""}${changedBy ? ` by ${changedBy}` : ""}${byServer ? ", and in the server’s settings" : ""}.`;
}

/** Ends connections between computers for everybody, and lets them begin again. A platform owner's alone. */
export function RemoteAccessPauseRow({ surfaceActive }: { surfaceActive: boolean }) {
  const { me } = useTeams();
  const key = me?.user.staffRole === "platform_owner" && CONTROL_PLANE_URL ? JSON.stringify([CONTROL_PLANE_URL, getOrganizationStoreGeneration(), me.user.id]) : null;
  const { data, error, refresh } = useRecoveringRead(pauses, key, read, { enabled: surfaceActive, maxAgeMs: 10_000 });
  const [busy, setBusy] = useState(false), [asking, setAsking] = useState(false);
  if (key === null || data === null || (!data && !error)) return null;
  if (!data) return (
    <SettingsRow label={LABEL} hint={<span role="alert">Couldn’t load.</span>}>
      <Button variant="secondary" onClick={refresh}>Retry</Button>
    </SettingsRow>
  );
  const change = async () => {
    setBusy(true);
    try {
      pauses.setData(key, await controlPlane.setRemoteAccessPause(!data.paused));
    } catch {
      toast.error(data.paused ? "Couldn’t resume connections." : "Couldn’t pause connections.");
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };
  return (
    <Dialog open={asking && surfaceActive} onOpenChange={open => { if (!busy) setAsking(open); }}>
      <SettingsRow label={LABEL} hint={pausedText(data)}>
        {data.paused ? <Button variant="secondary" loading={busy} onClick={() => void change()}>Resume</Button>
          : !data.byServer && <DialogTrigger asChild><Button variant="secondary">Pause for everyone</Button></DialogTrigger>}
      </SettingsRow>
      <DialogContent size="sm" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Pause connections for everyone?</DialogTitle>
          <DialogDescription>Every connection between computers ends, and agents that somebody started from another computer stop. Nothing is removed.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild><Button variant="ghost" disabled={busy}>Cancel</Button></DialogClose>
          <Button loading={busy} onClick={() => void change()}>Pause for everyone</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
