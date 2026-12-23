import { Ellipsis, Link2 } from "lucide-react";
import { useSyncExternalStore } from "react";
import type { FileLinkStatus } from "../../platform/file-links";
import { getCloudWorkspaceDocuments, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { linkedTitle, linkedWorkspaceLabel, linkedWorkspaceName, linkStatus, notCopied, reasonText } from "./file-link-model";
import type { FileLinks } from "./use-file-links";

function useEnds(link: FileLinkStatus) {
  const docs = useSyncExternalStore(subscribeCloudWorkspaces, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments);
  const source = docs.find(doc => doc.id === link.source.workspaceId), destination = docs.find(doc => doc.id === link.destination.workspaceId);
  return { source, destination, names: { source: linkedWorkspaceName(source), destination: linkedWorkspaceName(destination) } };
}

/** A workspace's own links in its details, under the machines. */
export function LinkedFiles({ workspaceId, files, onShow }: { workspaceId: string; files: FileLinks; onShow(id: string): void }) {
  if (!files.links.length) return null;
  return (
    <section aria-label="Linked files" className="mt-3 flex flex-col gap-2">
      <h3 className="text-fg2 text-xs leading-4.5 font-medium">Linked files</h3>
      <ul className="flex flex-col gap-1.5">
        {files.links.map(link => <LinkRow key={link.id} link={link} outgoing={link.source.workspaceId === workspaceId} files={files} onShow={() => onShow(link.id)} />)}
      </ul>
    </section>
  );
}

function LinkRow({ link, outgoing, files, onShow }: { link: FileLinkStatus; outgoing: boolean; files: FileLinks; onShow(): void }) {
  const { source, destination, names } = useEnds(link), busy = files.busy === link.id;
  const label = outgoing ? `To ${linkedWorkspaceLabel(destination)}` : `From ${linkedWorkspaceLabel(source)}`;
  const status = linkStatus(link, names, !!destination && ["ready", "busy"].includes(destination.status));
  return (
    <li className="flex min-w-0 items-center gap-2">
      <Link2 size={14} strokeWidth={1.5} className="text-fg2 shrink-0" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-fg1 truncate text-xs leading-4.5">{label}</span>
        {status.files ? (
          <>
            <span className="text-fg3 text-xs leading-4.5 break-words">{linkedTitle(link)}</span>
            <Button variant="ghost" size="inline" className="text-fg2 -mx-px px-0" onClick={onShow}>{status.text}</Button>
          </>
        ) : (
          <span className="text-fg3 text-xs leading-4.5 break-words">
            {linkedTitle(link)}{" · "}<span className={link.state === "stopped" ? "text-fg2" : undefined}>{status.text}</span>
          </span>
        )}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="compact" label={`More actions for ${label}`} disabled={busy}><Ellipsis /></IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onShow}>Show files…</DropdownMenuItem>
          {link.state === "active" ? <DropdownMenuItem onSelect={() => files.pause(link)}>Pause</DropdownMenuItem>
            : <DropdownMenuItem onSelect={() => files.resume(link)}>Resume</DropdownMenuItem>}
          <DropdownMenuItem variant="destructive" onSelect={() => files.remove(link)}>Remove</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

const Path = ({ children }: { children: string }) => <span className="text-fg1 min-w-0 flex-1 font-mono text-xs leading-4.5 break-all">{children}</span>;

/** What a link copies and what it leaves, with why. */
export function LinkedFilesDialog({ link, files, onClose }: { link: FileLinkStatus; files: FileLinks; onClose(): void }) {
  const { source, destination, names } = useEnds(link), left = notCopied(link), busy = files.busy === link.id;
  const items = [...link.folders.map(({ path }) => ({ path, contents: { folders: [path] } })), ...link.files.map(({ path }) => ({ path, contents: { paths: [path] } }))];
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Linked files</DialogTitle>
          <DialogDescription>
            {`From ${linkedWorkspaceLabel(source)} to ${linkedWorkspaceLabel(destination)}.`}
            {link.folders.length > 0 && " Hidden files and files that may hold secrets stay out."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <ul aria-label="Linked files" className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
            {items.map(({ path, contents }) => (
              <li key={path} className="flex min-w-0 items-center gap-2">
                <Path>{path}</Path>
                <Button size="compact" variant="ghost" disabled={busy} aria-label={`Remove ${path}`} onClick={() => files.take(link, path, contents)}>Remove</Button>
              </li>
            ))}
          </ul>
          {left.length > 0 && (
            <section aria-label="Not copied" className="flex flex-col gap-2">
              <h3 className="text-fg2 text-xs leading-4.5 font-medium">Not copied</h3>
              <ul className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
                {left.map(({ path, reason }) => (
                  <li key={path} className="flex min-w-0 items-baseline gap-2">
                    <Path>{path}</Path>
                    <span className="text-fg3 shrink-0 text-xs leading-4.5">{reasonText(reason, names)}</span>
                  </li>
                ))}
              </ul>
              {left.some(file => file.reason === "conflict") && (
                <p className="text-fg3 text-xs leading-4.5">{`A file changed in ${names.destination} keeps its text. Delete it there to get this one again.`}</p>
              )}
            </section>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
