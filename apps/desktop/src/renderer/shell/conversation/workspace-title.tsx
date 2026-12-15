import { useRef, useState } from "react";
import { Link, Pencil } from "lucide-react";
import {
  hasUnsupportedWorkspaceNameCharacters,
  parseWorkspaceDisplayName,
  UNSUPPORTED_WORKSPACE_NAME,
} from "@zeros/protocol/workspace-display-name";
import { useImeEnterGuard } from "../../shared/lib/use-ime-enter-guard";
import { IconButton, Input, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";

export function WorkspaceTitle({ title, onRename, onCopyLink }: {
  title: string;
  onRename?: (name: string) => Promise<void>;
  onCopyLink?: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const { shouldIgnoreKeyDown, isComposing, ...imeEvents } = useImeEnterGuard();
  const reject = (description: string) => toast.error("Couldn't rename workspace", { description });

  function commit(raw: string) {
    if (!onRename || pending.current || isComposing()) return;
    const current = title.normalize("NFC");
    if (!raw || raw.normalize("NFC") === current) {
      setEditing(null);
      return;
    }
    const parsed = parseWorkspaceDisplayName(raw);
    if ("error" in parsed) {
      reject(parsed.error);
      setEditing(null);
      return;
    }
    const next = parsed.title;
    if (next === current) {
      setEditing(null);
      return;
    }
    pending.current = true;
    setBusy(true);
    void onRename(next).catch((error: unknown) => {
      toast.error("Couldn't rename workspace", { description: error instanceof Error ? error.message : "Try again." });
    }).finally(() => {
      pending.current = false;
      setBusy(false);
      setEditing(null);
    });
  }

  if (onRename && editing !== null) return (
    <Input autoFocus appearance="inline" size="inline" className="mb-3" aria-label="Workspace name" value={editing} disabled={busy}
      {...imeEvents}
      onChange={event => setEditing(event.target.value)}
      onBlur={event => commit(event.currentTarget.value)}
      onPaste={event => {
        // A single-line input strips pasted CR and LF before input fires.
        if (!hasUnsupportedWorkspaceNameCharacters(event.clipboardData.getData("text/plain"))) return;
        event.preventDefault();
        reject(UNSUPPORTED_WORKSPACE_NAME);
      }}
      onDrop={event => {
        if (!hasUnsupportedWorkspaceNameCharacters(event.dataTransfer.getData("text/plain"))) return;
        event.preventDefault();
        reject(UNSUPPORTED_WORKSPACE_NAME);
      }}
      onKeyDown={event => {
        if (shouldIgnoreKeyDown(event)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          commit(event.currentTarget.value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setEditing(null);
        }
      }} />
  );
  if (!onRename && !onCopyLink) return <p className="text-fg1 mb-3 truncate text-xs leading-4.5 font-medium">{title}</p>;
  return (
    <div className="mb-3 flex min-h-5 min-w-0 items-center gap-1">
      <p className="text-fg1 min-w-0 flex-1 truncate text-xs leading-4.5 font-medium">{title}</p>
      {onRename && <Tooltip label="Rename workspace"><IconButton size="inline" label="Rename workspace" onClick={() => setEditing(title)}><Pencil /></IconButton></Tooltip>}
      {onCopyLink && <Tooltip label="Copy link"><IconButton size="inline" label="Copy link" onClick={onCopyLink}><Link /></IconButton></Tooltip>}
    </div>
  );
}
