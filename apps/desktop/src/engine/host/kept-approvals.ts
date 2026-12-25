import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type Database from "better-sqlite3";
import type { PermissionRule, RequestPermissionRequest } from "@zeros/protocol/agent-events";
import type { RemotePermissionOption } from "@zeros/protocol/remote-agents";
import { REMOTE_APPROVALS_MAX, type HostApproval } from "@zeros/protocol/remote-host-approvals";
import { landsIn } from "../agents/adapters/claude-sdk/host-sandbox";
import { commandFolder, permissionText, visible } from "./permission-text";
import { REMOTE_PROMPT_LIMITS } from "./operation-params";

/**
 * What somebody said yes to for longer than once.
 * `tool`: everything that an agent asks for under this kind and name, as Local's "Allow for this chat".
 * `action`: exactly what was shown, as a digest.
 * `rules`: what Claude proposed to allow for the project.
 */
export type KeptRule =
  | { tool: { kind: string; name: string } }
  | { action: string }
  | { rules: PermissionRule[] };
export type KeptScope = "chat" | "project";
export type Keepable = { scope: KeptScope; rule: KeptRule; name: string; text: string };

const EDITS: ReadonlySet<string> = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SHELLS: ReadonlySet<string> = new Set(["Bash", "PowerShell"]);
const TEXT_MAX = 512;

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string[] => typeof value === "string" && value ? [value] : [];
/** Object keys in one order, so that the same request always reads the same. */
const stable = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item) ?? "null";

const isEdit = ({ toolCall }: RequestPermissionRequest) => toolCall.kind === "edit" || EDITS.has(toolCall.title);

/** A program may run by itself what lies in a hidden folder, such as `.git` or `.github`, and what lies outside isn't this project. Both ask each time. */
function editsPlainFiles({ toolCall }: RequestPermissionRequest, checkout: string): boolean {
  const raw = record(toolCall.rawInput);
  const files = [raw.file_path, raw.filePath, raw.notebook_path, raw.path, ...(Array.isArray(raw.filePaths) ? raw.filePaths : []), ...(toolCall.locations ?? []).map(place => place.path)].flatMap(text);
  return files.length > 0 && files.every(file => {
    const within = landsIn(path.resolve(checkout, file), checkout);
    return !!within && !within.split(/[\\/]/).some(part => part.startsWith("."));
  });
}

/** What makes two requests the same: the command and its folder, or else everything the agent sent. */
function actionOf({ toolCall }: RequestPermissionRequest, checkout: string): string | null {
  const raw = record(toolCall.rawInput), command = raw.argv ?? raw.command;
  if (toolCall.kind === "execute" && toolCall.rawInput && !command) return null;
  const folder = path.relative(checkout, path.resolve(checkout, commandFolder(raw) || ".")), places = toolCall.locations?.map(place => place.path);
  return createHash("sha256").update(stable(command ? ["command", command, folder, places] : [toolCall.kind, toolCall.title, toolCall.rawInput, places])).digest("hex");
}

type Roots = { checkout: string; home: string };
const firstLine = (request: RequestPermissionRequest, roots: Roots, max: number) => permissionText(request, roots, max).split("\n")[0]!;

/** Everything of a request that a person may say yes to for longer. Nothing where they couldn't read all of it. */
export function keepable(request: RequestPermissionRequest, roots: Roots): Keepable[] {
  const whole = firstLine(request, roots, Number.MAX_SAFE_INTEGER);
  return firstLine(request, roots, REMOTE_PROMPT_LIMITS.title) === whole ? offersOf(request, roots, whole) : [];
}

function offersOf(request: RequestPermissionRequest, { checkout }: Roots, shown: string): Keepable[] {
  const { toolCall, host } = request;
  if (request.requiresExplicitApproval || request.autoResolution || host?.contained === false || toolCall.kind === "switch_mode") return [];
  const [always, project] = (["allow_always", "allow_always_project"] as const).map(kind => request.options.find(option => option.kind === kind));
  const edit = isEdit(request);
  if (edit && !editsPlainFiles(request, checkout)) return [];
  const offers: Keepable[] = [];
  const kind = toolCall.kind ?? "other";
  if (edit && always) offers.push({ scope: "chat", rule: { tool: { kind, name: kind === "edit" ? "" : toolCall.title } }, name: "Allow for this chat", text: kind === "edit" ? "Every file change" : `Every use of ${toolCall.title}` });
  // Local's meaning of the words: everything this tool does, not only what is shown.
  else if (always && request.allowLocalPolicies !== false && kind === "other") offers.push({
    scope: "chat", rule: { tool: { kind, name: toolCall.title } }, name: "Allow for this chat", text: SHELLS.has(toolCall.title) ? `Every ${toolCall.title} command` : `Every use of ${toolCall.title}`,
  });
  else if (always) {
    const action = actionOf(request, checkout), scope = host?.outlastsChat ? "project" : "chat";
    if (action) offers.push({ scope, rule: { action }, name: `Allow ${kind === "execute" ? "this command" : "this"} for this ${scope}`, text: shown.replace(/^[^:]*: /, "") });
  }
  if (project && host?.rules?.length) offers.push({ scope: "project", rule: { rules: host.rules }, name: project.name, text: edit ? "Every file change" : host.rules.map(({ toolName, ruleContent }) => ruleContent ? SHELLS.has(toolName) ? ruleContent.replace(/[: ]\*$/, " …") : `${toolName} ${ruleContent}` : toolName).join(", ") });
  return offers.map(offer => ({ ...offer, text: visible(offer.text).slice(0, TEXT_MAX) }));
}

/** One command, and nothing in it that a shell would make more of. */
const PLAIN = /^[^;&|<>$`\\(){}\r\n]+$/;
function ruleAllows({ toolName, ruleContent }: PermissionRule, tool: string, command: string): boolean {
  if (toolName !== tool || !ruleContent) return false;
  if (ruleContent === command) return true;
  const start = /^([^*]+?)(?::| )\*$/.exec(ruleContent)?.[1];
  return tool === "Bash" && !!start && PLAIN.test(command) && (command === start || command.startsWith(`${start} `));
}

/** Whether the person already said yes to this. Asked for each request, with what they have said until now. */
export function covered(request: RequestPermissionRequest, roots: Roots, rules: readonly KeptRule[]): boolean {
  if (!rules.length) return false;
  const offers = offersOf(request, roots, ""), { title } = request.toolCall;
  if (offers.some(offer => !("rules" in offer.rule) && rules.some(rule => stable(rule) === stable(offer.rule)))) return true;
  if (!offers.length) return false;
  const held = rules.flatMap(rule => "rules" in rule ? rule.rules : []);
  // Claude names at most a few parts of a long command, so what it proposes says nothing about the rest.
  if (SHELLS.has(title)) return held.some(rule => ruleAllows(rule, title, text(record(request.toolCall.rawInput).command)[0]?.trim() ?? ""));
  if (isEdit(request)) return held.some(rule => rule.toolName === title && !rule.ruleContent);
  const asked = request.host?.rules ?? [];
  return asked.length > 0 && asked.every(rule => held.some(other => stable(rule) === stable(other)));
}

const WRITES = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprint0", "-fprintf"]);
const READERS: Readonly<Record<string, (args: string[]) => boolean>> = Object.freeze({
  ...Object.fromEntries(["cat", "head", "tail", "wc", "nl", "ls", "pwd", "grep", "egrep", "fgrep"].map(name => [name, () => true])),
  // These start other programs or write files with some of their options.
  rg: (args: string[]) => !args.some(arg => /^--(pre|hostname-bin|search-zip)(=|$)/.test(arg) || /^-[A-Za-z]*z/.test(arg)),
  find: (args: string[]) => !args.some(arg => WRITES.has(arg)),
  sed: ([flag, lines, ...files]: string[]) => flag === "-n" && /^\d+(,\d+)?p$/.test(lines ?? "") && files.length > 0 && !files.some(file => file.startsWith("-")),
});

/** Its commands as words. Null where a shell would do more than start programs with words. */
function words(script: string): string[][] | null {
  const commands: string[][] = [[]];
  let word: string | null = null;
  const end = () => { if (word !== null) commands.at(-1)!.push(word); word = null; };
  for (let at = 0; at < script.length; at++) {
    const char = script[at]!;
    if (char === "'" || char === '"') {
      const close = script.indexOf(char, at + 1), inside = script.slice(at + 1, close);
      if (close < 0 || (char === '"' && /[$`\\]/.test(inside))) return null;
      word = (word ?? "") + inside;
      at = close;
    } else if (char === " ") end();
    else if (char === ";" || char === "|" || (char === "&" && script[at + 1] === "&")) {
      if (char === "&" || (char === "|" && script[at + 1] === "|")) at++;
      end();
      commands.push([]);
    } else if (/[&<>$`\\(){}#!\s]/.test(char)) return null;
    else word = (word ?? "") + char;
  }
  end();
  return commands.every(command => command.length) ? commands : null;
}

/** A command that only shows files, as Codex says it itself and as this host reads it too: Codex also calls `find -delete` a search. */
export function onlyReads({ toolCall, host, requiresExplicitApproval }: RequestPermissionRequest): boolean {
  const command = record(toolCall.rawInput).command;
  if (requiresExplicitApproval || host?.reads !== true || host.contained !== true || typeof command !== "string") return false;
  const outer = words(command);
  if (outer?.length !== 1 || outer[0]!.length !== 3 || !/^(?:\/usr)?\/bin\/(?:ba|z)?sh$/.test(outer[0]![0]!) || !/^-l?c$/.test(outer[0]![1]!)) return false;
  return words(outer[0]![2]!)?.every(([program, ...args]) => Object.hasOwn(READERS, program!) && READERS[program!]!(args)) ?? false;
}

/** The choices as a person sees them. The host names them, and answers the agent itself with a yes for once. */
export const choicesFor = (offers: readonly Keepable[]): RemotePermissionOption[] => [
  { optionId: "once", name: "Yes", kind: "allow_once" },
  ...offers.map(({ scope, name }) => ({ optionId: scope, name, kind: scope === "chat" ? "allow_always" as const : "allow_always_project" as const })),
  { optionId: "no", name: "No", kind: "reject_once" },
];

export interface ApprovalPlace { accountId: string; repositoryId: string; provider: string; workspaceId: string; chatId: string }
/** Only what the person who writes in a turn said yes to. Work that another agent handed over has none. */
export interface TurnApprovals {
  /** Asked each time: whether this person still has this computer's full terminal here. */
  allowed(): boolean;
  rules(): KeptRule[];
  keep(offer: Keepable, controllerId: string): void;
}

/** What people on this host said yes to for longer than once. */
export class HostKeptApprovals {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  rules({ accountId, repositoryId, provider, chatId }: ApprovalPlace): KeptRule[] {
    return (this.db.prepare(`SELECT rule FROM host_kept_approvals WHERE account_id = ? AND repository_id = ? AND provider = ? AND (chat_id IS NULL OR chat_id = ?)`)
      .pluck().all(accountId, repositoryId, provider, chatId) as string[]).map(rule => JSON.parse(rule) as KeptRule);
  }

  keep({ accountId, repositoryId, provider, workspaceId, chatId }: ApprovalPlace, { scope, rule, text: shown }: Keepable, controllerId: string): void {
    const chat = scope === "chat", place = [accountId, repositoryId, provider, chat ? chatId : null, stable(rule)] as const;
    this.db.transaction(() => {
      // Said again on another device: it then stays as long as that one.
      this.db.prepare("DELETE FROM host_kept_approvals WHERE account_id = ? AND repository_id = ? AND provider = ? AND chat_id IS ? AND rule = ?").run(...place);
      this.db.prepare(`INSERT INTO host_kept_approvals (approval_id, account_id, repository_id, provider, chat_id, rule, workspace_id, shown, controller_id, kept_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), ...place, chat ? workspaceId : null, shown, controllerId, this.now());
      this.db.prepare(`DELETE FROM host_kept_approvals WHERE account_id = @accountId AND approval_id NOT IN
        (SELECT approval_id FROM host_kept_approvals WHERE account_id = @accountId ORDER BY kept_at DESC, rowid DESC LIMIT @max)`).run({ accountId, max: REMOTE_APPROVALS_MAX });
    }).immediate();
  }

  /** The newest first. */
  list(accountId: string): (Pick<HostApproval, "approvalId" | "provider" | "text"> & { repositoryId: string; workspaceId: string | null; chatId: string | null })[] {
    return this.db.prepare(`SELECT approval_id AS approvalId, provider, shown AS text, repository_id AS repositoryId, workspace_id AS workspaceId, chat_id AS chatId
      FROM host_kept_approvals WHERE account_id = ? ORDER BY kept_at DESC, rowid DESC`).all(accountId) as ReturnType<HostKeptApprovals["list"]>;
  }

  remove(accountId: string, approvalId: string): void {
    this.db.prepare("DELETE FROM host_kept_approvals WHERE account_id = ? AND approval_id = ?").run(accountId, approvalId);
  }
}
