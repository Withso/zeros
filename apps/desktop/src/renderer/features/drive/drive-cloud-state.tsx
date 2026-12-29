import { createContext, useContext } from "react";
import { ArrowUpRight, CloudOff, Lock, WifiOff } from "lucide-react";
import type { DriveFile, DrivePreview } from "../../platform/drive";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { Button } from "../../shared/ui/primitives";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { ProgressBar } from "../../shared/ui/primitives/progress-bar";
import { driveSize } from "./drive-model";

export const DriveOffline = createContext(false);

/** One sign for the whole tab, at the end of the path. Nothing below it moves. */
export function OfflineMark({ short }: { short: boolean }) {
  if (!useContext(DriveOffline)) return null;
  return (
    <span role="status" className="text-fg2 mr-2 flex items-center gap-1.5 text-xs last:mr-2.5" data-drive-offline="">
      <WifiOff className="text-fg3 size-3.5" strokeWidth={1.5} aria-hidden />
      <span>
        Offline
        {short ? null : <span className="@max-lg/drive-file:hidden"> · changes sent later</span>}
      </span>
    </span>
  );
}

export function StorageRow({ upgrade }: { upgrade?: () => void }) {
  return (
    <MessageRow
      tone="warning"
      role="status"
      bar
      actions={
        upgrade ? (
          <Button variant="ghost" size="compact" onClick={upgrade}>
            Upgrade
            <ArrowUpRight aria-hidden />
          </Button>
        ) : null
      }
    >
      Storage is full. New and large files stay on this Mac.
      {upgrade ? null : " Ask an admin to upgrade."}
    </MessageRow>
  );
}

/** At the end of a file's row, where its size is. */
export function FileDetail({ file }: { file: DriveFile }) {
  if (file.received !== undefined)
    return (
      <span className="flex items-center gap-3">
        <ProgressBar value={(file.received / file.bytes) * 100} aria-label="Downloaded" className="w-24" />
        {driveSize(file.received)} of {driveSize(file.bytes)}
      </span>
    );
  const waits = file.waits === "sending" ? "Sending…" : file.waits === "full" ? "Not sent" : null;
  return (
    <>
      {waits ? waits + " · " : null}
      {driveSize(file.bytes)}
    </>
  );
}

/** In place of a file that isn't on this Mac yet. */
export function FileArriving({ preview }: { preview: DrivePreview }) {
  if (useContext(DriveOffline))
    return <EmptyState icon={CloudOff}>This file isn’t on this Mac yet. It opens when you’re online.</EmptyState>;
  const { received = 0, bytes } = preview;
  return (
    <div className="flex h-full items-center justify-center px-6 pb-12">
      <div className="flex w-72 flex-col gap-2">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-fg1">Downloading</span>
          <span className="text-fg3 tabular-nums">
            {driveSize(received)} of {driveSize(bytes)}
          </span>
        </div>
        <ProgressBar value={(received / bytes) * 100} aria-label="Downloaded" />
      </div>
    </div>
  );
}

export function DriveEnded({ name }: { name: string }) {
  return (
    <EmptyState icon={Lock} title={`You no longer have access to ${name}`} role="status">
      Its files stay in Finder on this Mac.
    </EmptyState>
  );
}
