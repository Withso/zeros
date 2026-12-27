import { useActivePage, useWorkspaceDispatch } from "../../state/store";
import { useActiveWorkspace } from "../../state/use-active-workspace";
import { workspaceIsReadOnly } from "../../state/workspace-history";
import { PaletteDialog } from "../../shared/ui/primitives/palette-dialog";
import { commandPaletteIdentity, usePaletteIdentity } from "../command-palette-controller";
import { usePaletteFocus } from "../palette-focus";
import { openWorkspaceFile } from "../workbench/open-workspace-file";
import { FileSearchPopup } from "./file-search-popup";
import { textSearchObstacle } from "./text-search-obstacle";
import type { FileSearchRequest } from "./use-file-search-request";

/** ⇧⌘F: every line in the files of the open workspace that holds what is typed. */
export function FileSearch({ request, onDismiss, revealWorkbench }: {
  request: FileSearchRequest;
  onDismiss: () => void;
  revealWorkbench: () => void;
}) {
  const identity = usePaletteIdentity();
  const dispatch = useWorkspaceDispatch();
  const page = useActivePage();
  const { workspace, folder, loading } = useActiveWorkspace();
  const focus = usePaletteFocus();
  const obstacle = page !== "workspace" || !workspace || !folder || loading || workspaceIsReadOnly(workspace)
    ? { title: "Open an available workspace to search its files." }
    : textSearchObstacle(folder);
  return (
    <PaletteDialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      title="Search text in files"
      description="Find every line in this workspace that holds a word. Use arrow keys to navigate and Enter to open."
      onCloseAutoFocus={focus.onCloseAutoFocus}
      // Room for a line of code. Denser than the command palette's glass, because these rows are read.
      className="bg-bg2/85 h-[min(76vh,600px)] max-w-190"
    >
      <FileSearchPopup
        key={JSON.stringify([identity, request.nonce])}
        folder={folder ?? ""}
        words={request.words}
        obstacle={obstacle}
        onOpen={(path, { line, column }) => {
          if (!folder || identity !== commandPaletteIdentity()) return;
          openWorkspaceFile(dispatch, folder, path, { line, column });
          revealWorkbench();
          focus.leave();
          onDismiss();
        }}
      />
    </PaletteDialog>
  );
}
