import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { cloudCreatePending, useCloudCreatePending } from "../../state/cloud-create-requests";
import { createComposerDraftKey, createComposerDrafts } from "../../state/create-composer-drafts";

/** A project of one repository keeps that repository's draft; one of several has its own. */
export const cloudDraftProjectOf = ({ id, repositories }: { id: string; repositories: readonly { repository: string }[] }): string =>
  repositories.length > 1 ? `project:${id}` : repositories[0]!.repository.toLowerCase();

/**
 * The project whose text stands in Create's box can be removed elsewhere. Create then opens another one, and the
 * words in the box have to go along: nobody can open the removed project any more to get at them.
 *
 * `holds` is that project for as long as its words can't move: the list isn't really read yet (an older copy or a
 * failed read says nothing about what is gone), there is no other project to take them, or their workspace is
 * being created.
 */
export function useCloudDraftProject({ owner, opens, offered, unread, listRead, busy, remembered, route }: {
  /** Null outside the cloud side. A move never leaves this owner. */
  owner: string | null;
  opens: string | null;
  /** What the project menu lists, also from an older copy. */
  offered: ReadonlySet<string> | null;
  /** No list came yet, or only a part of it. */
  unread: boolean;
  listRead: boolean;
  busy: boolean;
  /** The project last shown here before Create opened, unless Create was opened for a certain one. */
  remembered: string | null;
  route: string | null;
}) {
  const shown = useRef<{ owner: string; project: string; route: string | null } | null>(null);
  const left = useRef<string | null>(null);
  const [refocus, setRefocus] = useState(false), [, again] = useState(0);
  const last = shown.current?.owner === owner ? shown.current : null;
  const before = !owner ? null : !last ? remembered : route === null || route === last.route ? last.project : null;
  const from = owner && before && before !== opens && before !== left.current && !unread && offered && !offered.has(before)
    ? createComposerDraftKey({ owner, placement: "cloud", project: before }) : null;
  const holds = from && createComposerDrafts.get(from) ? before : null;
  const sent = useCloudCreatePending(from);
  const to = holds && listRead && opens && !busy && !sent ? createComposerDraftKey({ owner: owner!, placement: "cloud", project: opens }) : null;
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
    show: (project: string | null) => {
      if (!owner || !project) return;
      shown.current = { owner, project, route };
      if (left.current === project) left.current = null;
    },
    /** Words came along from This Mac: they show, whatever was shown here before. */
    brought: (to: { owner: string; project: string | null }, instead: string | null) => {
      shown.current = to.project ? { owner: to.owner, project: to.project, route: null } : null;
      left.current = to.project ? null : instead;
    },
    /** The person chooses another project. Words of one that the menu doesn't list go along: there is no way back to
     * it. Without a list a project of several repositories stays in the box, so its words do too. */
    choose: (project: string) => {
      if (!owner || busy || !before || before === project || before === left.current || !offered || offered.has(before) || (unread && before.startsWith("project:"))) return;
      const written = createComposerDraftKey({ owner, placement: "cloud", project: before });
      if (cloudCreatePending(written)) return;
      if (createComposerDrafts.moveInto(written, createComposerDraftKey({ owner, placement: "cloud", project })))
        createComposerDrafts.flush();
      else left.current = before;
    },
  };
}
