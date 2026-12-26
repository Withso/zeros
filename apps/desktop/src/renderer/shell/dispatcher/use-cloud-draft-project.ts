import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createComposerDraftKey, createComposerDrafts } from "../../state/create-composer-drafts";

/**
 * The project whose text stands in Create's box can be removed elsewhere. Create then opens another one, and the
 * words in the box have to go along: nobody can open the removed project any more to get at them.
 *
 * `holds` is that project for as long as its words can't move: the list isn't really read yet (an older copy or a
 * failed read says nothing about what is gone), or there is no other project to take them.
 */
export function useCloudDraftProject({ owner, opens, listed, listRead, remembered, route }: {
  /** Null outside the cloud side. A move never leaves this owner. */
  owner: string | null;
  opens: string | null;
  listed: ReadonlySet<string> | null;
  listRead: boolean;
  /** The project last shown here before Create opened, unless Create was opened for a certain one. */
  remembered: string | null;
  route: string | null;
}) {
  const shown = useRef<{ owner: string; project: string; route: string | null } | null>(null);
  const left = useRef<string | null>(null);
  const [refocus, setRefocus] = useState(false), [, again] = useState(0);
  const last = shown.current?.owner === owner ? shown.current : null;
  const before = !owner ? null : !last ? remembered : route === null || route === last.route ? last.project : null;
  const from = owner && before && before !== opens && before !== left.current && listed && !listed.has(before)
    ? createComposerDraftKey({ owner, placement: "cloud", project: before }) : null;
  const holds = from && createComposerDrafts.get(from) ? before : null;
  const to = holds && listRead && opens ? createComposerDraftKey({ owner: owner!, placement: "cloud", project: opens }) : null;
  useLayoutEffect(() => {
    if (!from || !to) return;
    const writing = !!document.activeElement?.closest("[data-dispatcher-composer] .ProseMirror");
    if (createComposerDrafts.moveInto(from, to)) {
      createComposerDrafts.flush();
      setRefocus(writing);
    } else left.current = before;
    again(count => count + 1);
  }, [from, to, before]);
  return {
    holds,
    /** The words moved while somebody was typing them. */
    refocus,
    focused: useCallback(() => setRefocus(false), []),
    /** What the box shows now. */
    show: (project: string | null) => { if (owner && project) shown.current = { owner, project, route }; },
    /** The person chose another project, or brought words along from This Mac: those show. */
    leave: (project = before) => { left.current = project; },
  };
}
