import { useId } from "react";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { Switch } from "../../shared/ui/primitives/switch";
import { formatBytes } from "./local-storage-format";
import { SettingsGroup, SettingsRow } from "./settings-ui";

type OfflineRule = { enabled: boolean; onChange(enabled: boolean): void; busy?: boolean };

export function OrganizationOfflineChats({ enabled, onChange, busy }: OfflineRule) {
  const id = useId();
  return (
    <SettingsGroup title="Machines">
      <SettingsRow label="Offline chats" htmlFor={id} hint="Members may save this organization's machine chats on their devices.">
        <Switch id={id} checked={enabled} onCheckedChange={onChange} disabled={busy} />
      </SettingsRow>
    </SettingsGroup>
  );
}

export function OfflineChatsGroup({ enabled, onChange, busy, saved, prohibited = [] }: OfflineRule & {
  saved?: { count: number; bytes: number; onClear(): void };
  /** Machines whose organization doesn't let their chats be saved. */
  prohibited?: readonly { pairing: string; name: string }[];
}) {
  const id = useId();
  return (
    <SettingsGroup title="Offline chats">
      <SettingsRow label="Save chats for offline reading" htmlFor={id} hint="Encrypted on this Mac. Chats on your machines only.">
        <Switch id={id} checked={enabled} onCheckedChange={onChange} disabled={busy} />
      </SettingsRow>
      {saved && saved.count > 0 && (
        <SettingsRow label="Saved chats" hint={`${saved.count} ${saved.count === 1 ? "chat" : "chats"} · ${formatBytes(saved.bytes)}`}>
          <Button variant="ghost" disabled={busy} onClick={() => saved.onClear()}>Clear</Button>
        </SettingsRow>
      )}
      {prohibited.map(machine => (
        <SettingsRow key={machine.pairing} label={<bdi>{machine.name}</bdi>} hint="Its organization doesn't allow saving chats." />
      ))}
    </SettingsGroup>
  );
}

export function StopSavingChats({ count, onAnswer }: { count: number; onAnswer(stop: boolean): void }) {
  return (
    <Dialog open onOpenChange={open => { if (!open) onAnswer(false); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Stop saving chats?</DialogTitle>
          <DialogDescription>This deletes the {count === 1 ? "chat" : `${count} chats`} saved on this Mac. The chats on your machines stay.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onAnswer(false)}>Cancel</Button>
          <Button variant="destructive" onClick={() => onAnswer(true)}>Delete</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function MachinePermissionDialog({ request, onAnswer }: {
  request: { kind: "untracked" } | { kind: "terminal"; device: string };
  onAnswer(allow: boolean): void;
}) {
  return (
    <Dialog open onOpenChange={open => { if (!open) onAnswer(false); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{request.kind === "terminal" ? "Allow a full terminal?" : "Show untracked files?"}</DialogTitle>
          <DialogDescription>
            {request.kind === "terminal"
              ? <><bdi>{request.device}</bdi> could run any command as you, use the network and read every file on this Mac. Its agents could do the same without asking.</>
              : "Paired devices see only files Git tracks. Untracked files can hold passwords and keys, such as .env."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onAnswer(false)}>
            {request.kind === "terminal" ? "Keep limited" : "Keep hidden"}
          </Button>
          <Button variant="primary" onClick={() => onAnswer(true)}>
            {request.kind === "terminal" ? "Allow full terminal" : "Show"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
