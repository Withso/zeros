import { remoteSomeFilesText, type RemotePublishRequest } from "@zeros/protocol/remote-github";
import type { HandoverParts } from "../../../../../../shared/agent-handover";
import { MACHINE_SYSTEMS, shownText } from "../../../../../../shared/machine-text";
import { formatCommandTimeout, type LocalCommandApproval } from "../../local-command-card";
import { askCommand, askFile, askValues, bare, claudeTool, counted, gateIn, grants, joined, rightsView, said, scopeOf, toolTitle, type AskThing, type AskView } from "./ask-view";

// Asks that come with words of their own instead of an agent's request: from another computer, and for another one.

const ACTS: Record<string, string> = {
  "Run command": "run", Bash: "run", PowerShell: "run", Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit", Delete: "delete", Move: "move", Read: "read", Fetch: "page", WebFetch: "page", "Web search": "web", WebSearch: "web",
  Search: "search", Grep: "search", Glob: "search", List: "list", LS: "list",
};
/** The paths of several files stand in one text. A name with a comma in it stays one file. */
const pathsIn = (what: string) => what.split(/, (?=(?:\.|~)?\/|\.$|[A-Za-z]:\\)/);

const ownWords = "Agent's description: ";
/** The host shows a line break as its picture, because every detail is one line. */
const broken = (text: string) => text.replaceAll("\u240a", "\n").replaceAll("\u2409", "\t");
const valuesIn = (what: string | null): Record<string, unknown> | null => {
  try { const value: unknown = JSON.parse(what ?? ""); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
};

/** What another computer asks. The host writes `<action>: <what>` first, then one line for each detail (permission-text.ts). */
export function farView(title: string): AskView {
  const [first = "", ...rest] = title.split("\n"), cut = first.indexOf(": "), name = cut < 0 ? first : first.slice(0, cut), what = cut < 0 ? null : first.slice(cut + 2) || null, act = Object.hasOwn(ACTS, name) ? ACTS[name] : undefined;
  const folder = rest.find(line => line.startsWith("In: "))?.slice(4), described = rest.flatMap(line => line.startsWith(ownWords) ? [line.slice(ownWords.length)] : []), others = rest.filter(line => !line.startsWith("In: ") && !line.startsWith(ownWords));
  // What stands in front of a card on this computer comes first among the words there.
  const gate = gateIn(described[0] ?? ""), words = gate ? described.slice(1) : described;
  const line = joined([...words.map(said), folder && folder !== "." && `in ${shownText(folder.replace(/^\.\//, ""))}`, ...grants(others)]);
  const over = (title: string, thing: AskThing | null, more: string | null = joined([gate, line])): AskView => ({ title, thing, line: more, details: [] });
  const paths = what ? pathsIn(what) : [], files: AskThing | null = paths.length ? { kind: "files", files: paths.map(path => askFile(path)) } : null, asText: AskThing | null = what ? { kind: "text", text: shownText(broken(what), true) } : null;
  switch (what && act) {
    case "run": return over(gate ?? "Run this command?", askCommand(broken(what!)), line);
    case "edit": return over(counted("Apply this change?", "Apply # changes?", paths.length), files);
    case "delete": return over(counted("Delete this file?", "Delete # files?", paths.length), files);
    case "move": return over("Move this file?", files);
    case "read": return over(counted("Read this file?", "Read # files?", paths.length), files);
    case "page": return over("Open this page?", { kind: "site", address: bare(what!) });
    case "web": return over("Search the web?", asText);
    case "search": return over("Search the files?", asText);
    case "list": return over("List this folder?", { kind: "files", files: [askFile(what!, null, true)] });
  }
  const given = valuesIn(what), values = given ? askValues(Object.entries(given)) : asText;
  // Codex' wider rights, which the host has no name for.
  if (name === "Tool" && given?.permissions && Object.keys(given).every(key => key === "permissions" || key === "reason")) {
    const why = typeof given.reason === "string" && given.reason.trim() ? given.reason.trim() : null, rights = rightsView(scopeOf(given.permissions), why);
    if (rights) return rights;
  }
  const at = name.indexOf(" · "), claude = claudeTool(name), server = at > 0 ? name.slice(0, at) : claude?.server, tool = at > 0 ? name.slice(at + 3) : claude?.name;
  if (server && tool) {
    // The host sends the tool, whether it changes something, and the account after each other.
    const change = others.indexOf("Can make changes"), reads = others.indexOf("Read-only"), from = Math.max(change, reads), [account, ...left] = from < 0 ? [] : others.slice(from + 1);
    return {
      title: toolTitle(server, tool), sign: { name: server }, thing: values,
      line: joined([gate, claude && shownText(server), change >= 0 && "Can make changes", ...(from < 0 ? [...words.map(said), ...others.map(other => shownText(other))] : left.map(other => shownText(other)))]),
      details: account ? [["Account", shownText(account)]] : [],
    };
  }
  return over("Allow this?", values, joined([gate, `Tool: ${shownText(name)}`, line]));
}

/** Everything that this device signs comes from what it signs, and that files are left out is always said. */
export function pullRequestView({ project, pullRequest: { head, base, body, draft, title }, files: { committed, added, leftOut } }: RemotePublishRequest, workspaceId: string): AskView {
  return {
    title: "Open this pull request?", thing: { kind: "text", text: shownText(body.trim() ? `${title}\n\n${body.trim()}` : title, true) },
    line: joined([draft && "Draft", committed > 0 && `${committed} ${committed === 1 ? "file" : "files"}`, `into ${shownText(base)}`, leftOut.count > 0 && `${leftOut.count} left out`]),
    details: [["Goes to", shownText(project)], ...(head === `zeros/${workspaceId}` ? [] : [["From", shownText(head)]] as [string, string][]), ...(added.count ? [["New", shownText(remoteSomeFilesText(added))]] as [string, string][] : []), ...(leftOut.count ? [["Left out", shownText(remoteSomeFilesText(leftOut))]] as [string, string][] : [])],
  };
}

const SYSTEM = (platform: keyof typeof MACHINE_SYSTEMS) => /^(.+) \((.+)\)$/.exec(MACHINE_SYSTEMS[platform])!.slice(1) as [string, string];

/** A command for this Mac, another computer or another workspace. `from`: the chat that asks, where it isn't the open one. */
export function placeCommandView(request: LocalCommandApproval, from?: string): AskView {
  const { target, platform } = request, system = platform && SYSTEM(platform);
  const details: [string, string | undefined][] = [["What for", request.description], ["Why there", request.reason], ["Asked from", request.explicitFrom], ["Why so long", request.extendedTimeoutReason], ["System", system?.[0]],
    // A Mac's shell is the one everybody expects.
    ["Shell", platform === "darwin" ? undefined : system && system[1][0]!.toUpperCase() + system[1].slice(1)]];
  return {
    title: `Run ${target ? "in" : "on"} ${shownText(request.macName)}?`, thing: askCommand(request.command),
    line: joined([from && shownText(from), request.cwd ? shownText(request.cwd) : target ? "Project folder" : "Home folder", formatCommandTimeout(request.timeoutMs), target?.asleep && "wakes up first"]),
    details: details.flatMap(([name, value]) => value?.trim() ? [[name, said(value.trim())!] as [string, string]] : []),
  };
}

const AFTER: Record<NonNullable<HandoverParts["goesOn"]>, string> = { here: "This chat goes on by itself", computer: "This chat goes on by itself, while Zeros is open here", cloud: "This chat goes on by itself, and wakes its workspace" };
/** Work for an agent in another place. That nobody is asked there stands on the card itself. */
export function handoverView({ computer, cloud, text, repository, chat, start, owner, alone, goesOn }: HandoverParts): AskView {
  const there = cloud ? "Cloud" : shownText(computer), agent = start && shownText(start.agent);
  const details: [string, string | null | undefined | false][] = [["Effort", start?.effort], ["Model", start && start.model === null && "The default one"], ["Starts from", start?.from], ["Organization", owner],
    ["Sign-in", cloud ? agent ? `Your ${agent} one in Cloud` : "Yours in Cloud" : `The ${agent ? `${agent} ` : ""}one on ${there}`], ["After that", goesOn && AFTER[goesOn]]];
  return {
    title: `Hand this to ${there}?`, thing: { kind: "text", text: shownText(text, true) },
    line: joined([start ? `${shownText(start.model ?? start.agent)} · ${start.workspace} workspace${repository ? ` in ${shownText(repository)}` : ""}` : chat?.name ? `In the chat “${shownText(chat.name)}”` : "In an earlier chat", alone && "works without asking"]),
    details: details.flatMap(([name, value]) => value ? [[name, shownText(value)] as [string, string]] : []),
  };
}
/** Whether agents may go on here by themselves. */
export const goOnView = (times: number): AskView => ({ title: "Keep passing work on?", thing: null, line: `${times} times without you`, details: [] });
