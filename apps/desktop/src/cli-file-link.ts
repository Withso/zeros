import { z } from "zod";
import {
  FILE_LINK_LIMITS, FileLinkNameSchema, FileLinkStatusSchema, FileLinkViewSchema, type FileLinkRepository, type FileLinkSkip, type FileLinkStatus,
  type FileLinkStatusWaiting, type FileLinkStopCode, type FileLinkView,
} from "@zeros/protocol/cloud-v2-file-links";
import { SyncRepositoryListSchema } from "@zeros/protocol/workspace-sync";
import { runCliAccount, type CliAccountDependencies } from "./cli-account";

/**
 * file-link-v1's Dev CLI: a person's server-side file links between their own personal Cloud workspaces (Dev previews
 * with CLOUD_V2_FILE_LINKS). The control plane copies; this only creates, shows and changes links, so nothing needs to
 * keep running here.
 */
export const FILE_LINK_USAGE = [
  "Usage: zeros link create --from <workspace-id> [--from-repository <folder>] --to <workspace-id> [--to-repository <folder>] [--folder <path>]... [<path>...] --preview <slot>/<lease>",
  "       zeros link list --preview <slot>/<lease>",
  "       zeros link status|pause|resume|remove <link-id> --preview <slot>/<lease>",
  "       zeros link paths <link-id> [--add <path>]... [--remove <path>]... [--add-folder <path>]... [--remove-folder <path>]... --preview <slot>/<lease>",
].join("\n");

const ROOT = "/v1/cloud-v2/file-links";
const LEASE = /^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/;
const id = z.uuid();
type Reply = { status: number; data: unknown; code?: string; retryAfter?: number };
/** What these commands use of a verified login (VerifiedCliAccount): its file link routes only (`fileLinkRequest`, which
 * reaches nothing else) and a workspace's repository list. */
export type FileLinkAccount = {
  fileLinkRequest?(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Reply>;
  get?(path: string): Promise<Reply>;
};
type End = { workspaceId: string; folder?: string };
export type FileLinkCommand =
  | { verb: "create"; from: End; to: End; paths: string[]; folders: string[] }
  | { verb: "list" }
  | { verb: "status" | "pause" | "resume" | "remove"; id: string }
  | { verb: "paths"; id: string; add: string[]; remove: string[]; addFolders: string[]; removeFolders: string[] };

const REFUSED: Record<string, string> = {
  not_found: "No such file link or workspace for this login. Both workspaces must be your own personal workspaces.",
  file_link_self: "A link needs two different workspaces, or two different repositories of one.",
  file_link_exists: "These workspaces are already linked. Add paths to that link with zeros link paths.",
  file_link_destination_in_use: "Another link already writes one of these destination files.",
  file_link_limit: "You have as many file links as Zeros allows. Remove one first.",
  file_link_organization: "Both workspaces must be in the same organization.",
  file_link_repository_required: "That workspace has several repositories. Name one with --from-repository or --to-repository.",
  file_link_repository_invalid: "That workspace has no such repository.",
  file_link_repository_changed: "A linked repository moved or left its workspace. Remove the link and create it again.",
  file_link_stopped: "This link has stopped. Fix the cause shown by zeros link status, then resume it.",
  file_link_paths_empty: "A link keeps at least one file or folder.",
  file_link_paths_limit: "A link holds at most 500 files.",
  file_link_folders_limit: "A link holds at most 100 folders.",
  file_link_in_folder: "That file comes with a linked folder. Remove the folder instead.",
};
const WAITING: Record<FileLinkStatusWaiting, string> = {
  waiting_source: "waiting for the source workspace to run",
  waiting_destination: "waiting for the destination workspace to run",
  worker_unsupported: "waiting for a workspace to update",
  git_busy: "waiting for a merge, rebase or conflict to finish",
  worker_error: "waiting for a workspace that refused the copy",
};
const SKIPPED: Record<FileLinkSkip, string> = {
  missing: "not in the source",
  not_text: "not a text file",
  too_large: "over 2 MB",
  symbolic_link: "a symbolic link",
  unsupported_file: "not a regular file",
  conflict: "changed at the destination",
  name: "name not allowed",
  too_many_files: "more than 500 files",
};
const STOPPED: Record<FileLinkStopCode, string> = {
  conflict: "the destination file changed",
  missing_file: "the source file is missing",
  not_text: "the file is not text",
  too_large: "the file is too large",
  unsupported_file: "the file is a link, a folder or a special file",
  access_changed: "a workspace is no longer yours to link",
  repository_changed: "a linked repository moved",
  worker_error: "a workspace kept refusing the copy",
};

const pathList = (values: string[]) => values.length <= FILE_LINK_LIMITS.paths && new Set(values).size === values.length &&
  values.every(value => FileLinkNameSchema.safeParse(value).success);

/** The command line after `link`, or null when it is not one. */
export function parseFileLinkArgs(args: readonly string[]): { command: FileLinkCommand; lease: string } | null {
  const [verb, ...rest] = args;
  const flags = new Map<string, string[]>(), positional: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]!;
    if (!token.startsWith("--")) { positional.push(token); continue; }
    if (!["--preview", "--from", "--to", "--from-repository", "--to-repository", "--folder", "--add", "--remove", "--add-folder", "--remove-folder"].includes(token)) return null;
    const value = rest[++index];
    if (value === undefined || value.startsWith("--")) return null;
    // Shell completion ends a folder with a slash.
    flags.set(token, [...flags.get(token) ?? [], token.endsWith("folder") ? value.replace(/\/$/, "") : value]);
  }
  const one = (flag: string) => { const values = flags.get(flag); return values?.length === 1 ? values[0] : values ? null : undefined; };
  const lease = one("--preview");
  if (!lease || !LEASE.test(lease)) return null;
  const allowed = (...names: string[]) => [...flags.keys()].every(flag => flag === "--preview" || names.includes(flag));
  const linkId = () => positional.length === 1 && id.safeParse(positional[0]).success ? positional[0]!.toLowerCase() : null;
  if (verb === "create") {
    const from = one("--from"), to = one("--to"), fromFolder = one("--from-repository"), toFolder = one("--to-repository");
    const folders = flags.get("--folder") ?? [];
    if (!allowed("--from", "--to", "--from-repository", "--to-repository", "--folder") || !from || !to || !id.safeParse(from).success ||
      !id.safeParse(to).success || fromFolder === null || toFolder === null || !positional.length && !folders.length ||
      !pathList(positional) || !pathList(folders)) return null;
    return { lease, command: { verb, paths: positional, folders,
      from: { workspaceId: from.toLowerCase(), ...(fromFolder ? { folder: fromFolder } : {}) },
      to: { workspaceId: to.toLowerCase(), ...(toFolder ? { folder: toFolder } : {}) } } };
  }
  if (verb === "list") return allowed() && !positional.length ? { lease, command: { verb } } : null;
  if (verb === "status" || verb === "pause" || verb === "resume" || verb === "remove") {
    const link = linkId();
    return link && allowed() ? { lease, command: { verb, id: link } } : null;
  }
  if (verb === "paths") {
    const link = linkId(), [add, remove, addFolders, removeFolders] = ["--add", "--remove", "--add-folder", "--remove-folder"].map(flag => flags.get(flag) ?? []) as
      [string[], string[], string[], string[]];
    if (!link || !allowed("--add", "--remove", "--add-folder", "--remove-folder") || ![add, remove, addFolders, removeFolders].every(pathList) ||
      !add.length && !remove.length && !addFolders.length && !removeFolders.length) return null;
    return { lease, command: { verb, id: link, add, remove, addFolders, removeFolders } };
  }
  return null;
}

/** A control plane without file-link-status-v1 answers the view. */
const LinkSchema = z.union([FileLinkStatusSchema, FileLinkViewSchema]);
const MARK = { confirmed: "copied ", sending: "sending", pending: "pending", skipped: "skipped" } as const;

/** One link as lines: its state, its two ends and what it copies, with the reason for what it doesn't. */
export function describeFileLink(link: FileLinkStatus | FileLinkView): string[] {
  const end = (value: FileLinkView["source"]) => value.workspaceId + (value.repository ? ` (${value.repository.folder})` : "");
  const state = link.state === "stopped" && link.stop
    ? `stopped: ${STOPPED[link.stop.code]}${link.stop.path ? ` (${link.stop.path})` : ""}`
    : link.state === "paused" ? "paused" : link.waiting ? WAITING[link.waiting] : "copying";
  const why = (reason: FileLinkSkip | null) => reason ? ` (${SKIPPED[reason]})` : "";
  const contents = "paths" in link ? link.paths.map(path => `  ${MARK[path.status]} ${path.path}`) : [
    ...link.files.map(file => `  ${MARK[file.status]} ${file.path}${why(file.reason)}`),
    ...link.folders.map(folder => `  ${folder.reason ? MARK.skipped : folder.pending ? MARK.pending : MARK.confirmed} ${folder.path}/${why(folder.reason) ||
      ` (${folder.pending ? `${folder.files - folder.pending} of ` : ""}${folder.files} ${folder.files === 1 ? "file" : "files"})`}`),
    ...link.skipped.map(file => `  ${MARK.skipped} ${file.path}${why(file.reason)}`)];
  return [`${link.id} ${state}`, `  from ${end(link.source)}`, `  to   ${end(link.destination)}`, ...contents,
    ...(link.lastPassAt ? [`  last copied ${link.lastPassAt}`] : [])];
}

class Refusal extends Error {}

/** A workspace's repository in a named folder, as its sync list names it. */
async function repository(account: FileLinkAccount, end: End): Promise<FileLinkRepository | undefined> {
  if (!end.folder) return undefined;
  if (!account.get) throw new Refusal("File links are unavailable. Check the Dev preview and try again.");
  const reply = await account.get(`/v1/cloud-v2/workspaces/${end.workspaceId}/sync/repositories`);
  if (reply.status === 409 && reply.code === "sync_repositories_single") throw new Refusal("That workspace has one repository. Leave out its folder.");
  if (reply.status !== 200) throw new Refusal(refusal(reply.status, reply.code));
  const found = SyncRepositoryListSchema.parse(reply.data).repositories.find(entry => entry.folder === end.folder);
  if (!found?.repositoryId || !found.folder) throw new Refusal(REFUSED.file_link_repository_invalid!);
  return { position: found.position, repositoryId: found.repositoryId, folder: found.folder };
}

function refusal(status: number, code: string | undefined): string {
  if (code && Object.hasOwn(REFUSED, code)) return REFUSED[code]!;
  if (status === 429) return "Too many file link changes. Try again in a few minutes.";
  if (status === 404) return REFUSED.not_found!;
  return "File links are unavailable. Check the Dev preview and try again.";
}

/** Runs one parsed command for a verified login. */
export async function runFileLinkCommand(account: FileLinkAccount, command: FileLinkCommand, out: (line: string) => void): Promise<number> {
  try {
    const call = async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
      if (!account.fileLinkRequest) throw new Refusal("File links are unavailable. Check the Dev preview and try again.");
      const reply = await account.fileLinkRequest(method, path, body);
      if (reply.status !== 200 && reply.status !== 201 && reply.status !== 204) throw new Refusal(refusal(reply.status, reply.code));
      return reply.data;
    };
    if (command.verb === "list") {
      const { links } = z.strictObject({ links: z.array(LinkSchema).max(50) }).parse(await call("GET", ROOT));
      if (!links.length) out("No file links.");
      for (const link of links) for (const line of describeFileLink(link)) out(line);
      return 0;
    }
    if (command.verb === "remove") {
      await call("DELETE", `${ROOT}/${command.id}`);
      out("File link removed. Files already copied stay as they are.");
      return 0;
    }
    let reply: unknown;
    if (command.verb === "create") {
      const [source, destination] = await Promise.all([repository(account, command.from), repository(account, command.to)]);
      reply = await call("POST", ROOT, { source: { workspaceId: command.from.workspaceId, ...(source ? { repository: source } : {}) },
        destination: { workspaceId: command.to.workspaceId, ...(destination ? { repository: destination } : {}) },
        ...(command.paths.length ? { paths: command.paths } : {}), ...(command.folders.length ? { folders: command.folders } : {}) });
    } else if (command.verb === "paths") {
      reply = await call("POST", `${ROOT}/${command.id}/paths`, { ...(command.add.length ? { add: command.add } : {}),
        ...(command.remove.length ? { remove: command.remove } : {}), ...(command.addFolders.length ? { addFolders: command.addFolders } : {}),
        ...(command.removeFolders.length ? { removeFolders: command.removeFolders } : {}) });
    } else reply = await call(command.verb === "status" ? "GET" : "POST", command.verb === "status" ? `${ROOT}/${command.id}` : `${ROOT}/${command.id}/${command.verb}`);
    for (const line of describeFileLink(LinkSchema.parse(reply))) out(line);
    return 0;
  } catch (error) {
    out(error instanceof Refusal ? error.message : "File links are unavailable. Check the Dev preview and try again.");
    return 1;
  }
}

/** `zeros link …` */
export async function runFileLinkCli(args: readonly string[], deps: CliAccountDependencies = {}): Promise<number> {
  const out = deps.out ?? console.log;
  const parsed = parseFileLinkArgs(args);
  if (!parsed) { out(FILE_LINK_USAGE); return 2; }
  return runCliAccount(["whoami", "--preview", parsed.lease], deps, account => runFileLinkCommand(account, parsed.command, out));
}
