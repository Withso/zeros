import { useRef, useState, type ComponentProps } from "react";
import { Link, Pencil } from "lucide-react";
import { parseWorkspaceDisplayName } from "@zeros/protocol/workspace-display-name";
import { useInlineNameField } from "../../shared/lib/use-inline-name-field";
import { IconButton, Input, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";

export function WorkspaceTitle({ title, onRename, onCopyLink }: {
  title: string;
  onRename?: (name: string) => Promise<void>;
  onCopyLink?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  if (onRename && editing) return (
    <WorkspaceNameInput title={title} onRename={onRename} onDone={() => setEditing(false)} className="mb-3" />
  );
  if (!onRename && !onCopyLink) return <p className="text-fg1 mb-3 truncate text-xs leading-4.5 font-medium">{title}</p>;
  return (
    <div className="mb-3 flex min-h-5 min-w-0 items-center gap-1">
      <p className="text-fg1 min-w-0 flex-1 truncate text-xs leading-4.5 font-medium">{title}</p>
      {onRename && <Tooltip label="Rename workspace"><IconButton size="inline" label="Rename workspace" onClick={() => setEditing(true)}><Pencil /></IconButton></Tooltip>}
      {onCopyLink && <Tooltip label="Copy link"><IconButton size="inline" label="Copy link" onClick={onCopyLink}><Link /></IconButton></Tooltip>}
    </div>
  );
}

/** The inline workspace name field the details card and the sidebar row share:
 * one set of name checks and errors. Enter or blur commits, Escape cancels;
 * `onDone` runs once editing ends either way. */
export function WorkspaceNameInput({ title, onRename, onDone, className, ...props }: {
  title: string;
  onRename: (name: string) => Promise<void>;
  onDone: () => void;
  className?: string;
} & Pick<ComponentProps<"input">, "onContextMenu" | "onFocus">) {
  const [value, setValue] = useState(title);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const reject = (description: string) => toast.error("Couldn't rename workspace", { description });

  function commit(raw: string) {
    if (pending.current) return;
    const current = title.normalize("NFC");
    if (!raw || raw.normalize("NFC") === current) {
      onDone();
      return;
    }
    const parsed = parseWorkspaceDisplayName(raw);
    if ("error" in parsed) {
      reject(parsed.error);
      onDone();
      return;
    }
    const next = parsed.title;
    if (next === current) {
      onDone();
      return;
    }
    pending.current = true;
    setBusy(true);
    void onRename(next).catch((error: unknown) => {
      toast.error("Couldn't rename workspace", { description: error instanceof Error ? error.message : "Try again." });
    }).finally(() => {
      pending.current = false;
      setBusy(false);
      onDone();
    });
  }

  const field = useInlineNameField({ commit, cancel: onDone, reject });
  return (
    <Input autoFocus appearance="inline" size="inline" className={className} aria-label="Workspace name" value={value} disabled={busy}
      {...props}
      {...field}
      onChange={event => setValue(event.target.value)} />
  );
}
