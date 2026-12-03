import { useEffect } from "react";
import type { EditorView } from "@codemirror/view";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import {
  loadWorkspaceFileBlame,
  peekWorkspaceFileBlame,
  useWorkspaceFileBlameSnapshot,
  workspaceFileBlameKey,
  type WorkspaceFileBlameQuery,
} from "../../../workspace-file-data-cache";
import {
  alignBlame,
  editorBlame,
  gitLineCount,
  setEditorBlame,
} from "./git-blame-gutter";

/** Reads one file's blame for its visible source editor and hands it to the
 *  editor's blame gutter. Mounted only while Git blame is on, after the editor
 *  it annotates, so the gutter is configured before its first blame arrives. */
export function EditorGitBlame({
  query,
  view,
  content,
  active,
  refreshKey,
}: {
  query: WorkspaceFileBlameQuery;
  view: EditorView | null;
  /** The saved file the blame describes. */
  content: string;
  active: boolean;
  refreshKey: number;
}) {
  const blame = useWorkspaceFileBlameSnapshot(query).data;
  const key = workspaceFileBlameKey(query);
  useEffect(() => {
    if (!active) return;
    // A failed refresh keeps the confirmed blame. With none to show (the
    // runtime is unreachable, or predates blame), say so once per file.
    void loadWorkspaceFileBlame(query, { maxAgeMs: 15_000 }).catch(() => {
      if (!peekWorkspaceFileBlame(query))
        toast.error("Couldn't load Git blame", { id: `git-blame:${key}` });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is the query's identity
  }, [active, key, refreshKey]);
  useEffect(() => {
    if (!view || !blame || view.state.field(editorBlame, false) === undefined) return;
    // After a save the blame and the file read settle separately. One from
    // another save would shift every line below the edit, so wait for the pair.
    if (blame.ranges.length && blame.lines !== gitLineCount(content)) return;
    view.dispatch({
      effects: setEditorBlame.of(
        alignBlame(blame, view.state.toText(content), view.state.doc),
      ),
    });
  }, [view, blame, content]);
  return null;
}
