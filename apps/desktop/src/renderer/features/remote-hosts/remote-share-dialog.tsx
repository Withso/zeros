import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { isRemoteUnavailableError, isRemoteUnsupported, REMOTE_UNSUPPORTED_MESSAGE, RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { Button } from "../../shared/ui/primitives/button";
import { Checkbox } from "../../shared/ui/primitives/checkbox";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { RadioGroup, RadioGroupItem } from "../../shared/ui/primitives/radio-group";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { personName, sameNames } from "../settings/machine-people-model";
import { useMachineOrganizations, useOrganizationMembers } from "../settings/machine-people-store";
import { refusalText } from "./remote-chat-words";

type Visibility = NonNullable<RemoteWorkspaceAccess["sharing"]>["visibility"];
type Choice = { visibility: Visibility; accounts: readonly string[] };

const choiceOf = ({ sharing }: RemoteWorkspaceAccess): Choice => ({ visibility: sharing!.visibility, accounts: sharing!.sharedWith.map(person => person.accountId) });
const same = (one: Choice, other: Choice) => one.visibility === other.visibility && [...one.accounts].sort().join() === [...other.accounts].sort().join();
const refusal = (error: unknown) => error instanceof RemoteRefusedError ? error.reason : undefined;
const OFFLINE = new Set(["offline", "not-connected"]);
const failure = (error: unknown) => isRemoteUnsupported(error) ? REMOTE_UNSUPPORTED_MESSAGE
  : isRemoteUnavailableError(error) || OFFLINE.has(refusal(error) ?? "") ? "Connect to that computer first."
    : refusal(error) === "uncertain" ? "No answer came back. The change may have been saved." : refusalText(refusal(error));

/** Who may open one workspace on another computer, for its owner. */
export function RemoteShareDialog({ workspaceKey, name, machine, onClose }: { workspaceKey: string; name: string; machine: string; onClose(): void }) {
  const [access, setAccess] = useState<RemoteWorkspaceAccess | null>(null), [choice, setChoice] = useState<Choice | null>(null);
  const [saving, setSaving] = useState(false), [unread, setUnread] = useState<string | null>(null);
  const current = useRef(true);
  useEffect(() => { current.current = true; return () => { current.current = false; }; }, []);

  /** The person's own choice stays through a reload, so they can check it against what changed. */
  const load = useCallback(async () => {
    const bridge = activeRemoteHostBridge();
    if (!bridge) throw new RemoteRefusedError("not-connected");
    const next = await bridge.sharing(workspaceKey);
    if (!current.current) return null;
    setAccess(next);
    const known = new Set(next.candidates!.people.map(person => person.accountId));
    setChoice(chosen => chosen ? { ...chosen, accounts: chosen.accounts.filter(id => known.has(id)) } : choiceOf(next));
    return next;
  }, [workspaceKey]);
  const read = useCallback(() => {
    setUnread(null);
    void load().catch(error => { if (current.current) setUnread(failure(error)); });
  }, [load]);
  useEffect(read, [read]);

  const hostId = parseRemoteWorkspaceKey(workspaceKey)?.hostId ?? "";
  const members = useOrganizationMembers(useMachineOrganizations(true)?.get(hostId) ?? null, true);
  const people = access?.candidates?.people ?? [], twins = sameNames(people);

  const save = async () => {
    if (!access || !choice) return;
    const wanted = { visibility: choice.visibility, accounts: choice.visibility === "shared" ? choice.accounts : [] };
    setSaving(true);
    try {
      await activeRemoteHostBridge()!.share(workspaceKey, { ...wanted, expectedRevision: access.sharing!.revision });
      onClose();
    } catch (error) {
      let now: RemoteWorkspaceAccess | null = null, reread: unknown;
      try { now = await load(); } catch (reason) { reread = reason; }
      if (!current.current) return;
      // An answer can be lost, also of an earlier Save this one repeats. What the computer has now decides.
      if (now && same(choiceOf(now), wanted)) return onClose();
      if (refusal(reread) === "owner-required") {
        toast.error(failure(reread));
        return onClose();
      }
      toast.error(now && refusal(error) === "uncertain" ? refusalText(undefined) : failure(error));
    }
    if (current.current) setSaving(false);
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Share {name}</DialogTitle>
          <DialogDescription>Choose who can open this workspace on {machine}.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {!access && unread && <MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" size="compact" onClick={read}>Retry</Button>}>{unread}</MessageRow>}
          {!access && !unread && (
            <div aria-busy="true" aria-label="Who can open this workspace" className="flex flex-col gap-3">
              {["w-16", "w-24", "w-32"].map(width => <div key={width} className="flex h-4.5 items-center"><SkeletonLine className={width} /></div>)}
            </div>
          )}
          {access && choice && (
            <RadioGroup value={choice.visibility} disabled={saving} aria-label="Who can open this workspace"
              onValueChange={value => setChoice({ ...choice, visibility: value as Visibility })}>
              <RadioGroupItem value="private" label="Only me" />
              <RadioGroupItem value="shared" label="Chosen people" disabled={saving || !people.length}>
                {choice.visibility === "shared" && (
                  <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
                    {people.map(({ accountId, name: person }) => {
                      const email = members?.get(accountId)?.email, chosen = choice.accounts.includes(accountId);
                      return (
                        // Nothing else would say which of two people with one name this is.
                        <Checkbox key={accountId} label={personName(person)} hint={email} checked={chosen} disabled={saving || (twins.has(accountId) && !email && !chosen)}
                          onChange={() => setChoice({ ...choice, accounts: chosen ? choice.accounts.filter(id => id !== accountId) : [...choice.accounts, accountId] })} />
                      );
                    })}
                  </div>
                )}
              </RadioGroupItem>
              <RadioGroupItem value="project" label={`Everyone in ${access.candidates!.project}`} />
            </RadioGroup>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!access || !choice || (choice.visibility === "shared" && !choice.accounts.length)} onClick={() => void save()}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
