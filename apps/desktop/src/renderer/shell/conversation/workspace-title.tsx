import { useRef, useState } from "react";
import { Pencil } from "lucide-react";
import {
  hasUnsupportedWorkspaceNameCharacters,
  UNSUPPORTED_WORKSPACE_NAME,
  WORKSPACE_NAME_LIMIT,
} from "../../../../shared/workspace-display-name";
import { IconButton, Input, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";

export function WorkspaceTitle({ title, onRename }: {
  title: string;
  onRename?: (name: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const composing = useRef(false);
  const compositionEnter = useRef<number | null>(null);
  const rejectCharacters = () => toast.error("Couldn't rename workspace", { description: UNSUPPORTED_WORKSPACE_NAME });

  function commit(raw: string) {
    if (!onRename || pending.current || composing.current) return;
    if (hasUnsupportedWorkspaceNameCharacters(raw)) {
      rejectCharacters();
      setEditing(null);
      return;
    }
    const next = raw.trim();
    if (!next || next === title) {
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
    <Input autoFocus className="mb-3" aria-label="Workspace name" value={editing} maxLength={WORKSPACE_NAME_LIMIT} disabled={busy}
      onChange={event => setEditing(event.target.value)}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onBlur={event => commit(event.currentTarget.value)}
      onPaste={event => {
        // A single-line input strips pasted CR and LF before input fires.
        if (!hasUnsupportedWorkspaceNameCharacters(event.clipboardData.getData("text/plain"))) return;
        event.preventDefault();
        rejectCharacters();
      }}
      onDrop={event => {
        if (!hasUnsupportedWorkspaceNameCharacters(event.dataTransfer.getData("text/plain"))) return;
        event.preventDefault();
        rejectCharacters();
      }}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
          if (event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter") {
            compositionEnter.current = event.timeStamp;
          }
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          // Chromium can replay the same physical Return after compositionend on macOS.
          if (compositionEnter.current === event.timeStamp) return;
          commit(event.currentTarget.value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setEditing(null);
        }
      }} />
  );
  if (!onRename) return <p className="text-fg1 mb-3 truncate text-xs leading-4.5 font-medium">{title}</p>;
  return (
    <div className="mb-3 flex min-w-0 items-center gap-1">
      <p className="text-fg1 min-w-0 flex-1 truncate text-xs leading-4.5 font-medium">{title}</p>
      <Tooltip label="Rename workspace"><IconButton size="compact" label="Rename workspace" onClick={() => setEditing(title)}><Pencil /></IconButton></Tooltip>
    </div>
  );
}
