import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ControlPlaneError } from "../../features/team/control-plane";
import { addToFileLink, createFileLink, listFileLinks, resumeFileLink } from "../../platform/file-links";
import { closeLinkFiles, readLinkFiles, subscribeLinkFiles, type LinkFilesRequest } from "../../platform/link-files-signal";
import { useMyUserId } from "../../platform/team-sharing-state";
import { getCloudWorkspaceDocuments, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { Field } from "../../shared/ui/primitives/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { fileLinkTargets, linkBetween, linkedWorkspaceLabel, linkedWorkspaceName, linkThatWrites, type FileLinkTarget } from "./file-link-model";

/** One dialog for the app, opened from a file's menu. */
export function LinkFilesDialogHost() {
  const request = useSyncExternalStore(subscribeLinkFiles, readLinkFiles, readLinkFiles);
  return request && <LinkFilesDialog key={`${request.source.workspaceId}/${request.source.repository?.folder ?? ""}/${request.path}`} request={request} />;
}

/** Added to the link the two workspaces have, or the first one between them. */
async function link({ source, path, folder }: LinkFilesRequest, target: FileLinkTarget) {
  const contents = folder ? { folders: [path] } : { paths: [path] }, held = linkBetween(await listFileLinks() ?? [], source, target.end);
  if (!held) return createFileLink(source, target.end, contents);
  if (held.state === "stopped") await resumeFileLink(held.id);
  return addToFileLink(held.id, contents);
}

async function refusal(error: unknown, { path }: LinkFilesRequest, target: FileLinkTarget): Promise<string> {
  const code = error instanceof ControlPlaneError ? error.code : "";
  if (code === "file_link_limit") return "You have 20 links, the most you can have. Remove one first.";
  if (code !== "file_link_destination_in_use") return `Couldn’t link ${path}.`;
  const writer = linkThatWrites(await listFileLinks().catch(() => null) ?? [], target.end, path);
  return `${linkedWorkspaceName(target.doc)} already gets ${path} from ${linkedWorkspaceName(getCloudWorkspaceDocuments().find(doc => doc.id === writer?.source.workspaceId))}.`;
}

function LinkFilesDialog({ request }: { request: LinkFilesRequest }) {
  const docs = useSyncExternalStore(subscribeCloudWorkspaces, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments), me = useMyUserId();
  const targets = useMemo(() => fileLinkTargets(docs, me, request), [docs, me, request]);
  const [picked, setPicked] = useState<string>(), [refused, setRefused] = useState<string>(), [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const target = targets.find(target => target.doc.id === picked) ?? (targets.length === 1 ? targets[0] : undefined);
  const submit = async () => {
    if (!target || sending.current) return;
    sending.current = true; setBusy(true); setRefused(undefined);
    try {
      const { state } = await link(request, target), linked = `Linked to ${linkedWorkspaceName(target.doc)}`;
      closeLinkFiles();
      toast.success(state === "paused" ? `${linked}. The link is paused.` : linked);
    } catch (error) {
      setRefused(await refusal(error, request, target));
    } finally { sending.current = false; setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) closeLinkFiles(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="break-words">{`Link ${request.path}`}</DialogTitle>
          <DialogDescription>
            Zeros copies changes there about once a minute while both run. A file changed there keeps its text.
            {request.folder && " Hidden files and files that may hold secrets stay out."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Field label="Workspace" error={refused}>
            <Select value={target?.doc.id ?? ""} onValueChange={id => { setPicked(id); setRefused(undefined); }} disabled={busy}>
              <SelectTrigger aria-label="Workspace"><SelectValue placeholder="Choose a workspace" /></SelectTrigger>
              <SelectContent>
                {targets.map(({ doc }) => <SelectItem key={doc.id} value={doc.id}>{linkedWorkspaceLabel(doc)}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={closeLinkFiles}>Cancel</Button>
          <Button variant="primary" disabled={!target} loading={busy} onClick={() => void submit()}>Link</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
