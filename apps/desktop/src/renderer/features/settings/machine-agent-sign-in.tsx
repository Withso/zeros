import { useEffect, useMemo, useRef, useState } from "react";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import type { RemoteAgentSignInLink, RemoteAgentSignInOutcome } from "@zeros/protocol/remote-agents";
import type { HostAgentRow } from "@zeros/protocol/remote-host-agents";
import { shellOpenUrl } from "../../platform/app";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import type { TerminalAgent } from "../../platform/bridge/remote-host-agents";
import { isRemoteUnavailableError, RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { CopyableCode } from "./copyable-code";
import { InlineLoginTerminal } from "./inline-login-terminal";

const POLL_MS = 1_000;
const wait = () => new Promise(resolve => setTimeout(resolve, POLL_MS));
/** The computer goes on with a sign-in while nobody can reach it. */
const lost = (error: unknown) => isRemoteUnavailableError(error) || (error instanceof RemoteRefusedError && ["not-connected", "host-changed", "no-answer"].includes(error.reason));

export type SignInEnd = { outcome: RemoteAgentSignInOutcome } | { error: unknown };
type SignIn = { hostId: string; provider: HostAgentRow["provider"]; onEnd(end: SignInEnd): void };

/** Signs an agent in on someone's own computer. Closing it cancels there. `onEnd` hears how it ended by itself, `onClose` that it was closed. */
export function MachineAgentSignIn({ hostId, row, computer, onEnd, onClose }: { hostId: string; row: HostAgentRow; computer: string; onEnd: SignIn["onEnd"]; onClose(): void }) {
  const { provider, ways } = row, link = ways.includes("link"), done = useRef(onEnd);
  done.current = onEnd;
  const signIn = useMemo<SignIn>(() => ({ hostId, provider, onEnd: end => done.current(end) }), [hostId, provider]);
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent size={link ? "md" : "lg"} onEscapeKeyDown={event => {
        // Escape typed in the terminal belongs to the sign-in there, and in its find bar to the bar.
        if (event.target instanceof Element && event.target.closest(".xterm, [data-find-bar]")) event.preventDefault();
      }}>
        <DialogHeader>
          <DialogTitle>Sign in to {AGENT_PROVIDERS[provider].name} on {computer}</DialogTitle>
          <DialogDescription>Agents on {computer} use this sign-in.</DialogDescription>
        </DialogHeader>
        {link ? <LinkSignIn {...signIn} computer={computer} onClose={onClose} />
          : <DialogBody><TerminalSignIn {...signIn} provider={provider as TerminalAgent} before={row.lastSignIn?.at} onClose={onClose} /></DialogBody>}
      </DialogContent>
    </Dialog>
  );
}

function LinkSignIn({ hostId, provider, computer, onEnd, onClose }: SignIn & { computer: string; onClose(): void }) {
  const [link, setLink] = useState<RemoteAgentSignInLink | null>(null);
  useEffect(() => {
    let live = true, running: string | null = null;
    const agents = activeRemoteHostBridge()?.hostAgents;
    const cancel = (signInId: string) => void agents?.cancel(hostId, { signInId }).catch(() => undefined);
    const run = async () => {
      if (!agents) return onEnd({ error: null });
      const signInId = await agents.startLink(hostId, provider as "codex" | "cursor");
      if (!live) return cancel(signInId);
      running = signInId;
      while (live) {
        const now = await agents.linkState(hostId, signInId).catch(error => { if (!lost(error)) throw error; return null; });
        if (!live) return;
        if (now?.state === "waiting") setLink(now.link);
        if (now?.state === "ended") {
          running = null;
          return onEnd({ outcome: now.outcome ?? "signed-out" });
        }
        await wait();
      }
    };
    run().catch(error => { if (live) onEnd({ error }); });
    return () => {
      live = false;
      if (running) cancel(running);
    };
  }, [hostId, provider, onEnd]);
  const code = link && "code" in link ? link.code : null, coded = provider === "codex", site = coded ? "ChatGPT" : "Cursor";
  return (
    <>
      <DialogBody aria-busy={!link}>
        <p className="text-fg2 m-0 text-xs">{coded ? "Enter this code in ChatGPT." : "Continue with your Cursor account in your browser."}</p>
        {code ? <CopyableCode value={code} /> : coded && <SkeletonLine className="h-8 w-full" />}
        <p className="text-fg2 m-0 text-xs">Only continue if you started this sign-in on {computer}.</p>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!link} onClick={() => {
          if (code) void navigator.clipboard.writeText(code).catch(() => toast.error("Could not copy code"));
          void shellOpenUrl(link!.url).catch(() => toast.error(`Could not open ${site}`));
        }}>{coded ? "Copy code and open ChatGPT" : "Open Cursor"}</Button>
      </DialogFooter>
    </>
  );
}

/** `before`: when the last sign-in there ended, by that computer's clock. */
function TerminalSignIn({ hostId, provider, before, onEnd, onClose }: Omit<SignIn, "provider"> & { provider: TerminalAgent; before?: number; onClose(): void }) {
  const [remote] = useState(() => activeRemoteHostBridge()?.terminals.signIn(hostId, provider, error => onEnd({ error })));
  useEffect(() => { if (!remote) onEnd({ error: null }); }, [remote, onEnd]);
  if (!remote) return null;
  return (
    <InlineLoginTerminal ownerId={provider} binary={provider} args={["auth", "login"]} remote={remote} onClose={onClose}
      onExit={() => { onClose(); void outcomeOf(hostId, provider, before).then(outcome => { if (outcome) onEnd({ outcome }); }); }} />
  );
}

/** What the computer found once its terminal had ended: a program can't say so itself. Null: nobody can tell from here. */
async function outcomeOf(hostId: string, provider: TerminalAgent, before: number | undefined): Promise<RemoteAgentSignInOutcome | null> {
  for (let tries = 0; tries < 30; tries++, await wait()) {
    const list = await activeRemoteHostBridge()?.hostAgents.list(hostId).catch(() => undefined);
    const row = typeof list === "object" ? list.agents.find(agent => agent.provider === provider) : undefined;
    if (!row || row.signingIn) continue;
    if (row.lastSignIn && row.lastSignIn.at !== before) return row.lastSignIn.outcome;
    return row.signIn === "signed-in" || row.signIn === "configured" ? "signed-in" : "signed-out";
  }
  return null;
}
