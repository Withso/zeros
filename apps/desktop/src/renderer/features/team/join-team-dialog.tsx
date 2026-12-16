// ──────────────────────────────────────────────────────────
// Join team — the modal a zeros://invite deep link lands in.
//
// Rendered once at the settings-page level so it works in EVERY team
// state — crucially for a zero-team user (the Administration tabs are
// hidden then, so there'd be no panel to host the join box). Also
// reachable from the create dialog's "Have an invite link?".
//
// Accepts a full invite link or a bare token (parseInviteToken). On
// success: store refresh → engine resync → the "You joined" toast, whose
// Switch selects the organization; joining never switches by itself.
// ──────────────────────────────────────────────────────────

import React, { useEffect, useState } from "react";
import { Button, Input } from "../../shared/ui";
import {
  Dialog,
  DialogContent,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { controlPlane } from "./control-plane";
import { parseInviteToken } from "./invite-link";
import { announceOrganizationArrivals } from "./organization-arrivals";
import { requestTeamResync } from "./team-sync";
import { getTeamStoreState, refreshTeams } from "./team-store";
import { errorMessage } from "./team-panel";

export function JoinTeamDialog({
  open,
  initialToken,
  onOpenChange,
  onJoined,
}: {
  open: boolean;
  /** Pre-filled from a deep link; empty string = manual entry. */
  initialToken: string;
  onOpenChange: (open: boolean) => void;
  /** Fires AFTER the store refresh — safe to navigate to the team tabs. */
  onJoined?: () => void;
}) {
  const [draft, setDraft] = useState(initialToken);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Each open (or a newer deep link while already open) re-seeds the field.
  useEffect(() => {
    if (open) {
      setDraft(initialToken);
      setError(null);
      setBusy(false);
    }
  }, [open, initialToken]);

  const token = parseInviteToken(draft);

  const join = async () => {
    if (!token || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { team } = await controlPlane.acceptInvitation(token);
      const me = await refreshTeams();
      requestTeamResync();
      onOpenChange(false);
      // The refreshed snapshot announces a new organization; this covers one
      // this Mac had already seen.
      announceOrganizationArrivals(me?.user.id ?? getTeamStoreState().me?.user.id ?? "", [team]);
      onJoined?.();
    } catch (err) {
      // wrong_account / invalid_invite come back with exact, safe copy
      // (masked email; no existence oracle) — show inline, not a toast.
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent
        className="max-w-md"
        onSubmitShortcut={() => void join()}
        submitDisabled={!token || busy}
      >
        <DialogHeader>
          <DialogTitle>Join team</DialogTitle>
          <DialogDescription>
            You've been invited to join a team on Zeros.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-1.5">
            <Input
              autoFocus
              value={draft}
              disabled={busy}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
              }}
              placeholder="https://app.zeros.build/invite?token=…"
              aria-label="Invite link or code"
              spellCheck={false}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                // Handled here, so the dialog's ⌘↩ doesn't join twice.
                e.preventDefault();
                void join();
              }}
            />
            {draft.trim() && !token && (
              <p className="text-fg2 text-xs">
                That doesn't look like an invite link or code.
              </p>
            )}
            {error && <p className="text-red-text text-xs">{error}</p>}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Tooltip label="Join team" shortcut="⌘↩">
            <Button
              disabled={!token || busy}
              onClick={() => void join()}
              aria-keyshortcuts="Meta+Enter Control+Enter"
            >
              {busy ? "Joining…" : "Join"}
            </Button>
          </Tooltip>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
