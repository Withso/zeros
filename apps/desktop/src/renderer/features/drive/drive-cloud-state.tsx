import { createContext, useContext } from "react";
import { ArrowUpRight, ChevronDown, File, Lock, WifiOff } from "lucide-react";
import type { DriveFile, DrivePreview, DriveShareTarget } from "../../platform/drive";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { Button } from "../../shared/ui/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { ProgressBar } from "../../shared/ui/primitives/progress-bar";
import { useMyUserId } from "../../platform/team-sharing-state";
import { useOrganizationRoster } from "../../state/organization-roster";
import { driveSize, writerName } from "./drive-model";

export const DriveOffline = createContext(false);
/** The organization the open drive lies in. The Mac's own have none. */
export const DriveOrganization = createContext<string | undefined>(undefined);

/** Names whoever wrote something: "You", a member, or the agent and whose it was. */
export function useWriters() {
  const organization = useContext(DriveOrganization);
  const roster = useOrganizationRoster(organization, !!organization);
  const me = useMyUserId();
  const member = (person: string) =>
    roster ? (roster.find(({ id }) => id === person)?.name ?? "Former member") : "A teammate";
  return {
    name: ({ who, person }: Writer) => (who === "person" && person && person !== me ? member(person) : writerName(who)),
    agentOf: ({ who, person }: Writer) =>
      who === "person" || who === "app" || !person ? null : `For ${person === me ? "you" : member(person)}`,
  };
}
export type Writer = Pick<DriveFile, "who" | "person">;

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
      Storage is full. New <span className="@max-lg/drive-file:hidden">and large </span>files stay on this Mac.
      {upgrade ? null : (
        <>
          {" "}
          Delete files or ask an owner<span className="@max-lg/drive-file:hidden"> to upgrade</span>.
        </>
      )}
    </MessageRow>
  );
}

const oneOrganization = (targets: DriveShareTarget[]) =>
  targets.every(({ organization }) => organization === targets[0]!.organization) ? targets[0]!.organization : null;
export const shareLabel = (targets: DriveShareTarget[]) =>
  oneOrganization(targets) ? `Share with ${targets[0]!.organization}` : "Share files";

/** Asked once for each project. With several that fit, the menu under "Share" is the choice. */
export function ShareRow({
  targets,
  onShare,
  onKeep,
}: {
  targets: DriveShareTarget[];
  onShare: (target: DriveShareTarget) => void;
  onKeep: () => void;
}) {
  const [first] = targets;
  return (
    <MessageRow
      bar
      data-drive-share=""
      actions={
        <>
          {targets.length === 1 ? (
            <Button variant="ghost" size="compact" onClick={() => onShare(first!)}>
              Share
            </Button>
          ) : (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="compact">
                  Share
                  <ChevronDown aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {targets.map((target) => (
                  <DropdownMenuItem key={target.id} onSelect={() => onShare(target)}>
                    {target.name}
                    <span className="text-fg3 ml-auto pl-6">{target.organization}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button variant="ghost" size="compact" onClick={onKeep}>
            Keep separate
          </Button>
        </>
      }
    >
      Share this project’s files with {oneOrganization(targets) ?? "an organization"}?
      <span className="text-fg3 @max-lg/drive-file:hidden"> Everybody there will see them.</span>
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
    return <EmptyState icon={File}>This file isn’t on this Mac yet. It opens when you’re online.</EmptyState>;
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
