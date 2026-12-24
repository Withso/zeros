import { useCallback, useEffect, useRef, useState } from "react";
import { listFileLinks, pauseFileLink, removeFileLink, resumeFileLink, takeFromFileLink, type FileLinkContents, type FileLinkStatus } from "../../platform/file-links";
import { toast } from "../../shared/ui/primitives/elements";
import { linkedContents } from "./file-link-model";

const READ_MS = 15_000;

/** The person's links that touch one workspace, read while its details are open. The last confirmed list stays. */
export function useFileLinks(workspaceId: string | null, active: boolean) {
  const [held, setHeld] = useState<{ key: string; links: readonly FileLinkStatus[] } | null>(null);
  const [busy, setBusy] = useState<string>();
  /** Counts what was asked for, so a slower, older answer doesn't undo a newer one. */
  const asked = useRef(0);
  const read = useCallback(async (key: string) => {
    const mine = ++asked.current, links = await listFileLinks();
    if (mine === asked.current) setHeld({ key, links: (links ?? []).filter(link => link.source.workspaceId === key || link.destination.workspaceId === key) });
    return links !== null;
  }, []);
  useEffect(() => {
    if (!active || !workspaceId) return;
    const reads = asked;
    let live = true, timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => void read(workspaceId).catch(() => true).then(has => { if (live && has) timer = setTimeout(next, READ_MS); });
    next();
    return () => { live = false; reads.current++; clearTimeout(timer); };
  }, [active, workspaceId, read]);
  const act = (id: string, action: () => Promise<unknown>, failed: string, done?: string) => {
    if (!workspaceId || busy) return;
    setBusy(id);
    void action().then(() => { if (done) toast.success(done); }, () => { toast.error(failed); })
      .then(() => read(workspaceId)).catch(() => {}).finally(() => setBusy(undefined));
  };
  const remove = (link: FileLinkStatus) => act(link.id, () => removeFileLink(link.id), "Couldn’t remove this link.", "Link removed. The files stay.");
  return {
    links: held && held.key === workspaceId ? held.links : [], read: !!held && held.key === workspaceId, busy,
    pause: (link: FileLinkStatus) => act(link.id, () => pauseFileLink(link.id), "Couldn’t pause this link."),
    resume: (link: FileLinkStatus) => act(link.id, () => resumeFileLink(link.id), "Couldn’t resume this link."),
    remove,
    /** A link holds at least one file or folder, so its last one takes it along. */
    take: (link: FileLinkStatus, path: string, contents: FileLinkContents) => linkedContents(link).length === 1 ? remove(link)
      : act(link.id, () => takeFromFileLink(link.id, contents), `Couldn’t remove ${path}.`),
  };
}
export type FileLinks = ReturnType<typeof useFileLinks>;
