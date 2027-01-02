import { mcpToolAskTitle } from "@zeros/protocol/mcp-tool-ask";
import { shownText } from "../../../../../../shared/machine-text";
import type { RequestPermissionRequest } from "../../../../platform/bridge/agent-events";
import { relativizePath } from "../../permission-card";

export interface AskFile { name: string; /** Its folder. */ where?: string; folder?: true }
/** The thing itself, which stays readable until it's answered. */
export type AskThing =
  | { kind: "command"; text: string }
  | { kind: "files"; files: AskFile[]; diff?: string }
  | { kind: "site"; address: string }
  | { kind: "values"; values: [name: string, value: string][] }
  | { kind: "text"; text: string };

/** What a card that asks for a yes says, from top to bottom. */
export interface AskView {
  title: string;
  /** The connection that is used, for its logo. */
  sign?: { name: string; url?: string };
  thing: AskThing | null;
  line: string | null;
  /** Behind "Details". */
  details: [name: string, value: string][];
}

export const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const texts = (value: unknown): string[] => Array.isArray(value) ? value.flatMap(each => text(each) ?? []) : [];
/** Some agents write a straight apostrophe. Never for a command. */
export const curly = (words: string) => words.replace(/(\p{L})'(\p{L})/gu, "$1’$2");
export const said = (words: string | null) => words && curly(shownText(words.replace(/\.$/, "")));
export const joined = (parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" · ") || null;
export const bare = (address: string) => shownText(address).replace(/^https?:\/\//, "").replace(/^([^/?#]+)\/$/, "$1");

export function askFile(path: string, cwd?: string | null, folder = false): AskFile {
  const near = shownText(relativizePath(path, cwd).replace(/^\.\/(?=.)/, "")), whole = near.replace(/(?<=.)[\\/]+$/, "");
  const cut = Math.max(whole.lastIndexOf("/"), whole.lastIndexOf("\\"));
  const name = whole.slice(cut + 1) || whole, where = cut < 0 || name === whole ? undefined : cut === 0 ? whole[0] : whole.slice(0, cut);
  return { name, ...(where && { where }), ...(folder && { folder: true }) };
}

/** A value of a call as somebody reads it. */
function askValue(value: unknown): string {
  if (typeof value === "string") return shownText(value.replace(/^https?:\/\//, ""), true);
  if (Array.isArray(value) && value.every(each => each === null || typeof each !== "object")) return value.map(askValue).join(", ");
  return shownText(typeof value === "object" && value !== null ? JSON.stringify(value) : String(value));
}
export const askValues = (values: Iterable<[string, unknown]>): AskThing | null => {
  const all = [...values].map(([name, value]): [string, string] => [shownText(name.replace(/\s+/g, " ")), askValue(value)]);
  return all.length ? { kind: "values", values: all } : null;
};

/** An empty line more or less never hides that the command goes on. */
export const askCommand = (command: string): AskThing => ({ kind: "command", text: shownText(command.replace(/\r\n?/g, "\n").replace(/\n(?:[^\S\n]*\n){2,}/g, "\n\n").replace(/\n+$/, ""), true) });

/** "Issues wants to create an issue" beside the logo of Issues. */
export function toolTitle(server: string, tool: string): string {
  const wants = shownText(mcpToolAskTitle(server, tool)).slice(shownText(server).length).replace(/^ wants to /, "");
  return curly(`${wants.slice(0, 1).toUpperCase()}${wants.slice(1)}?`);
}

// ── who wants a yes each time ────────────────────────────
const GATES: [RegExp, string][] = [[/^Your organization requires your approval\b/, "Your organization asks first"], [/^Auto mode couldn.t check\b/, "Auto couldn’t check this"], [/^Auto mode would block\b/, "Auto would block this"]];
export const gateIn = (title: string) => GATES.find(([is]) => is.test(title))?.[1] ?? null;
const gateOf = ({ title, requiresExplicitApproval }: RequestPermissionRequest) => requiresExplicitApproval && title ? gateIn(title) : null;

// ── the browser and a simulator ──────────────────────────
const CURRENCY = "[$€£¥₹]|USD|EUR|GBP|CHF|INR|JPY", NUMBER = "\\d[\\d.,]*";
/** Only a button that is nothing but its verb and one amount says what is paid. "Buy now, save $20" doesn't. */
const PAYS = new RegExp(`^(?:pay|buy|subscribe|purchase|donate|checkout|check out)(?: now)?(?: for)? ((?:${CURRENCY})\\s?${NUMBER}|${NUMBER}\\s?(?:${CURRENCY}))(?: now)?$`, "i");
const PAYS_BARE = /^pay (\d+[.,]\d{2})$/i;
const button = (label: string) => `Button: ${label}`;

function browserView(category: string, label: string, origin: string): AskView {
  const site: AskThing = { kind: "site", address: bare(origin) }, at = bare(origin), view = (title: string, line: string | null = null, thing: AskThing = site): AskView => ({ title, thing, line, details: [] });
  switch (category) {
    case "navigation": return view("Open this website?");
    case "authentication": return view("Sign in here?", /^(?:sign|log)[ -]?in$/i.test(label) ? null : button(label));
    case "payment": {
      const amount = (PAYS.exec(label) ?? PAYS_BARE.exec(label))?.[1];
      return view(amount ? `Pay ${amount}?` : "Pay here?", amount && /^pay /i.test(label) ? null : button(label));
    }
    case "publishing": return view("Make this public?", button(label));
    case "destructive": return view("Delete this?", button(label));
    case "file-upload": {
      // "<the field>: <file> (<n> bytes)", or the file behind the verb.
      const name = /^(?:.*?: )?(.+) \(\d+ bytes\)$/.exec(label)?.[1] ?? /^Upload (\S.*)$/.exec(label)?.[1];
      return name ? view("Upload this file?", null, { kind: "files", files: [{ name, where: `to ${at}` }] }) : view("Upload this file?", label);
    }
    case "download": {
      const [, name, more] = /^Download [“"](.+)[”"](?: and (\d+) more files?)? from /.exec(label) ?? [];
      return name ? view(more ? `Download ${Number(more) + 1} files?` : "Download this file?", more ? `and ${more} more ${more === "1" ? "file" : "files"}` : null, { kind: "files", files: [{ name, where: `from ${at}` }] }) : view("Download this file?", label);
    }
    case "browser-permission": {
      const right = /^Allow (.+) for https?:\/\//.exec(label)?.[1];
      return right ? view(/^clipboard\b/.test(right) ? "Allow the clipboard?" : `Allow ${right}?`, right === "clipboard sanitized write" ? "Only to write to it" : null) : view("Allow this?", label);
    }
    default: return view("Send this form?", button(label));
  }
}
/** What an Enter that was meant for something else must not do. Whoever asks: a key less harms nobody. */
const GRAVE = new Set(["payment", "destructive", "publishing"]);
export const isGrave = ({ toolCall }: RequestPermissionRequest) => GRAVE.has(String(record(toolCall.rawInput).category));

// ── everything else ──────────────────────────────────────
type Act = "run" | "edit" | "delete" | "move" | "read" | "page" | "web" | "search" | "list" | "other";
const KINDS: Record<string, Act> = { execute: "run", edit: "edit", delete: "delete", move: "move", read: "read", fetch: "page", web_search: "web", search: "search", list: "list" };
/** Claude calls every tool "other" and names it. */
const TOOLS: Record<string, Act> = { bash: "run", powershell: "run", shell: "run", edit: "edit", multiedit: "edit", write: "edit", notebookedit: "edit", read: "read", webfetch: "page", websearch: "web", grep: "search", glob: "search", ls: "list" };
const isToolName = (title: string) => /^[A-Za-z][\w.-]{0,63}$/.test(title);
export const counted = (one: string, many: string, n: number) => n > 1 ? many.replace("#", String(n)) : one;

/** The command without the words in front of it, such as "Run: " and a cut at its end. */
const repeats = (words: string, command: string | null) => {
  const core = words.replace(/^[A-Za-z ]{1,24}:\s*|^Run\s+/, "").replace(/(?:…|\.{3})$/, "").trim();
  return !!command && !!core && command.trim().startsWith(core);
};

/** `../shared` in `/work/ledger` is `/work/shared`. */
function whole(path: string, cwd?: string | null): string {
  if (!cwd || !/^\.\.(?:\/|$)/.test(path)) return path;
  const parts = cwd.replace(/\/+$/, "").split("/");
  for (const part of path.split("/")) if (part === "..") parts.pop(); else if (part && part !== ".") parts.push(part);
  return parts.join("/") || "/";
}

/** What Codex wants beyond its own folder. Nothing of it is ever left out. */
interface Scope { writes: string[]; reads: string[]; /** Not even with a yes. */ except: string[]; hosts: string[]; network: boolean }
const SPECIAL: Record<string, string> = { root: "every folder", minimal: "the system’s files", project_roots: "the workspace", tmpdir: "the temporary folder", slash_tmp: "/tmp" };
function place(value: unknown): string {
  const path = record(value), special = record(path.value);
  const named = text(path.path) ?? text(path.pattern) ?? text(path.value) ?? (text(special.kind) ? SPECIAL[String(special.kind)] ?? text(special.path) : null);
  return [named ?? JSON.stringify(value), text(special.subpath)].filter(Boolean).join("/");
}
export function scopeOf(permissions: unknown, hosts: string[] = []): Scope {
  const files = record(record(permissions).fileSystem), scope: Scope = { writes: texts(files.write), reads: texts(files.read), except: [], hosts, network: record(record(permissions).network).enabled === true };
  for (const entry of Array.isArray(files.entries) ? files.entries.map(record) : []) {
    (entry.access === "write" ? scope.writes : entry.access === "deny" || entry.access === "none" ? scope.except : scope.reads).push(place(entry.path));
  }
  return { ...scope, writes: [...new Set(scope.writes)], reads: [...new Set(scope.reads)], except: [...new Set(scope.except)] };
}
/** The same from the words that were made of it, where only those are sent along. */
function scopeIn(items: string[]): Scope & { others: string[] } {
  const scope = { writes: [] as string[], reads: [] as string[], except: [] as string[], hosts: [] as string[], network: false, others: [] as string[] };
  for (const item of items) {
    const [, what = "", where = ""] = /^(Network|[Rr]ead|[Ww]rite|deny|none) · (.+)$/.exec(item) ?? [];
    if (item === "Extra network access") scope.network = true;
    else ({ network: scope.hosts, read: scope.reads, write: scope.writes, deny: scope.except, none: scope.except }[what.toLowerCase()] ?? scope.others).push(where || item);
  }
  return scope;
}
const shownAll = (list: string[], cwd?: string | null) => list.map(path => shownText(relativizePath(path, cwd))).join(", ");
const scopeLine = ({ writes, reads, except, hosts, network }: Scope, cwd?: string | null) => [
  ...hosts.map(bare), network && "with network access", writes.length > 0 && `into ${shownAll(writes, cwd)}`, reads.length > 0 && `reads ${shownAll(reads, cwd)}`, except.length > 0 && `except ${shownAll(except, cwd)}`];
export const grants = (items: string[]): string[] => { const { others, ...scope } = scopeIn(items); return [...scopeLine(scope).filter((part): part is string => !!part), ...others.map(item => shownText(item))]; };
const outside = (paths: string[], cwd?: string | null) => paths.some(path => path !== SPECIAL.project_roots && !path.startsWith(`${SPECIAL.project_roots}/`) && (!cwd || relativizePath(path, cwd) === path) && (/^(?:[/~\\]|[A-Za-z]:|\.\.(?:\/|$))/.test(path) || Object.values(SPECIAL).includes(path)));

/** "Write into the shared folder" says the title and the folder once more. */
const saysOnly = (words: string, paths: string[]) => paths.length === 1 && (said => said.has(paths[0]!.toLowerCase()) || said.has(askFile(paths[0]!).name.toLowerCase()))(
  new Set([words.toLowerCase().replace(/^(?:write|read|access|edit|change)s?\s+(?:(?:in|in ?to|to|from)\s+)?(?:the\s+)?/, "").replace(/\s+(?:folder|directory)$/, "")]));

/** Wider rights for the rest of an answer. `why`: the agent's own reason. */
export function rightsView({ writes, reads, except, hosts, network }: Scope, why: string | null, cwd?: string | null): AskView | null {
  if (!writes.length && !reads.length && !hosts.length && !network) return null;
  const folders = (paths: string[]): AskThing | null => paths.length ? { kind: "files", files: paths.map(path => Object.values(SPECIAL).includes(path) ? { name: `${path[0]!.toUpperCase()}${path.slice(1)}`, folder: true } : askFile(whole(path, cwd), cwd, true)) } : null;
  const line = (more: Partial<Scope>) => joined([why && !saysOnly(why, writes.length ? writes : reads) && said(why), ...scopeLine({ writes: [], reads: [], except, hosts, network, ...more }, cwd)]);
  const at = (paths: string[]) => outside(paths.map(path => whole(path, cwd)), cwd) ? "outside" : "in";
  if (writes.length) return { title: `Write ${at(writes)} the workspace?`, thing: folders(writes), line: line({ reads }), details: [] };
  if (reads.length) return { title: `Read ${at(reads)} the workspace?`, thing: folders(reads), line: line({}), details: [] };
  return hosts.length ? { title: "Open this website?", thing: { kind: "site", address: hosts.map(bare).join(", ") }, line: line({ hosts: [] }), details: [] } : { title: "Allow network access?", thing: null, line: line({ network: false }), details: [] };
}

/** What the kinds below show or know. Everything else that a tool was given stands behind Details. */
const KNOWN = new Set(["description", "reason", "command", "CommandLine", "argv", "cwd", "workdir", "timeout", "run_in_background", "approvalKind", "approvalId", "networkApprovalContext", "additionalPermissions", "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendments", "availableDecisions", "codexWriteAccessPath",
  "file_path", "filePath", "notebook_path", "path", "source", "destination", "filePaths", "diff", "grantRoot", "content", "old_string", "new_string", "replace_all", "edits", "cell_id", "cell_type", "edit_mode", "new_source", "offset", "limit", "pages", "url", "prompt"]);
const unseen = (raw: Record<string, unknown>): [string, string][] => Object.entries(raw).flatMap(([name, value]) => KNOWN.has(name) || value === null || value === undefined ? [] : [[shownText(name), askValue(value)] as [string, string]]);

/** `native`: the app itself asks, for its browser or a simulator. Only the one who asks knows that: a tool's values can say anything. */
export function permissionView(request: RequestPermissionRequest, { cwd, native }: { cwd?: string | null; native?: boolean } = {}): AskView {
  const { toolCall } = request, raw = record(toolCall.rawInput), gate = gateOf(request), own = text(toolCall.title) ?? "";
  const context = texts(request.contextItems), folder = text(raw.workdir) ?? text(raw.cwd);

  if (native) {
    if (text(raw.category)) return browserView(text(raw.category)!, shownText(text(raw.description) ?? own), text(raw.origin) ?? "");
    return { title: `${raw.kind === "device-boot" ? "Start" : "Use"} ${shownText(text(raw.description) ?? own)}?`, thing: null, line: said(text(raw.subjectId)), details: [] };
  }
  // A connection first: what it is given may look like anything below.
  if (request.mcpTool) {
    const { server, tool, readOnly, origin, account } = request.mcpTool;
    return { title: toolTitle(server, tool), sign: { name: server, ...(origin && { url: origin }) }, thing: askValues(Object.entries(raw)), line: joined([gate, !readOnly && "Can make changes"]), details: account ? [["Account", shownText(account)]] : [] };
  }
  const tool = claudeTool(own);
  if (tool) return { title: toolTitle(tool.server, tool.name), sign: { name: tool.server }, thing: askValues(Object.entries(raw)), line: joined([gate, shownText(tool.server)]), details: [] };
  if (request.text) return { title: curly(shownText(request.title ?? own)), thing: { kind: "text", text: shownText(request.text, true) }, line: null, details: context.map(item => ["", shownText(item)]) };
  // Zeros' own question, whose answers have names of their own.
  if (request.ownAnswers) return { title: curly(shownText(request.title ?? own)), thing: null, line: null, details: [] };
  if (request.title === "Workflow approval" && own === "Workflow") {
    const parts = context.map((item): [string, string] => { const cut = item.lastIndexOf(" · "); return cut < 0 ? [item, ""] : [item.slice(0, cut), item.slice(cut + 3)]; });
    return { title: "Run this workflow?", thing: askValues(parts.length ? parts : [["Name", raw.workflowName]]), line: said(text(raw.description)), details: [] };
  }
  if (request.title === "Claude in Chrome wants to use your browser" && toolCall.kind === "mcp") {
    const url = text(raw.url), only = url && Object.keys(raw).length === 1;
    return { title: "Use your browser?", thing: only ? { kind: "site", address: bare(url) } : askValues(Object.entries(raw)), line: own === "Claude in Chrome" ? null : said(own), details: [] };
  }

  const command = text(raw.command) ? String(raw.command) : text(raw.CommandLine) ? String(raw.CommandLine) : null;
  const reason = [text(raw.description), text(raw.reason), isToolName(own) || TOOLS[own.toLowerCase()] ? null : own].find(words => words && !repeats(words, command)) ?? null;
  const named = Object.hasOwn(TOOLS, own.toLowerCase()) ? TOOLS[own.toLowerCase()] : undefined, kind: Act = KINDS[toolCall.kind ?? ""] ?? named ?? "other";
  // A command is only called one where it is what runs. Elsewhere it is a value like the others.
  const act: Act = command && kind !== "run" ? "other" : kind, details = unseen(raw);

  if (toolCall.kind === "switch_mode") {
    const more = rightsView(scopeOf(raw.permissions), text(raw.reason), cwd);
    if (more) return more;
  }
  if (act === "run") {
    const host = text(record(raw.networkApprovalContext).host), { protocol } = record(raw.networkApprovalContext), told = !!host || !!raw.additionalPermissions;
    const { others, ...scope } = told ? { ...scopeOf(raw.additionalPermissions, host ? [text(protocol) ? `${String(protocol)}://${host}` : host] : []), others: [] as string[] } : scopeIn(context);
    const into = text(raw.codexWriteAccessPath), writes = into ? [into] : scope.writes;
    const why = said(reason === own && /^(?:Run shell command|Send input to running terminal|Permission: )/.test(own) ? null : reason);
    if (!command) return rightsView(scope, text(raw.reason), cwd) ?? { title: gate ?? "Run this command?", thing: null, line: joined([why, ...others.map(item => shownText(item)), "It doesn’t say which command"]), details };
    return { title: gate ?? (writes.length && outside(writes.map(path => whole(path, folder ?? cwd)), cwd) ? "Write outside the workspace?" : raw.approvalKind === "writeStdin" ? "Type into the terminal?" : "Run this command?"), thing: askCommand(command),
      line: joined([why, folder && cwd && folder.replace(/\/+$/, "") !== cwd.replace(/\/+$/, "") && `in ${shownText(relativizePath(folder, cwd))}`, ...scopeLine({ ...scope, writes }, cwd), ...others.map(item => shownText(item))]), details };
  }

  const paths = [...new Set([raw.file_path, raw.filePath, raw.notebook_path, raw.path, raw.source, raw.destination, ...texts(raw.filePaths)].flatMap(path => text(path) ?? []))], files: AskThing | null = paths.length ? { kind: "files", files: paths.map(path => askFile(path, cwd)) } : null;
  const diff = text(raw.diff) ? shownText(String(raw.diff), true) : undefined, root = text(raw.grantRoot), line = gate ?? said(reason);
  const over = (title: string, thing: AskThing | null, more: string | null = line, rest = details): AskView => ({ title, thing, line: more, details: rest }), all = askValues(Object.entries(raw));
  switch (act) {
    case "edit": return over(counted("Apply this change?", "Apply # changes?", paths.length), files && diff ? { ...files, diff } as AskThing : files,
      joined([gate ?? (own === "Apply file changes" ? said(text(raw.reason)) : files && paths.length > 1 && !text(raw.reason) ? null : line), root && `then everything in ${shownText(relativizePath(root, cwd))}`, !files && "It doesn’t say which files"]));
    case "delete": return over(counted("Delete this file?", "Delete # files?", paths.length), files ?? all, line, files ? details : []);
    case "move": return over("Move this file?", files ?? all, line, files ? details : []);
    case "read": return over(counted("Read this file?", "Read # files?", paths.length), files ?? all, line, files ? details : []);
    case "page": {
      const url = text(raw.url);
      return over("Open this page?", url ? { kind: "site", address: bare(url) } : all, gate ?? said(text(raw.prompt)) ?? line, url ? details : []);
    }
    case "web": return over("Search the web?", all, line, []);
    case "search": return over("Search the files?", all, line, []);
    case "list": return over("List this folder?", paths[0] ? { kind: "files", files: [askFile(paths[0], cwd, true)] } : all, line, paths[0] ? details : []);
  }
  // A tool nobody knows: its own words, and all it was given.
  const words = text(request.title), rest = Object.entries(raw).filter(([name]) => name !== "description" && name !== "reason");
  return over(words && !gate ? curly(shownText(words)) : "Allow this?", files && rest.length === 1 ? files : askValues(rest), joined([gate, own && `Tool: ${shownText(own)}`, said([text(raw.description), text(raw.reason)].find(more => more && more !== own) ?? null)]), []);
}

/** How Claude names a tool of a connection: `mcp__<server>__<tool>`. */
export function claudeTool(name: string): { server: string; name: string } | null {
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  return server && tool ? { server: server.replace(/_[0-9a-f]{32}$/, ""), name: tool } : null;
}
