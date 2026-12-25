import type { DesignFrameGeometryWire } from "../../../platform/git";
import type { DesignSelectionTarget } from "../design-selected-targets";

/** One saved step of a change that went to several frames: `before` and
 * `after` are versions of the frame's source. A step that only moved frames has
 * no intent, like its receipt, and tells the place of the first one instead.
 * So does a step that added or removed a frame, which has no place without it. */
export interface DesignGroupedEdit { readonly frame: string; readonly intent?: string; readonly before: string; readonly after: string }
export const DESIGN_NO_PLACE = "";
export const designGroupedPlace = ({ x, y, w, h, z }: DesignFrameGeometryWire): string => [x, y, w, h, z].join(" ");

/** What is selected once all of it is taken back, and once it is there again. */
export type DesignGroupSelection = Readonly<Record<"undo" | "redo", readonly DesignSelectionTarget[]>>;
interface DesignEditGroup { readonly edits: readonly DesignGroupedEdit[]; readonly selection?: DesignGroupSelection }

const KEPT = 64;
const groups = new Map<string, readonly DesignEditGroup[]>();
const saving = new Map<string, Promise<void>>();

/** A change to several frames can take several saves. Undo and redo take them
 * as the one step a person made. */
export function rememberDesignEditGroup(workspaceId: string, saves: Promise<readonly DesignGroupedEdit[]>, selection?: Promise<DesignGroupSelection>): void {
  const done = Promise.allSettled([saves, selection, saving.get(workspaceId)]).then(([edits, selected]) => {
    if (edits.status === "fulfilled" && edits.value.length > 1)
      groups.set(workspaceId, [{ edits: edits.value, ...(selected.status === "fulfilled" && selected.value ? { selection: selected.value } : {}) }, ...groups.get(workspaceId) ?? []].slice(0, KEPT));
    if (saving.get(workspaceId) === done) saving.delete(workspaceId);
  });
  saving.set(workspaceId, done);
}

/** The changes asked for until now, once all of them are saved and noted. */
export const designEditGroupsKnown = (workspaceId: string): Promise<void> | undefined => saving.get(workspaceId);

/** The change that the step just taken back or forward is part of, and whether
 * another part of it still waits for the same step. A value can come back by
 * hand too, so the state alone doesn't tell: the receipt names the edit. */
export function designEditGroupStep(workspaceId: string, direction: "undo" | "redo", step: { frame: string; intent?: string },
  saved: (frame: string) => { version?: string; place: string } | undefined): { goesOn: boolean; selection?: readonly DesignSelectionTarget[] } | null {
  const [from, to] = direction === "undo" ? ["after", "before"] as const : ["before", "after"] as const;
  const intent = step.intent?.replace(/^(Undo|Redo): /, "");
  const state = (edit: DesignGroupedEdit) => {
    const now = saved(edit.frame);
    return edit.intent === undefined ? now?.place ?? DESIGN_NO_PLACE : now?.version;
  };
  const taken = (edit: DesignGroupedEdit) => edit.frame === step.frame && edit.intent === intent && edit[to] === state(edit);
  const group = groups.get(workspaceId)?.find(({ edits }) => edits.some(taken));
  return group ? { goesOn: group.edits.some((edit) => !taken(edit) && edit[from] === state(edit)), selection: group.selection?.[direction] } : null;
}
