// The title and logo origin of the card that asks before a tool set to Ask
// runs (Cust-MCP-Chat #1). Shared by the Local engine's gateway and the cloud
// worker, so both chats word the card the same way.

/** Verbs whose object reads with "a"/"an": "create an issue". */
const COUNTED_VERBS = new Set([
  "add", "approve", "archive", "assign", "book", "cancel", "close", "comment", "create", "delete", "deploy",
  "describe", "download", "draft", "edit", "fetch", "find", "generate", "get", "make", "merge", "move",
  "open", "post", "publish", "read", "reject", "remove", "rename", "reply", "run", "schedule", "send",
  "start", "stop", "update", "upload", "view", "write",
]);
/** Verbs whose object reads as it is: "list issues", "search documentation". */
const PLAIN_VERBS = new Set(["browse", "list", "query", "search"]);
const DETERMINERS = new Set(["a", "an", "the", "this", "that", "my", "your", "our", "all", "any", "some", "every", "each", "one", "multiple", "several", "many"]);
const UNCOUNTED = new Set(["access", "code", "content", "data", "documentation", "feedback", "information", "info", "metadata", "status", "text"]);
const MAX_WORDS = 8;

/** "create_issue", "createIssue" or "Create issue" as words. */
function words(tool: string): string[] {
  const spaced = /\s/.test(tool.trim())
    ? tool
    : tool.replace(/[_\-.]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.trim().split(/\s+/).filter(Boolean);
}

/** A word as it reads mid-sentence: "Issue" → "issue"; "GitHub" and "PR" stay. */
function midSentence(word: string): string {
  return /^[A-Z][a-z]+$/.test(word) ? word.toLowerCase() : word;
}

function plural(word: string): boolean {
  const lower = word.toLowerCase();
  return lower.endsWith("s") && !/(ss|us|is)$/.test(lower);
}

function article(word: string): "a" | "an" {
  return /^(?:[aeio]|u(?!s|ni|r|ti))/i.test(word) ? "an" : "a";
}

/** "Linear wants to create an issue": the tool's title read as an action when
 * it starts with a known verb; otherwise "Linear wants to use <tool>". */
export function mcpToolAskTitle(server: string, tool: string): string {
  const parts = words(tool);
  const verb = parts[0]?.toLowerCase();
  if (!verb || parts.length < 2 || parts.length > MAX_WORDS || (!COUNTED_VERBS.has(verb) && !PLAIN_VERBS.has(verb))) {
    return `${server} wants to use ${tool}`;
  }
  const object = parts.slice(1).map(midSentence);
  const first = object[0]!, last = object.at(-1)!;
  const counted = COUNTED_VERBS.has(verb) && !DETERMINERS.has(first.toLowerCase()) && !/^\d/.test(first)
    && !plural(last) && !UNCOUNTED.has(last.toLowerCase());
  return `${server} wants to ${verb} ${counted ? `${article(first)} ` : ""}${object.join(" ")}`;
}

/** A remote server's origin for its logo; never its path or query, which can
 * hold a key. Null for anything but HTTP(S). */
export function mcpServerOrigin(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : null;
  } catch {
    return null;
  }
}
