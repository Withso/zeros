/** One frame's part of a change that went to several frames, by the versions
 * of its source. */
export interface DesignGroupedEdit { readonly frame: string; readonly before: string; readonly after: string }

const KEPT = 64;
const groups = new Map<string, readonly (readonly DesignGroupedEdit[])[]>();

/** A change to layers in several frames is saved frame by frame. Undo and redo
 * take these saves as the one step a person made. */
export function rememberDesignEditGroup(workspaceId: string, edits: readonly DesignGroupedEdit[]): void {
  if (edits.length > 1) groups.set(workspaceId, [edits, ...groups.get(workspaceId) ?? []].slice(0, KEPT));
}

/** Whether a step that just changed `frame` is part of such a change, and
 * another frame still waits for the same step. */
export function designEditGroupGoesOn(workspaceId: string, direction: "undo" | "redo", frame: string,
  version: (frame: string) => string | undefined): boolean {
  const [from, to] = direction === "undo" ? ["after", "before"] as const : ["before", "after"] as const;
  const group = groups.get(workspaceId)?.find((edits) => edits.some((edit) => edit.frame === frame && edit[to] === version(frame)));
  return group?.some((edit) => edit.frame !== frame && edit[from] === version(edit.frame)) ?? false;
}
