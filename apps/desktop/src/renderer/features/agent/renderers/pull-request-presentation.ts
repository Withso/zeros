import { GitPullRequest } from "lucide-react";
import type { AgentToolMessage } from "../use-agent-session";
import type { EventMeta } from "./event-meta";

/** Zeros' own tool on another computer (engine/host/publish-tool.ts), as each agent spells it. */
const TITLES = new Set(["mcp__zeros__open_pull_request", "zeros:open_pull_request", "MCP open_pull_request", "zeros_open_pull_request"]);
const DONE = /^(Opened pull request|Pushed\. This branch already has pull request) #(\d+)(?:, which now has these commits)?: (https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+))$/m;

/**
 * The row of a pull request an agent asked for on another computer. Such a row never holds the call itself. One that
 * does is from this Mac or Cloud, where a person's own server may have the name.
 */
export function pullRequestMeta(tool: AgentToolMessage): EventMeta | null {
  if (tool.rawInput !== undefined || !TITLES.has(tool.title)) return null;
  const base = { Icon: GitPullRequest, expandable: true, tone: "ok" as const };
  if (tool.status === "failed") return { ...base, label: "Pull request not opened" };
  const said = (tool.content ?? []).map(item => item.type === "content" && item.content.type === "text" ? item.content.text : "").join("\n");
  const [, how, number, url, linked] = tool.status === "completed" && DONE.exec(said) || [];
  return url && number === linked
    ? { ...base, label: how!.startsWith("Opened") ? "Opened pull request" : "Updated pull request", link: { url, text: `#${number}` } }
    : { ...base, label: "Open pull request" };
}
