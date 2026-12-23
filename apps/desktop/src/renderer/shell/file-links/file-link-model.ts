import { FileLinkNameSchema, type FileLinkSkip } from "@zeros/protocol/cloud-v2-file-links";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspace-contract";
import type { FileLinkEnd, FileLinkStatus } from "../../platform/file-links";
import type { LinkFilesRequest } from "../../platform/link-files-signal";
import { cloudWorkspaceDocumentTitle, UNTITLED_WORKSPACE_TITLE, workspaceNumberName } from "../../shared/lib/workspace-name";

type Repository = { name: string; id?: string; repository?: FileLinkEnd["repository"] };
/** A workspace's repositories as a link names them: one of several by its place, an only one not at all. */
function repositoriesOf(doc: CloudWorkspaceDocument): Repository[] {
  const { root, repositories } = doc;
  if (!root || !repositories) return [{ name: `${doc.repository.owner}/${doc.repository.name}`.toLowerCase(), id: doc.github?.repositoryId }];
  return repositories.flatMap((entry, position): Repository[] => {
    const id = entry.github?.repositoryId, folder = entry.checkoutPath.startsWith(`${root}/`) ? entry.checkoutPath.slice(root.length + 1) : "";
    return id && folder && !folder.includes("/") ? [{ name: entry.repository.toLowerCase(), id, repository: { position, repositoryId: id, folder } }] : [];
  });
}
const sameRepository = (a: Repository, b: Repository) => a.id && b.id ? a.id === b.id : a.name === b.name;
/** Their own, not one that the team may write in, not archived, on a server with file links. */
const linkable = (doc: CloudWorkspaceDocument, me: string) => doc.capabilities.fileLinks === 1 && doc.ownerUserId === me && !doc.sharing?.teamWriting &&
  !["archived", "deleting", "deleted"].includes(doc.status);

export interface FileLinkTarget { doc: CloudWorkspaceDocument; end: FileLinkEnd }
/** Where a file or folder can be linked to: the person's other workspaces with the same repository. */
export function fileLinkTargets(docs: readonly CloudWorkspaceDocument[], me: string | null, { source }: Pick<LinkFilesRequest, "source">): FileLinkTarget[] {
  const doc = docs.find(doc => doc.id === source.workspaceId);
  if (!me || !doc || !linkable(doc, me)) return [];
  const from = repositoriesOf(doc).find(entry => entry.repository?.folder === source.repository?.folder);
  if (!from) return [];
  return docs.flatMap((other): FileLinkTarget[] => {
    if (other.id === doc.id || other.organizationId !== doc.organizationId || !linkable(other, me)) return [];
    const to = repositoriesOf(other).find(entry => sameRepository(entry, from));
    return to ? [{ doc: other, end: { workspaceId: other.id, ...(to.repository ? { repository: to.repository } : {}) } }] : [];
  }).sort((a, b) => (b.doc.number ?? 0) - (a.doc.number ?? 0));
}

/** What a file's menu asks for, or null for one that no link copies. `folder`: a repository's, in a workspace of several. */
export function linkFilesRequest(doc: CloudWorkspaceDocument | undefined, folder: string, path: string, isFolder: boolean): LinkFilesRequest | null {
  if (!doc) return null;
  let name = path.replace(/\/+$/, ""), inside = folder;
  const repositories = repositoriesOf(doc), several = !!doc.root && !!doc.repositories;
  if (several && !inside) [inside, name] = [name.split("/")[0]!, name.split("/").slice(1).join("/")];
  const entry = repositories.find(entry => (entry.repository?.folder ?? "") === inside);
  if (!entry || !FileLinkNameSchema.safeParse(name).success) return null;
  return { source: { workspaceId: doc.id, ...(entry.repository ? { repository: entry.repository } : {}) }, path: name, folder: isFolder };
}

/** `w-9`, as every label of it. */
export const linkedWorkspaceName = (doc: CloudWorkspaceDocument | undefined) => doc ? workspaceNumberName(doc) ?? doc.name : "another workspace";
/** `w-9 · Fix export`, or `w-9` before it has a title. */
export function linkedWorkspaceLabel(doc: CloudWorkspaceDocument | undefined): string {
  const name = linkedWorkspaceName(doc), title = doc && cloudWorkspaceDocumentTitle(doc);
  return !title || title === UNTITLED_WORKSPACE_TITLE || title === name ? name : `${name} · ${title}`;
}

export interface LinkNames { source: string; destination: string }
const several = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
export const linkedContents = (link: FileLinkStatus) => [...link.folders.map(folder => folder.path), ...link.files.map(file => file.path)];
/** "src/api and 2 more". */
export function linkedTitle(link: FileLinkStatus): string {
  const [first = "", ...more] = linkedContents(link);
  return more.length ? `${first} and ${more.length} more` : first;
}

export interface NotCopied { path: string; reason: FileLinkSkip }
export const notCopied = (link: FileLinkStatus): NotCopied[] => [...link.folders, ...link.files, ...link.skipped]
  .flatMap(({ path, reason }) => reason ? [{ path, reason }] : []);
export const reasonText = (reason: FileLinkSkip, { source, destination }: LinkNames): string => ({
  conflict: `Changed in ${destination}`, missing: `Not in ${source}`, not_text: "Not a text file", too_large: "Over 2 MB", symbolic_link: "Symbolic link",
  unsupported_file: "Not a regular file", name: "Name not allowed", too_many_files: "More than 500 files",
})[reason];

/** `files`: the words count files, so they open the list of them. */
export function linkStatus(link: FileLinkStatus, names: LinkNames, destinationRuns: boolean): { text: string; files?: true } {
  const end = (role: "source" | "destination" | null) => role ? names[role] : null;
  if (link.state === "stopped") {
    const stopped = end(link.stop?.end ?? null);
    return { text: stopped && link.stop?.code === "access_changed" ? `Stopped. You no longer have access to ${stopped}.`
      : stopped && link.stop?.code === "repository_changed" ? `Stopped. ${stopped} has another repository now.` : "Stopped" };
  }
  if (link.state === "paused") return { text: "Paused" };
  const waitsFor = end(link.waitingEnd), both = `${names.source} and ${names.destination}`;
  switch (link.waiting) {
    case "waiting_source": return { text: `Waiting for ${destinationRuns ? names.source : both}` };
    case "waiting_destination": return { text: `Waiting for ${names.destination}` };
    case "git_busy": return { text: `Waiting for Git in ${waitsFor ?? both}` };
    case "worker_unsupported": return { text: waitsFor ? `${waitsFor} can’t link files yet. It can after its next start.` : `Waiting for ${both}` };
    case "worker_error": return { text: `Waiting for ${waitsFor ?? both}` };
  }
  const left = notCopied(link), changed = left.filter(file => file.reason === "conflict").length;
  if (changed) return { text: `${several(changed, "file")} changed in ${names.destination}`, files: true };
  const folders = link.folders.filter(folder => folder.reason).length, files = left.length - folders;
  if (left.length) return { text: `${[files && several(files, "file"), folders && several(folders, "folder")].filter(Boolean).join(" and ")} not copied`, files: true };
  const copying = !link.lastPassAt || link.folders.some(folder => folder.pending) || link.files.some(file => file.status !== "confirmed");
  return { text: copying ? "Copying" : "Up to date" };
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
const sameEnd = (end: FileLinkStatus["source"], other: FileLinkEnd) => end.workspaceId === other.workspaceId && (end.repository?.position ?? -1) === (other.repository?.position ?? -1);
export const linkBetween = (links: readonly FileLinkStatus[], source: FileLinkEnd, destination: FileLinkEnd) =>
  links.find(link => sameEnd(link.source, source) && sameEnd(link.destination, destination));
/** The link that already brings this path to that workspace. */
export const linkThatWrites = (links: readonly FileLinkStatus[], destination: FileLinkEnd, path: string) =>
  links.find(link => link.state !== "stopped" && sameEnd(link.destination, destination) && linkedContents(link).some(held => inside(path, held) || inside(held, path)));
