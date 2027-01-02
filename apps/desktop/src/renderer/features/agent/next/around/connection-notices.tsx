import { useRef, useState } from "react";
import { Unplug } from "lucide-react";
import { McpChatLogo } from "../../mcp-chat-logo";
import type { McpChatToast } from "../../mcp-chat-toasts-model";
import { InFrame, Notice } from "../look";

/** What a connection needs, in a few words, and the one thing that helps. */
export function connectionWords({ reason, serverName: name, source }: Pick<McpChatToast, "reason" | "serverName" | "source">): { title: string; more?: string; main?: string; failed?: string } {
  switch (reason) {
    case "sign-in-needed": return { title: `Sign in to ${name}`, main: "Sign in", failed: "Page didn’t open" };
    // Only in Cloud an agent waits for it, and then nothing goes on.
    case "sign-in-expired": return { title: `Sign in to ${name}`, ...(source === "cloud" ? { more: "The agent waits for it" } : {}), main: "Sign in", failed: "Page didn’t open" };
    case "key-rejected": return { title: `${name} didn’t accept its key`, main: "Change key" };
    case "failed": return { title: `${name} didn’t answer`, main: "Try again", failed: `${name} still doesn’t answer` };
    case "removed": return { title: `${name} was removed`, main: "Add back", failed: `${name} not added back` };
    case "account-changed": return { title: `${name} stopped`, more: "Back in a new chat" };
  }
}

/** Above the box, each with the connection's own sign: it needs the sign-in, not the agent. The agent goes on without it, so each can be closed. */
export function ConnectionNotices({ toasts, canAct, onAction, onDismiss }: {
  toasts: readonly McpChatToast[];
  canAct: (toast: McpChatToast) => boolean;
  /** Rejects with the reason when it didn't work. */
  onAction: (toast: McpChatToast) => Promise<void>;
  onDismiss: (toast: McpChatToast) => void;
}) {
  return <>{toasts.map((toast) => <ConnectionNotice key={toast.key} toast={toast} canAct={canAct(toast)} onAction={onAction} onDismiss={onDismiss} />)}</>;
}

function ConnectionNotice({ toast, canAct, onAction, onDismiss }: { toast: McpChatToast; canAct: boolean; onAction: (toast: McpChatToast) => Promise<void>; onDismiss: (toast: McpChatToast) => void }) {
  const [busy, setBusy] = useState(false), [why, setWhy] = useState<string | null>(null), running = useRef(false);
  const { title, more, main, failed } = connectionWords(toast), broke = why !== null;
  const press = async () => {
    if (running.current) return;
    running.current = true;
    setWhy(null);
    const turning = setTimeout(() => setBusy(true), 150);
    try { await onAction(toast); }
    catch (error) { setWhy(error instanceof Error && error.message ? error.message : "Try again."); }
    finally { clearTimeout(turning); running.current = false; setBusy(false); }
  };
  return (
    <InFrame id={`connection:${toast.key}`} rank="information" button={{ say: title, sign: Unplug }}>
      {() => (
        <Notice icon={broke ? undefined : <McpChatLogo name={toast.serverName} />} red={broke} title={broke ? failed ?? title : title} more={broke ? undefined : more} details={why ?? undefined}
          main={main && canAct ? { label: broke ? "Try again" : main, busy, onClick: () => void press() } : undefined} onClose={() => onDismiss(toast)} />
      )}
    </InFrame>
  );
}
