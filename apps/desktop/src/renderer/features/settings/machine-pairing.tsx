import { Copy } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import { RemotePairingError, type RemotePairRequest, type RemotePendingPairing } from "../../platform/bridge/remote-host-pairing";
import { copyToClipboardWithFallback } from "../../shared/lib/clipboard";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Textarea } from "../../shared/ui/primitives/textarea";
import { nativeInvoke } from "../../platform/runtime";
import { removingHere } from "../remote-hosts/access-notice";
import { machineName, OTHER as other } from "./machine-text";
import { dropMachine, machineAdded, useOwnMachines } from "./machine-people-store";
import { CHANNEL } from "../../config/release-channel";
import { useRemotePairing } from "../remote-hosts/use-remote-pairing";
import type { RemoteMachine } from "../remote-hosts/remote-workspaces-sync";

/**
 * A released app's lines also install Zeros there, or update it. Without `install.sh` nobody has the command yet. PowerShell has no
 * `&&`, and its installer says how it went in $LASTEXITCODE.
 */
const lines = (from: string, folder: string) => [
  { system: "Mac or Linux", command: `curl -fsSL ${from}/install.sh | sh && ~/${folder}/install/zeros setup` },
  { system: "Windows PowerShell", command: `irm ${from}/install.ps1 | iex; if (!$LASTEXITCODE) { & "$env:USERPROFILE\\${folder}\\install\\zeros" setup }` },
];
const released = { alpha: lines("https://raw.githubusercontent.com/Withso/zeros/main", ".local-zeros-alpha"), stable: lines("https://zeros.build", ".local-zeros"), dev: null }[CHANNEL];
const damaged = "This invitation isn’t valid. Copy it again from the other computer.";
const expired = "This invitation has expired. Run the command there again.";
const unavailable = "Couldn’t reach the other computer. Check that it’s online and try again.";
const named = z.strictObject({ name: z.string(), expiresAt: z.int().positive(), invitation: RelayInvitationSchema });

function parseInvitation(text: string) {
  try {
    if (text.length > 8192) return damaged;
    const value: unknown = JSON.parse(text);
    const wrapped = named.safeParse(value).data;
    const invitation = wrapped?.invitation ?? RelayInvitationSchema.safeParse(value).data;
    if (!invitation || invitation.mode !== "pair" || invitation.pass.scope !== "pairing") return damaged;
    if (Math.min(wrapped?.expiresAt ?? Infinity, invitation.pass.exp) <= Date.now()) return expired;
    const name = machineName(wrapped?.name ?? other);
    if (name.includes(invitation.secret)) return damaged;
    return { name, invitation };
  } catch { return damaged; }
}

function failure(reason: string) {
  switch (reason) {
    case "device-limit": return "This computer can’t add another device. Remove a device you no longer use, then try again.";
    case "invalid-invitation": return damaged;
    case "expired": return expired;
    case "already-paired": return "This machine is already on this Mac. To add it again, forget it first.";
    case "pairing-busy": case "pairing-pending": return "This machine is already being added.";
    case "approval-unknown": return "The connection ended before this Mac heard back. Open Add machine to continue.";
    case "not-authorized": return "Use the window where you started adding this machine.";
    default: return unavailable;
  }
}

/** For one of the person's own computers, which needs no line. */
function ownFailure(reason: string, name: string) {
  switch (reason) {
    case "adding-another": return `Another device is being added to ${name}. Try again in a few minutes.`;
    case "too-many-tries": case "too-many-codes": return "Too many tries. Wait ten minutes, or paste its line under Add machine.";
    case "not-seen": return `${name} wasn’t added. Try again, or paste its line under Add machine.`;
    case "expired": return `${name} wasn’t added within ten minutes. Try again.`;
    case "refused": case "cancelled": case "wrong-code": return `${name} refused this Mac. Run the command there and try again.`;
    case "approval-unknown": return "The connection ended before this Mac heard back. Try again to continue.";
    case "device-limit": case "already-paired": case "pairing-busy": case "pairing-pending": case "not-authorized": return failure(reason);
    default: return `Couldn’t reach ${name}. Check that it’s online and try again.`;
  }
}

const REFUSED: ReadonlySet<string> = new Set(["refused", "cancelled", "wrong-code"]);

type Attempt = { name: string; id?: string };
type Close = { onClose(): void };

/** `machine`: one of the person's own that Zeros lists. It gives its invitation by itself. */
export function AddMachine({ machine, onClose }: Close & { machine?: { machineId: string; hostId: string; name: string } }) {
  const { client, snapshot } = useRemotePairing();
  const { own } = useOwnMachines(true);
  const field = useRef<HTMLTextAreaElement>(null);
  const active = useRef<Attempt | null>(null);
  const answered = useRef<string | null>(null);
  const open = useRef(true);
  const [attempt, setAttempt] = useState<Attempt>();
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<RemotePendingPairing>();
  const [problem, setProblem] = useState<string>();
  const [filled, setFilled] = useState(false);
  /** What programs on the added computer may use from now on. */
  const [added, setAdded] = useState<{ hostId: string; projects: string[] }>();
  /** Typed over there, or said Yes, and its list isn't here yet. */
  const [settling, setSettling] = useState<{ code: string } | "yes" | null>(null);
  const last = useRef<{ code: string } | "yes" | null>(null);
  const [pressed, setPressed] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const progress = snapshot.pairings.find(p => p.pairingId === attempt?.id)?.progress;
  const code = progress?.step === "confirm-code" || progress?.step === "waiting" ? progress.code : null, typed = code ?? (settling === "yes" ? null : settling), list = useId();
  const confirming = progress?.step === "confirm-connected" ? progress : null, asking = !!confirming || settling === "yes";
  const { machineId, hostId } = machine ?? {}, ownName = machine && machineName(machine.name);
  const name = ownName ?? attempt?.name ?? (pending && machineName(pending.name));

  const fail = useCallback((reason: string) => {
    if (ownName) setProblem(ownFailure(reason, ownName));
    else toast.error(failure(reason));
  }, [ownName]);
  const send = useCallback((label: string, request: RemotePairRequest) => {
    if (!client) return;
    const run: Attempt = { name: label };
    active.current = run;
    setAttempt(run);
    setPending(undefined);
    setProblem(undefined);
    setPressed(false);
    void client.pair(request).then(id => {
      if (active.current !== run) {
        void client.cancel(id).catch(() => {});
        return;
      }
      const next = { name: label, id };
      active.current = next;
      setAttempt(next);
    }, error => {
      if (active.current !== run) return;
      active.current = null;
      setAttempt(undefined);
      fail(error instanceof RemotePairingError ? error.reason : "");
    });
  }, [client, fail]);
  /** What an end of the app left open comes first. */
  const begin = useCallback(async (live: () => boolean) => {
    if (!client) return fail("");
    try { await client.refresh(); } catch (error) {
      if (live()) fail(error instanceof RemotePairingError ? error.reason : "");
      return;
    }
    if (!live()) return;
    const left = client.snapshot().pending.find(row => "carrier" in row && row.carrier === "relay" && row.expiresAt > Date.now() && (!hostId || row.hostId === hostId));
    setPending(left);
    setReady(true);
    if (!left && machineId && ownName) send(ownName, { carrier: "relay", machineId });
  }, [client, fail, send, machineId, hostId, ownName]);


  useEffect(() => {
    let live = open.current = true;
    void begin(() => live);
    if (!client) return;
    return () => {
      live = open.current = false;
      const id = active.current?.id;
      active.current = null;
      if (id) void client.cancel(id).catch(() => {});
    };
  }, [client, begin]);

  useEffect(() => { if (confirming) content.current?.focus(); }, [confirming]);

  useEffect(() => {
    if (!client || !attempt?.id || !progress || active.current !== attempt) return;
    const id = attempt.id;
    if (progress.step === "approved" || progress.step === "failed") {
      active.current = null;
      client.dismiss(id);
      if (progress.step === "approved") {
        const { hostId } = progress.host;
        machineAdded();
        setSettling(last.current);
        // Its list comes once it connected. Nothing of it counts before the person has seen it here.
        void nativeInvoke<string[]>("remote_hosts_github", { action: "added", hostId }).catch(() => []).then(projects => {
          if (!open.current) return;
          if (projects.length) setAdded({ hostId, projects });
          else onClose();
        });
      } else {
        setAttempt(undefined);
        // It stays in sight where the next invitation goes.
        if (!ownName && REFUSED.has(progress.reason)) setProblem(`${attempt.name} refused this Mac. Run the command there again.`);
        else fail(progress.reason);
      }
    } else if (progress.step === "waiting") last.current = progress.code;
    else if (progress.step === "confirm-connected") last.current = "yes";
    else if (progress.step === "confirm-code" && answered.current !== id) {
      answered.current = id;
      last.current = progress.code;
      void client.answer(id, true).catch(() => {
        if (active.current !== attempt) return;
        active.current = null;
        void client.cancel(id).catch(() => {});
        setAttempt(undefined);
        fail("");
      });
    }
  }, [client, attempt, progress, onClose, ownName, fail]);

  useEffect(() => {
    const deadline = code?.expiresAt ?? confirming?.expiresAt ?? pending?.expiresAt;
    if (!deadline) return;
    const timer = setTimeout(() => {
      const id = active.current?.id;
      if (id) void client?.cancel(id).catch(() => {});
      active.current = null;
      setAttempt(undefined);
      setPending(undefined);
      fail("expired");
    }, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [client, code?.expiresAt, confirming?.expiresAt, pending?.expiresAt, fail]);

  useEffect(() => {
    if (added) void nativeInvoke("remote_hosts_github", { action: "shown", hostId: added.hostId }).catch(() => undefined);
  }, [added]);

  const cancel = () => {
    if (field.current) field.current.value = "";
    if (pending && !active.current) void client?.abandon(pending.alias).catch(() => toast.error("Couldn’t cancel this pairing."));
    onClose();
  };
  const start = () => {
    if (!client || active.current) return;
    if (pending) return send(ownName ?? machineName(pending.name), { carrier: "relay", resume: pending.alias });
    if (machine) {
      setProblem(undefined);
      return void begin(() => !active.current && !!content.current);
    }
    if (!ready) return;
    if (!field.current) return;
    const parsed = parseInvitation(field.current.value);
    field.current.value = "";
    setFilled(false);
    if (typeof parsed === "string") return setProblem(parsed);
    const { invitation } = parsed, listed = own.find(({ hostId }) => hostId === invitation.hostId);
    const label = listed ? machineName(listed.name) : parsed.name;
    send(label, { carrier: "relay", source: "copied-text", label, invitation });
  };
  /** One's own computer hasn't given a code yet, and nothing here is the person's turn but that computer. */
  const waiting = !!machine && !typed && !asking && !problem && !pending;
  const disabled = !!attempt || (machine ? !pending && !problem : !ready || (!pending && !filled));
  const press = (yes: boolean) => {
    const id = active.current?.id;
    if (!client || !id) return;
    setPressed(true);
    void client.answer(id, yes).catch(() => setPressed(false));
  };
  // Zeros doesn't know which system the other computer has.
  const line = (released ?? [{ system: "", command: machine ? "zeros setup" : "zeros host invite" }]).map(({ system, command }) => (
    <div key={system} className="flex flex-col gap-1">
      {system && <span className="text-fg3 text-xs">{system}</span>}
      <div className="bg-bg2 flex items-start justify-between gap-2 rounded-md py-1 pr-1 pl-3">
        <code className="text-fg1 min-w-0 py-1 font-code text-xs break-all">{command}</code>
        <IconButton size="compact" label={system ? `Copy command for ${system}` : "Copy command"} onClick={() => void copyToClipboardWithFallback(command)
          .then(ok => ok ? toast.success("Copied") : toast.error("Could not copy"))}><Copy /></IconButton>
      </div>
    </div>
  ));
  if (added) return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-md" onSubmitShortcut={onClose} aria-describedby={list}>
        <DialogHeader><DialogTitle><bdi>{name}</bdi> is added</DialogTitle></DialogHeader>
        <DialogBody>
          <ul id={list} className="text-fg2 m-0 flex max-h-56 list-none flex-col gap-1.5 overflow-y-auto p-0 text-xs">
            {added.projects.map(project => <li key={project} className="break-words">Uses <bdi className="text-fg1">{project}</bdi> on GitHub as you</li>)}
          </ul>
        </DialogBody>
        <DialogFooter><Button variant="primary" onClick={onClose}>Done</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
  return (
    <Dialog open onOpenChange={open => { if (!open) cancel(); }}>
      <DialogContent ref={content} className="max-w-md" onSubmitShortcut={start} submitDisabled={disabled}>
        <DialogHeader>
          <DialogTitle>{typed ? <>Type this code on <bdi>{name}</bdi></> : asking ? <>Does <bdi>{name}</bdi> say “Connected”?</>
            : machine ? <>Add <bdi>{name}</bdi></> : "Add machine"}</DialogTitle>
          <DialogDescription>
            {typed ? "It asks for the code before this Mac gets access." : asking ? "Press Yes only if you see it there. Otherwise another computer took the code."
              : pending ? <>Continue adding <bdi>{name}</bdi>?</> : !machine ? "Run this on the other computer, then paste what it shows."
                : problem ? <span role="alert">{problem}</span> : progress?.step === "run-setup" ? <>Run this on <bdi>{name}</bdi>. The code to type there then shows here.</>
                  : <>The code to type on <bdi>{name}</bdi> shows here.</>}
          </DialogDescription>
        </DialogHeader>
        {(typed || waiting || !machine && !asking && !pending) && (
          <DialogBody>
            {typed ? (
              <div className="bg-bg2 text-fg1 flex h-16 items-center justify-center rounded-lg font-mono text-lg font-medium">
                {typed.code.slice(0, 3)}&nbsp;{typed.code.slice(3)}
              </div>
            ) : waiting ? (
              progress?.step === "run-setup" ? line : <div className="bg-bg2 h-16 rounded-lg" aria-busy="true" />
            ) : (
              <>
                {line}
                <Textarea ref={field} aria-label="Invitation" placeholder={problem ?? "Paste the invitation"}
                  aria-invalid={problem ? true : undefined} aria-description={problem} rows={3} disabled={!ready || !!attempt}
                  autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="off"
                  onInput={event => { setFilled(!!event.currentTarget.value.trim()); setProblem(undefined); }} />
                <p className="text-fg3 text-xs">It works once, for ten minutes. Too late, or the window is closed? Run the command again to get a new one.</p>
              </>
            )}
          </DialogBody>
        )}
        <DialogFooter>
          {(typed || waiting) && <span role="status" className="text-fg3 mr-auto self-center text-xs">Waiting for <bdi>{name}</bdi>…</span>}
          {asking ? <>
            <Button key="no" variant="secondary" disabled={pressed} onClick={() => press(false)}>No</Button>
            <Button key="yes" variant="primary" disabled={pressed} onClick={() => press(true)}>Yes</Button>
          </> : <>
            <Button key="cancel" variant="secondary" onClick={cancel}>Cancel</Button>
            {!typed && !waiting && <Button key="go" variant="primary" disabled={disabled} loading={!!attempt} onClick={start}>{machine && problem ? "Try again" : "Continue"}</Button>}
          </>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ForgetMachine({ machine, onClose }: Close & { machine: RemoteMachine }) {
  const { client } = useRemotePairing();
  const [busy, setBusy] = useState(false);
  const name = machineName(machine.name);
  const forget = async () => {
    if (!client || busy) return;
    setBusy(true);
    try {
      await client.forget(machine.hostId, machine.pairing);
      onClose();
    } catch {
      setBusy(false);
      toast.error("Couldn’t forget this machine.");
    }
  };
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Forget <bdi>{name}</bdi>?</DialogTitle>
          <DialogDescription>This Mac loses access and deletes its saved chats. Workspaces stay on <bdi>{name}</bdi>.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="destructive" disabled={!client || busy} onClick={() => void forget()}>Forget</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RemoveDevice({ name: given, description, remove, onClose }: Close & { name: string; description: string; remove(): Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove <bdi>{machineName(given)}</bdi>?</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={() => {
            setBusy(true);
            void remove().then(removed => removed ? onClose() : setBusy(false));
          }}>Remove</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** For all the person's devices. `paired`: this Mac's own pairing with it, which ends too. */
export function RemoveMachine({ machineId, name: given, paired, onClose }: Close & { machineId: string; name: string; paired?: RemoteMachine }) {
  const { client } = useRemotePairing();
  const [busy, setBusy] = useState(false);
  const name = machineName(given);
  const remove = () => removingHere(paired?.hostId, async () => {
    if (busy) return;
    setBusy(true);
    if (!await nativeInvoke<boolean>("remote_hosts_remove_machine", { machineId }).catch(() => false)) {
      setBusy(false);
      toast.error("Couldn’t remove this machine.");
      return;
    }
    dropMachine(machineId);
    if (paired) await client?.forget(paired.hostId, paired.pairing).catch(() => undefined);
    toast.success(`${name} was removed.`);
    onClose();
  });
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove <bdi>{name}</bdi> from your account?</DialogTitle>
          <DialogDescription>All your devices lose access and delete their saved chats. Workspaces stay on <bdi>{name}</bdi>. You can add it again later.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>Remove</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
