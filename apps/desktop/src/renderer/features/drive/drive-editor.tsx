import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Code, Eye } from "lucide-react";
import { drive, type DriveFile, type DrivePreview } from "../../platform/drive";
import { IconButton, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { useShortcutText } from "../../state/shortcuts";
import { CodeEditor } from "../../shell/workbench/tabs/code-editor/code-editor";
import { useFileEditorPreferences } from "../../shell/workbench/tabs/code-editor/editor-preferences";
import { usePreviewHotkey } from "../../shell/workbench/tabs/use-preview-hotkey";
import { DriveDraft, pendingDraft } from "./drive-draft";
import { readSavedVersion, refreshDrive } from "./drive-data";

export function useDriveEditor(
  id: string,
  file: DriveFile,
  latest: DrivePreview | undefined,
  current: boolean,
  created: boolean,
  onSaved: (file: DriveFile) => void,
) {
  const [draft] = useState(
    () =>
      pendingDraft(file.fileId) ??
      new DriveDraft(file.fileId, async (input) => {
        const result = await drive.save({ id, ...input });
        if (!result.available) throw Error(result.message ?? "Couldn’t save this file.");
        if (result.beside) toast("Both edits were kept, with a second copy in " + result.beside + ".");
        refreshDrive();
        if (result.file.path !== input.path) toast("Saved as " + result.file.path + ".");
        return { ...(await readSavedVersion(result.file.versionId)), savedFile: result.file };
      }),
  );
  const { base, text, error } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const [source, setSource] = useState(() => created || !!pendingDraft(file.fileId));
  const preferences = useFileEditorPreferences();
  useLayoutEffect(() => {
    if (current && latest?.kind === "text" && latest.encoding !== "unknown") draft.receive(latest);
  }, [current, draft, latest]);
  useLayoutEffect(() => {
    if (!current) return;
    const events = ["blur", "pagehide", "beforeunload"];
    for (const event of events) window.addEventListener(event, draft.leave);
    return () => {
      for (const event of events) window.removeEventListener(event, draft.leave);
      draft.leave();
    };
  }, [draft, current]);
  const adopted = useRef<string>();
  useLayoutEffect(() => {
    const saved = base?.savedFile;
    if (!saved || saved.versionId === adopted.current || text !== base.content) return;
    adopted.current = saved.versionId;
    if (saved.fileId !== file.fileId || saved.path !== file.path) onSaved(saved);
  }, [base, text, file, onSaved]);
  const markdown = /\.(md|mdx|markdown)$/i.test(file.path);
  const active = current && !!base && (!latest || (latest.kind === "text" && latest.encoding !== "unknown") || !!error);
  const toggle = () => setSource((previous) => !previous);
  usePreviewHotkey(active && markdown, toggle);
  const keys = useShortcutText("toggle-file-preview");
  const label = source ? "Show preview" : "Show code";
  const button =
    active && markdown ? (
      <Tooltip label={label} shortcut={keys}>
        <IconButton size="compact" label={label} onClick={toggle}>
          {source ? <Eye /> : <Code />}
        </IconButton>
      </Tooltip>
    ) : null;
  const editor =
    active && (source || !markdown) ? (
      <div className="flex h-full min-h-0 flex-col">
        {error ? (
          <MessageRow tone="error" bar role="alert">
            {error} Your edits are kept. Press ⌘S to retry.
          </MessageRow>
        ) : null}
        <div className="min-h-0 flex-1">
          <CodeEditor
            liveUpdates
            ariaLabel={"Source of " + file.path}
            filePath={file.path}
            value={text}
            lineNumbers={preferences.lineNumbers}
            lineWrapping={preferences.wordWrap}
            keybindings={preferences.keybindings}
            onCreateView={(view) => {
              if (created || markdown) view.focus();
            }}
            onChange={draft.type}
            onSave={() => void draft.flush()}
          />
        </div>
      </div>
    ) : null;
  return { button, editor, preview: active && base ? { ...base, path: file.path, content: text } : latest };
}
