/** One frame's part of a change that went to several frames, by the versions
 * of its source. */
export interface DesignGroupedEdit { readonly frame: string; readonly before: string; readonly after: string }

const KEPT = 64;
const groups = new Map<string, readonly (readonly DesignGroupedEdit[])[]>();
const saving = new Map<string, Promise<void>>();

/** A change to layers in several frames is saved frame by frame. Undo and redo
 * take these saves as the one step a person made. */
export function rememberDesignEditGroup(workspaceId: string, saves: Promise<readonly DesignGroupedEdit[]>): void {
  const done = Promise.allSettled([saves, saving.get(workspaceId)]).then(([edits]) => {
    if (edits.status === "fulfilled" && edits.value.length > 1)
      groups.set(workspaceId, [edits.value, ...groups.get(workspaceId) ?? []].slice(0, KEPT));
    if (saving.get(workspaceId) === done) saving.delete(workspaceId);
  });
  saving.set(workspaceId, done);
}

/** An undo can come back before the save it took back has told its versions. */
export const designEditGroupsKnown = (workspaceId: string): Promise<void> | undefined => saving.get(workspaceId);

/** Whether a step that just changed `frame` is part of such a change, and
 * another frame still waits for the same step. */
export function designEditGroupGoesOn(workspaceId: string, direction: "undo" | "redo", frame: string,
  version: (frame: string) => string | undefined): boolean {
  const [from, to] = direction === "undo" ? ["after", "before"] as const : ["before", "after"] as const;
  const group = groups.get(workspaceId)?.find((edits) => edits.some((edit) => edit.frame === frame && edit[to] === version(frame)));
  return group?.some((edit) => edit.frame !== frame && edit[from] === version(edit.frame)) ?? false;
}

type Direction = "undo" | "redo";
interface Asked { readonly direction: Direction; wanted: number; done: number; running: number }

/** Presses of undo and redo, counted as a person counts them: what one change
 * saved in several frames goes together, also when the next press comes before
 * the first one is answered. */
export class DesignHistoryPresses {
  private asked: Asked | null = null;

  constructor(private readonly input: {
    /** Takes one saved step back or forward. Answers with the frame it changed. */
    step(direction: Direction): Promise<string | null>;
    goesOn(direction: Direction, frame: string): Promise<boolean>;
    /** A new edit waits, and one more step would take that one. */
    busy(): boolean;
  }) {}

  press(direction: Direction): void {
    if (this.asked?.direction !== direction) this.asked = { direction, wanted: 0, done: 0, running: 0 };
    this.asked.wanted++;
    void this.take(this.asked);
  }

  private async take(asked: Asked): Promise<void> {
    asked.running++;
    const frame = await this.input.step(asked.direction);
    if (!frame || !await this.input.goesOn(asked.direction, frame)) asked.done++;
    asked.running--;
    if (asked.running || this.asked !== asked) return;
    if (frame && asked.done < asked.wanted && !this.input.busy()) void this.take(asked);
    else this.asked = null;
  }
}
