import { useEffect } from "react";
import { isFreshRead, type useRecoveringRead } from "../../state/use-recovering-read";
import { Button } from "../../shared/ui";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { SettingsGroup } from "./settings-ui";

/** What one list can say about a project it doesn't have. */
export interface ProjectListRead {
  /** Read just now, so a project it lacks is gone. */
  fresh: boolean;
  failed: boolean;
  reading: boolean;
  /** Neither under way nor about to be tried again. */
  idle: boolean;
  refresh: () => void;
}

export function projectListRead(read: ReturnType<typeof useRecoveringRead>, maxAgeMs: number): ProjectListRead {
  const reading = read.loading || read.refreshing;
  return { fresh: isFreshRead(read, maxAgeMs), failed: !!read.error, reading, idle: !reading && !read.readError, refresh: read.refresh };
}

/** `page` is a project's page to open that no list has, or null. `lists` are all that could; null until the owner is known. */
export function useMissingProject(page: string | null, lists: readonly ProjectListRead[] | null, onGone: () => void) {
  const state = page === null ? null
    : !lists ? "loading"
    : lists.every(list => list.fresh) ? "gone"
    : lists.some(list => list.failed) ? "failed" : "loading";
  const unasked = state === "loading" && !!lists?.some(list => list.idle && !list.fresh);
  const refresh = useLatestCallback(() => { for (const list of lists ?? []) if (!list.fresh) list.refresh(); });
  const leave = useLatestCallback(onGone);
  useEffect(() => { if (state === "gone") leave(); }, [state, page, leave]);
  // An open page doesn't read an aging list again by itself.
  useEffect(() => { if (unasked) refresh(); }, [unasked, page, refresh]);
  return { state, retry: refresh, retrying: state === "failed" && !!lists?.some(list => list.reading) };
}

export function MissingProject({ failed, retrying, onRetry }: { failed: boolean; retrying: boolean; onRetry: () => void }) {
  if (failed)
    return (
      <SettingsGroup aria-label="Project">
        <MessageRow tone="error" role="alert" flush actions={
          // Not disabled while it reads: that would drop the keyboard's place.
          <Button variant="ghost" aria-busy={retrying || undefined} onClick={() => { if (!retrying) onRetry(); }}>Retry</Button>
        }>Couldn’t load the project</MessageRow>
      </SettingsGroup>
    );
  return (
    <div role="status" aria-busy="true" aria-label="Project" className="flex flex-col gap-8">
      <div className="flex h-11 flex-col justify-around"><SkeletonLine className="w-32" /><SkeletonLine className="w-48" /></div>
      <SettingsGroup>
        {["w-40", "w-32", "w-40"].map((width, index) => <div key={index} className="flex min-h-13 items-center"><SkeletonLine className={width} /></div>)}
      </SettingsGroup>
    </div>
  );
}
