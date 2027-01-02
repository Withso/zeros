import { remoteSomeFilesText, type RemotePublishRequest } from "@zeros/protocol/remote-github";
import { MACHINE_SYSTEMS, shownText } from "../../../../../../shared/machine-text";
import { formatCommandTimeout, type LocalCommandApproval } from "../../local-command-card";
import { askCommand, askFile, askValues, bare, counted, grants, joined, said, toolTitle, type AskThing, type AskView } from "./ask-view";

// Asks that come with words of their own instead of an agent's request: from another computer, and for another one.

const ACTS: Record<string, string> = {
  "Run command": "run", Bash: "run", PowerShell: "run", Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit", Delete: "delete", Move: "move", Read: "read", Fetch: "page", WebFetch: "page", "Web search": "web", WebSearch: "web",
  Search: "search", Grep: "search", Glob: "search", List: "list", LS: "list",
};
/** The paths of several files stand in one text. A name with a comma in it stays one file. */
const pathsIn = (what: string) => what.split(/, (?=(?:\.|~)?\/|\.$|[A-Za-z]:\\)/);

/** What another computer asks. The host writes `<action>: <what>` first, then one line for each detail (permission-text.ts). */
export function farView(title: string): AskView {
  const [first = "", ...rest] = title.split("\n"), cut = first.indexOf(": "), name = cut < 0 ? first : first.slice(0, cut), what = cut < 0 ? null : first.slice(cut + 2) || null, act = Object.hasOwn(ACTS, name) ? ACTS[name] : undefined;
  const folder = rest.find(line => line.startsWith("In: "))?.slice(4), words = rest.flatMap(line => line.startsWith("Agent's description: ") ? [line.slice(21)] : []), others = rest.filter(line => !line.startsWith("In: ") && !line.startsWith("Agent's description: "));
  const line = joined([...words.map(said), folder && folder !== "." && `in ${shownText(folder.replace(/^\.\//, ""))}`, ...grants(others)]);
  const over = (title: string, thing: AskThing | null, sign?: AskView["sign"]): AskView => ({ title, ...(sign && { sign }), thing, line, details: [] });
  const paths = what ? pathsIn(what) : [], files: AskThing | null = paths.length ? { kind: "files", files: paths.map(path => askFile(path)) } : null, asText: AskThing | null = what ? { kind: "text", text: shownText(what) } : null;
  switch (what && act) {
    case "run": return over("Run this command?", askCommand(what!));
    case "edit": return over(counted("Apply this change?", "Apply # changes?", paths.length), files);
    case "delete": return over(counted("Delete this file?", "Delete # files?", paths.length), files);
    case "move": return over("Move this file?", files);
    case "read": return over(counted("Read this file?", "Read # files?", paths.length), files);
    case "page": return over("Open this page?", { kind: "site", address: bare(what!) });
    case "web": return over("Search the web?", asText);
    case "search": return over("Search the files?", asText);
    case "list": return over("List this folder?", { kind: "files", files: [askFile(what!, null, true)] });
  }
  const values = (() => { try { const value: unknown = JSON.parse(what ?? ""); return value && typeof value === "object" && !Array.isArray(value) ? askValues(Object.entries(value)) : asText; } catch { return asText; } })();
  const at = name.indexOf(" · ");
  if (at > 0) return over(toolTitle(name.slice(0, at), name.slice(at + 3)), values, { name: name.slice(0, at) });
  return { ...over("Allow this?", values), line: joined([`Tool: ${shownText(name)}`, line]) };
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
    title: `Run ${target ? "in" : "on"} ${request.macName}?`, thing: askCommand(request.command),
    line: joined([from, request.cwd ?? (target ? "Project folder" : "Home folder"), formatCommandTimeout(request.timeoutMs), target?.asleep && "wakes up first"]),
    details: details.flatMap(([name, value]) => value?.trim() ? [[name, said(value.trim())!] as [string, string]] : []),
  };
}
