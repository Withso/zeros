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
const GATES: [RegExp, string][] = [[/organization/i, "Your organization asks first"], [/couldn.t check/i, "Auto couldn’t check this"], [/would block/i, "Auto would block this"]];
const gateOf = ({ title, requiresExplicitApproval }: RequestPermissionRequest) => requiresExplicitApproval && title ? GATES.find(([is]) => is.test(title))?.[1] ?? null : null;

// ── the browser and a simulator ──────────────────────────
const MONEY = /(?:[$€£¥]|\b(?:USD|EUR|GBP|CHF|INR|JPY)\b)\s?\d[\d.,]*\d|(?:[$€£¥]|\b(?:USD|EUR|GBP|CHF|INR|JPY)\b)\s?\d|\b\d[\d.,]*\s?(?:[$€£¥]|(?:USD|EUR|GBP|CHF|INR|JPY)\b)|\b\d+[.,]\d{2}\b(?![.,]?\d)/g;
const button = (label: string) => `Button: ${label}`;

function browserView(category: string, label: string, origin: string): AskView {
  const site: AskThing = { kind: "site", address: bare(origin) }, at = bare(origin), view = (title: string, line: string | null = null, thing: AskThing = site): AskView => ({ title, thing, line, details: [] });
  switch (category) {
    case "navigation": return view("Open this website?");
    case "authentication": return view("Sign in here?", /^(?:sign|log)[ -]?in$/i.test(label) ? null : button(label));
    case "payment": {
      const amounts = label.match(MONEY), amount = amounts?.length === 1 ? amounts[0] : null;
      return view(amount ? `Pay ${amount}?` : "Pay here?", amount && label.toLowerCase() === `pay ${amount}`.toLowerCase() ? null : button(label));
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
/** What an Enter that was meant for something else must not do. */
const GRAVE = new Set(["payment", "destructive", "publishing"]);
export const isGrave = ({ toolCall }: RequestPermissionRequest) => GRAVE.has(String(record(toolCall.rawInput).category)) && !!text(record(toolCall.rawInput).origin);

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

/** What Codex wants for a command or an answer beyond its own folder. */
export function grants(context: string[]): string[] {
  return context.map(item => {
    const [, what, where = ""] = /^(Network|Read|Write|read|write) · (.+)$/.exec(item) ?? [];
    return shownText(what === "Network" ? bare(where) : what === "Extra network access" || item === "Extra network access" ? "with network access" : what ? `${what.toLowerCase() === "write" ? "into" : "reads"} ${where}` : item);
  });
}

function rights(raw: Record<string, unknown>, cwd?: string | null): Pick<AskView, "title" | "thing" | "line"> | null {
  const permissions = record(raw.permissions), files = record(permissions.fileSystem), network = record(permissions.network).enabled === true;
  const entries = (Array.isArray(files.entries) ? files.entries : []).map(record).map(({ access, path }) => ({ access: text(access), path: text(record(path).path) ?? text(record(path).pattern) ?? text(record(path).value) }));
  const write = [...texts(files.write), ...entries.flatMap(({ access, path }) => access === "write" && path ? [path] : [])], read = [...texts(files.read), ...entries.flatMap(({ access, path }) => access !== "write" && path ? [path] : [])];
  if (!write.length && !read.length && !network) return null;
  const folders = (paths: string[]): AskThing | null => paths.length ? { kind: "files", files: paths.map(path => askFile(path, cwd, true)) } : null;
  if (write.length) return { title: "Write outside the workspace?", thing: folders(write), line: joined([read.length > 0 && `also reads ${read.map(path => shownText(path)).join(", ")}`, network && "with network access"]) };
  return read.length ? { title: "Read outside the workspace?", thing: folders(read), line: network ? "with network access" : null } : { title: "Allow network access?", thing: null, line: null };
}

export function permissionView(request: RequestPermissionRequest, { cwd }: { cwd?: string | null } = {}): AskView {
  const { toolCall } = request, raw = record(toolCall.rawInput), gate = gateOf(request), own = text(toolCall.title) ?? "";
  const context = texts(request.contextItems), folder = text(raw.workdir) ?? text(raw.cwd);

  if (request.mcpTool) {
    const { server, tool, readOnly, origin, account } = request.mcpTool;
    return { title: toolTitle(server, tool), sign: { name: server, ...(origin && { url: origin }) }, thing: askValues(Object.entries(raw)), line: joined([gate, !readOnly && "Can make changes"]), details: account ? [["Account", shownText(account)]] : [] };
  }
  const category = text(raw.category), origin = text(raw.origin);
  if (category && origin) return browserView(category, shownText(text(raw.description) ?? own), origin);
  if ((raw.kind === "device" || raw.kind === "device-boot") && text(raw.subjectId)) {
    return { title: `${raw.kind === "device" ? "Use" : "Start"} ${shownText(text(raw.description) ?? own)}?`, thing: null, line: shownText(text(raw.subjectId)!), details: [] };
  }
  if (request.text) return { title: curly(shownText(request.title ?? own)), thing: { kind: "text", text: shownText(request.text, true) }, line: null, details: context.map(item => ["", shownText(item)]) };
  // Zeros' own question, whose answers have names of their own.
  if (request.ownAnswers) return { title: curly(shownText(request.title ?? own)), thing: null, line: null, details: [] };
  if (text(raw.workflowName)) {
    const parts = context.map((item): [string, string] => { const cut = item.lastIndexOf(" · "); return cut < 0 ? [item, ""] : [item.slice(0, cut), item.slice(cut + 3)]; });
    return { title: "Run this workflow?", thing: askValues(parts.length ? parts : [["Name", raw.workflowName]]), line: said(text(raw.description)), details: [] };
  }
  if (/^claude in chrome wants to use your browser$/i.test(request.title ?? "")) {
    const url = text(raw.url), { url: _, ...rest } = raw;
    return { title: "Use your browser?", thing: url ? { kind: "site", address: bare(url) } : askValues(Object.entries(rest)), line: /^claude in chrome$/i.test(own) ? null : said(own), details: url ? Object.entries(rest).map(([name, value]) => [shownText(name), askValue(value)]) : [] };
  }

  const command = text(raw.command) ? String(raw.command) : text(raw.CommandLine) ? String(raw.CommandLine) : null;
  const reason = [text(raw.description), text(raw.reason), isToolName(own) || TOOLS[own.toLowerCase()] ? null : own].find(words => words && !repeats(words, command)) ?? null;
  const named = Object.hasOwn(TOOLS, own.toLowerCase()) ? TOOLS[own.toLowerCase()] : undefined;
  const act: Act = command ? "run" : KINDS[toolCall.kind ?? ""] ?? named ?? "other";

  if (toolCall.kind === "switch_mode") {
    const more = rights(raw, cwd);
    if (more) return { ...more, details: text(raw.reason) ? [["What for", said(text(raw.reason))!]] : [] };
  }
  if (act === "run" && command) {
    const into = text(raw.codexWriteAccessPath), why = said(reason === own && /^(?:Run shell command|Send input to running terminal|Permission: )/.test(own) ? null : reason);
    return { title: gate ?? (into ? "Write outside the workspace?" : raw.approvalKind === "writeStdin" ? "Type into the terminal?" : "Run this command?"), thing: askCommand(command),
      line: joined([why, folder && cwd && folder.replace(/\/+$/, "") !== cwd.replace(/\/+$/, "") && `in ${shownText(relativizePath(folder, cwd))}`, ...(into ? [`into ${shownText(relativizePath(into, cwd))}`] : grants(context))]), details: [] };
  }
  if (act === "run" && context.length) return { title: "Open this website?", thing: { kind: "site", address: grants(context).join(", ") }, line: said(text(raw.reason)), details: [] };

  const paths = [...new Set([raw.file_path, raw.filePath, raw.notebook_path, raw.path, raw.source, raw.destination, ...texts(raw.filePaths)].flatMap(path => text(path) ?? []))], files: AskThing | null = paths.length ? { kind: "files", files: paths.map(path => askFile(path, cwd)) } : null;
  const diff = text(raw.diff) ? shownText(String(raw.diff), true) : undefined, root = text(raw.grantRoot), line = gate ?? said(reason);
  const over = (title: string, thing: AskThing | null, more: string | null = line): AskView => ({ title, thing, line: more, details: [] });
  switch (act) {
    case "edit": return over(counted("Apply this change?", "Apply # changes?", paths.length), files && diff ? { ...files, diff } as AskThing : files,
      joined([gate ?? (own === "Apply file changes" ? said(text(raw.reason)) : files && paths.length > 1 && !text(raw.reason) ? null : line), root && `then everything in ${shownText(relativizePath(root, cwd))}`, !files && "It doesn’t say which files"]));
    case "delete": return over(counted("Delete this file?", "Delete # files?", paths.length), files);
    case "move": return over("Move this file?", files);
    case "read": return over(counted("Read this file?", "Read # files?", paths.length), files ?? askValues(Object.entries(raw)));
    case "page": {
      const url = text(raw.url);
      return over("Open this page?", url ? { kind: "site", address: bare(url) } : askValues(Object.entries(raw)), gate ?? said(text(raw.prompt)) ?? line);
    }
    case "web": return over("Search the web?", askValues(Object.entries(raw)));
    case "search": return over("Search the files?", askValues(Object.entries(raw)));
    case "list": return over("List this folder?", paths[0] ? { kind: "files", files: [askFile(paths[0], cwd, true)] } : askValues(Object.entries(raw)));
  }
  const tool = /^mcp__(.+?)__(.+)$/.exec(own);
  if (tool) return { title: toolTitle(tool[1]!.replace(/_[0-9a-f]{32}$/, "").replace(/_/g, " "), tool[2]!), sign: { name: tool[1]!.replace(/_[0-9a-f]{32}$/, "") }, thing: askValues(Object.entries(raw)), line: gate, details: [] };
  // A tool nobody knows: its own words, and all it was given.
  const words = text(request.title), rest = Object.entries(raw).filter(([name]) => name !== "description" && name !== "reason");
  return over(words && !gate ? curly(shownText(words)) : "Allow this?", files && rest.length === 1 ? files : askValues(rest), joined([gate, own && `Tool: ${shownText(own)}`, said(text(raw.description) ?? text(raw.reason))]));
}
