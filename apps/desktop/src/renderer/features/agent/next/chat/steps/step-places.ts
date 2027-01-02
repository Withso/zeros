// Steps that reach beyond this chat: other chats, workspaces, computers and
// Cloud. The place or the chat is a grey pill, and what was written to it stands
// behind. Its name is looked up where the step only has a number.

import { Laptop, MessageSquareText, Moon, Server } from "lucide-react";
import { LOCAL_ORCHESTRATION_TOOL_SERVER, parseLocalLink, type LocalCommand, type LocalLinkScheme } from "@zeros/protocol/local-orchestration";
import type { WorkspaceOperation } from "@zeros/protocol/workspace-tools";
import type { AgentToolMessage } from "../../../use-agent-session";
import { handoverRow, type HandoverRow } from "../../../renderers/handover-presentation";
import { localCliPresentation } from "../../../renderers/local-cli-presentation";
import { toolRecord } from "../../../renderers/native-tool-presentation";
import { localCommandCall, productToolCall, toolResultText, workspaceToolCall, workspaceToolMeta, workspaceToolResult } from "../../../renderers/workspace-tool-presentation";
import { field, oneLine } from "./step-input";
import type { StepEnd, StepState } from "./step-end";
import { say, type StepIs, type StepRef, type Verb } from "./step-is";

export type PlaceWords = Partial<StepEnd> & Omit<StepIs, keyof StepEnd>;

const LOOK_AT: Verb = ["Looked at", "Looking at", "Look at"];
const STARTED: Verb = ["Started", "Starting", "Start"];
const SENT: Verb = ["Message sent to", "Sending a message to", "Send a message to"];
const WAITED: Verb = ["Waited for", "Waiting for", "Wait for"];
const STOPPED: Verb = ["Stopped", "Stopping", "Stop"];
const ITSELF: Verb = ["Looked around", "Looking around", "Look around"];

type About = "chat" | "workspace" | "none";
interface Said { verb: Verb; about: About; itself?: true; sign?: typeof MessageSquareText }
const on = (about: About, verb: Verb, sign?: Said["sign"]): Said => ({ verb, about, ...(sign && { sign }) });
const itself = (verb: Verb = ITSELF): Said => ({ verb, about: "none", itself: true });

const OPERATIONS: Record<WorkspaceOperation, Said> = {
  "repository.list": itself(["Looked for repos", "Looking for repos", "Look for repos"]),
  "model.list": itself(["Looked for models", "Looking for models", "Look for models"]),
  "workspace.list": itself(["Looked for workspaces", "Looking for workspaces", "Look for workspaces"]),
  "session.list": itself(["Looked for chats", "Looking for chats", "Look for chats"]),
  "permission.check": itself(["Checked its access", "Checking its access", "Check its access"]),
  "artifact.list": itself(["Looked for files", "Looking for files", "Look for files"]),
  "decision.list": itself(["Looked for questions", "Looking for questions", "Look for questions"]),
  "events.subscribe": itself(["Followed a chat", "Following a chat", "Follow a chat"]),
  "events.next": itself(["Looked for news", "Looking for news", "Look for news"]),
  "workspace.get": on("workspace", LOOK_AT),
  "workspace.create": on("workspace", STARTED),
  "workspace.rename": on("workspace", ["Renamed", "Renaming", "Rename"]),
  "workspace.archive": on("workspace", ["Archived", "Archiving", "Archive"]),
  "workspace.unarchive": on("workspace", ["Brought back", "Bringing back", "Bring back"]),
  "workspace.wake": on("workspace", ["Woke up", "Waking up", "Wake up"]),
  "workspace.sleep": on("workspace", ["Put to sleep", "Putting to sleep", "Put to sleep"], Moon),
  "session.create": on("chat", STARTED),
  "session.status": on("chat", LOOK_AT),
  "session.cancel": on("chat", STOPPED),
  "session.wait": on("chat", WAITED),
  "message.list": on("chat", LOOK_AT),
  "message.get": on("chat", LOOK_AT),
  "message.send": on("chat", SENT),
  "message.forward": on("chat", SENT),
  "artifact.share": on("none", ["Shared a file", "Sharing a file", "Share a file"]),
  "artifact.get": on("none", ["Read a shared file", "Reading a shared file", "Read a shared file"]),
  "decision.create": on("chat", ["Asked", "Asking", "Ask"]),
  "decision.resolve": on("chat", ["Answered", "Answering", "Answer"]),
};

const COMMANDS: Record<LocalCommand | "help", Said> = {
  help: itself(["Read the help", "Reading the help", "Read the help"]),
  whoami: itself(["Checked who it is", "Checking who it is", "Check who it is"]),
  models: OPERATIONS["model.list"],
  "repo.list": OPERATIONS["repository.list"],
  "drive.list": itself(["Looked in Drive", "Looking in Drive", "Look in Drive"]),
  "drive.status": itself(["Checked Drive", "Checking Drive", "Check Drive"]),
  "drive.history": itself(["Looked at older versions", "Looking at older versions", "Look at older versions"]),
  "drive.undo": itself(["Looked for deleted files", "Looking for deleted files", "Look for deleted files"]),
  "drive.search": on("none", ["Searched Drive", "Searching Drive", "Search Drive"]),
  "drive.get": on("none", ["Read from Drive", "Reading from Drive", "Read from Drive"]),
  "drive.save": on("none", ["Saved to Drive", "Saving to Drive", "Save to Drive"]),
  "drive.add": on("none", ["Saved to Drive", "Saving to Drive", "Save to Drive"]),
  "drive.delete": on("none", ["Moved to the bin", "Moving to the bin", "Move to the bin"]),
  "drive.restore": on("none", ["Brought back from the bin", "Bringing back from the bin", "Bring back from the bin"]),
  "workspace.list": OPERATIONS["workspace.list"],
  "workspace.status": OPERATIONS["workspace.get"],
  "workspace.create": OPERATIONS["workspace.create"],
  "workspace.rename": OPERATIONS["workspace.rename"],
  "workspace.set-status": on("workspace", ["Set the status of", "Setting the status of", "Set the status of"]),
  "workspace.archive": OPERATIONS["workspace.archive"],
  "chat.list": OPERATIONS["session.list"],
  "chat.search": on("none", ["Searched the chats", "Searching the chats", "Search the chats"]),
  "chat.create": OPERATIONS["session.create"],
  "chat.status": OPERATIONS["session.status"],
  "chat.wait": OPERATIONS["session.wait"],
  "chat.messages": OPERATIONS["message.list"],
  "chat.cancel": OPERATIONS["session.cancel"],
  "chat.follow": OPERATIONS["events.subscribe"],
  "chat.unfollow": itself(["Stopped following a chat", "Stopping to follow a chat", "Stop following a chat"]),
  "message.send": OPERATIONS["message.send"],
  "card.list": OPERATIONS["decision.list"],
  "card.answer": on("none", ["Answered a question", "Answering a question", "Answer a question"]),
  link: on("chat", LOOK_AT),
};

const WITHOUT: Record<Exclude<About, "none">, string> = { chat: "a chat", workspace: "a workspace" };

function words({ verb, about, itself: own, sign }: Said, state: StepState, refs: StepRef[], what?: string): PlaceWords {
  const name = say(verb, state);
  return {
    Icon: sign ?? MessageSquareText,
    // Without a name to show, the line still says what it was about.
    name: about !== "none" && !refs.length ? `${name} ${WITHOUT[about]}` : name,
    ...(refs.length && about !== "none" ? { refs } : {}),
    ...(what ? { what } : {}),
    ...(own ? { itself: true as const } : {}),
  };
}

/** The steps of this kind, or null for any other. */
export function placeWords(tool: AgentToolMessage, state: StepState, scheme?: LocalLinkScheme | null): PlaceWords | null {
  const command = scheme ? localCliPresentation(tool, scheme) : null;
  if (command) return fromCommand(command, state);
  const handover = handoverRow(tool);
  if (handover) return fromHandover(tool, handover, state);
  if (localCommandCall(tool)) return fromMac(tool, state);

  const call = workspaceToolCall(tool) ?? productToolCall(tool, LOCAL_ORCHESTRATION_TOOL_SERVER);
  if (call?.name === "ListWorkspaceTools") return words(itself(["Looked for its tools", "Looking for its tools", "Look for its tools"]), state, []);
  if (call?.name !== "CallWorkspaceTool") return null;
  const operation = call.args.operation;
  if (typeof operation !== "string" || !Object.hasOwn(OPERATIONS, operation)) return words(itself(), state, []);
  const said = OPERATIONS[operation as WorkspaceOperation], input = toolRecord(call.args.input);
  const reply = state === "works" ? {} : workspaceToolResult(tool), made = toolRecord(reply.data);
  // The tool can answer that it didn't work and still end well.
  const failed = reply.ok === false && state === "done";
  const ref = refOf(said.about, { ...input, ...made }, operation.endsWith(".create") ? input : {});
  return {
    ...(failed ? { state: "failed" as const, why: oneLine(field(reply.error, "message"), 120) ?? "Failed" } : {}),
    ...words(said, failed ? "failed" : state, ref ? [ref] : [], operation === "message.send" ? oneLine(field(input, "text")) : undefined),
  };
}

function refOf(about: About, known: Record<string, unknown>, asked: Record<string, unknown>): StepRef | null {
  if (about === "none") return null;
  const id = field(known, about === "chat" ? "sessionId" : "workspaceId"), href = field(known, "link");
  const name = oneLine(field(asked, "name") ?? field(known, "name"), 120);
  if (!id && !href && !name) return null;
  return { kind: about, ...(id && { id }), ...(href && parseLocalLink(href) && { href }), ...(name && { name }), ...(field(known, "agent") && { agentId: field(known, "agent") }) };
}

function fromCommand(command: NonNullable<ReturnType<typeof localCliPresentation>>, state: StepState): PlaceWords {
  const said = COMMANDS[command.command];
  const refs = command.targets.flatMap(({ href, fallback }): StepRef[] => {
    const kind = parseLocalLink(href)?.kind;
    return kind === "chat" || kind === "workspace" ? [{ kind, href, ...(fallback && { name: fallback.title, agentId: fallback.agentId }) }] : [];
  });
  // A new chat names itself, not the workspace around it.
  const about = refs.filter(({ kind }) => kind === said.about);
  const shown = command.command === "link" ? refs : about.length ? about : refs;
  return words(said, state, shown, command.command === "message.send" ? oneLine(command.message) : undefined);
}

/** Work that was given to another computer or to Cloud. */
function fromHandover(tool: AgentToolMessage, row: HandoverRow, state: StepState): PlaceWords {
  const { computer, operation, chatId } = row, reply = state === "works" ? {} : workspaceToolResult(tool);
  if (!computer) {
    const lists = operation === "computer.list" || /listed$/i.test(row.label(""));
    return lists ? words(itself(["Looked for computers", "Looking for computers", "Look for computers"]), state, [])
      : { Icon: Server, name: say(["Asked another computer", "Asking another computer", "Ask another computer"], state) };
  }
  const failed = reply.ok === false || state === "failed", said = failed ? "failed" as const : state;
  const ended = failed ? { state: "failed" as const, why: reasonFrom(row) } : {};
  const refs: StepRef[] = chatId ? [{ kind: "chat", chatId, ...(row.name && row.name !== "Untitled" && { name: row.name }), agentId: row.agentId ?? null }] : [];
  const begins = operation === "session.create" || !refs.length;
  if (begins) return { ...ended, Icon: Server, name: say(["Asked {computer}", "Asking {computer}", "Ask {computer}"], said), computer, ...(refs.length && { refs }) };
  return { ...ended, ...words(OPERATIONS[operation as WorkspaceOperation] ?? OPERATIONS["session.status"], said, refs,
    operation === "message.send" ? oneLine(field(toolRecord(toolRecord(toolRecord(tool.rawInput).arguments ?? toolRecord(tool.rawInput).args ?? tool.rawInput).input), "text")) : undefined), computer };
}

/** "Work not handed to X · Not connected" holds the short reason behind the dot. */
function reasonFrom(row: HandoverRow): string {
  const reason = row.label("").split(" · ")[1]?.trim();
  return !reason ? "Failed" : reason === "Not connected" ? "Offline" : reason;
}

const MAC_ENDINGS: Record<string, StepEnd> = {
  denied: { state: "refused", why: "You said no" },
  approval_timed_out: { state: "refused", why: "No answer in time" },
  cancelled: { state: "done", why: "Stopped" },
  interrupted: { state: "done", why: "Interrupted" },
  command_timed_out: { state: "failed", why: "Took too long" },
  mac_not_connected: { state: "failed", why: "Mac not connected" },
  no_target: { state: "failed", why: "No Mac to run on" },
  disabled: { state: "failed", why: "Turned off on this Mac" },
};

/** A command on the person's own Mac, on another computer or in another workspace. What it's for is its name. */
function fromMac(tool: AgentToolMessage, state: StepState): PlaceWords {
  const meta = workspaceToolMeta(tool)!;
  const said = { Icon: Laptop, name: meta.label, ...(meta.target ? { what: meta.target } : {}) };
  if (state === "works") return said;
  const text = toolResultText(tool), line = (key: string) => new RegExp(`^${key}: (.+)$`, "m").exec(text)?.[1]?.trim();
  const outcome = line("outcome"), exit = line("exit code"), error = line("error");
  const end: StepEnd | undefined = outcome === "completed" ? exit && exit !== "0" ? { state: "failed", why: `Ended with code ${exit}` } : { state: "done" }
    : outcome === "failed" ? { state: "failed", why: error === "cwd_not_found" ? "Folder not found" : error === "workspace_not_started" ? "The workspace didn’t wake up" : "Couldn’t start" }
    : outcome && Object.hasOwn(MAC_ENDINGS, outcome) ? MAC_ENDINGS[outcome] : undefined;
  return { ...said, ...end };
}
