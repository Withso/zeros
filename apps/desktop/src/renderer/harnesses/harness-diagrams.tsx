// Mermaid blocks in the production AgentChat and, with ?file, in the real file
// viewer beside it. ?cloud runs both for a cloud workspace, ?many=N adds N
// older turns with a diagram each, ?kinds shows code blocks, ?cards shows visualization cards,
// ?cards=colors shows the pie and author colors, ?theme=light.
// `window.diagrams` streams a reply and changes the file.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { visualizationPrefix } from "@zeros/protocol/visualize";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { AgentMessage } from "../features/agent/use-agent-session";
import type { SessionsActions } from "../features/agent/sessions-context";
import type { ThemeColorInput } from "../shared/theme/theme-generator";
import { setColorTheme, setPrefs } from "../shared/theme/store";
import { cloudScopedId, cloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { RuntimeClient } from "../platform/bridge/ws-client";

const params = new URLSearchParams(location.search);
const cloud = params.has("cloud");
localStorage.clear();
setPrefs({ mode: params.get("theme") === "light" ? "light" : "dark" });

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloud ? cloudWorkspaceKey(target) : "/Users/dev/zeros/workspaces/example/amber";
const chatId = cloud ? cloudScopedId(target, "chat-diagrams") : "chat-diagrams";

const fence = (code: string) => "```mermaid\n" + code + "\n```";
const signIn = `flowchart TD
  A[Login page] --> B[Callback]
  B --> C{Session valid?}
  C -- yes --> D[Save session]
  D --> E[Home]
  C -- no --> A`;
const kinds: Record<string, string> = {
  "Its own colours": "flowchart LR\n  A[Light box] --> B[Dark box] --> C[Plain box]\n  classDef light fill:moccasin,stroke:orangered\n  classDef dark fill:midnightblue,stroke:slateblue\n  class A light\n  class B dark",
  Sequence: "sequenceDiagram\n  participant U as User\n  U->>+App: Sign in\n  Note over App: checks\n  alt valid\n    App-->>-U: Home\n  else not valid\n    App-->>U: Login\n  end",
  Class: "classDiagram\n  class Shape{\n    <<interface>>\n    +draw()\n  }\n  Shape <|.. Circle",
  State: "stateDiagram-v2\n  state check <<choice>>\n  [*] --> check\n  check --> Ok: valid\n  check --> Bad: not valid",
  Entities: "erDiagram\n  USER ||--o{ SESSION : has\n  USER {\n    int id PK\n    string name\n  }",
  Plan: "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section Build\n  First :done, a1, 2026-01-01, 5d\n  Second :active, a2, after a1, 4d\n  Third :crit, after a2, 3d",
  Pie: "pie title Pets\n  \"Dogs\" : 38\n  \"Cats\" : 30\n  \"Birds\" : 12\n  \"Fish\" : 9",
  "Mind map": "mindmap\n  root((Zeros))\n    Chat\n      Find\n    Files\n      Preview\n    Review",
  Timeline: "timeline\n  title History\n  2024 : Start\n  2025 : Beta : Alpha\n  2026 : Release",
  Journey: "journey\n  title My day\n  section Work\n    Make tea: 5: Me\n    Do work: 1: Me, Cat",
  Git: "gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev",
  Quadrant: "quadrantChart\n  title Reach\n  x-axis Low --> High\n  y-axis Low --> High\n  First: [0.3, 0.6]\n  Second: [0.7, 0.2]",
  Chart: "xychart-beta\n  title \"Sales\"\n  x-axis [jan, feb, mar]\n  bar [5, 6, 7]\n  line [4, 6, 8]",
  "Asks for its own theme": "%%{init: {'theme':'forest','flowchart':{'htmlLabels':true}}}%%\nflowchart LR\n  accTitle: How a build runs\n  A[One] --> B[Two]\n  click A \"https://example.com?a=1&b=2\"",
  "A mistake": "flowchart TD\n  A[Login --> B",
  Blank: " ",
};
const readme = `# Zeros web\n\nThe web app and its sign-in.\n\n## How sign-in works\n\n${fence(signIn)}\n\nThe callback saves the session before it redirects, because Safari drops a cookie that arrives after a redirect.\n\n## Start it\n\n\`\`\`sh\npnpm install\npnpm dev --filter web\n\`\`\`\n`;

let clock = 1;
const at = () => ({ createdAt: ++clock, updatedAt: clock, settledAt: clock });
const user = (id: string, text: string) => ({ id, kind: "text", role: "user", text, ...at() }) as AgentMessage;
const say = (id: string, text: string) => ({ id, kind: "text", role: "agent", text, ...at() }) as AgentMessage;
const paragraph = "The parser reads one line at a time and keeps the place it stopped at. ".repeat(6);
const older = Array.from({ length: Number(params.get("many") ?? 0) }, (_, index) => [
  user(`old-user-${index}`, `Question ${index}`),
  say(`old-${index}`, `Answer ${index}. ${paragraph}\n\n${fence(signIn.replace("Login page", `Login page ${index}`))}\n\nAfter diagram ${index}. ${paragraph}`),
]).flat();
const colors = params.get("cards") === "colors";
const cards = colors ? {
  Pie: 'pie title Time by task\n"Design" : 20\n"Build" : 18\n"Review" : 15\n"Test" : 12\n"Plan" : 10\n"Research" : 9\n"Support" : 7\n"Docs" : 5\n"Other" : 4',
  "Grey on white": "flowchart TD\n  A[Start<br/>here] --> B[Review] --> C[Publish]\n  classDef step fill:white,color:grey\n  class A,B,C step",
  "White on steelblue": "flowchart TD\n  A[Build] --> B{Tests pass?}\n  B -- Yes --> C[Ship]\n  B -- No --> D[Revise]\n  classDef step fill:steelblue,color:white\n  class A,B,C,D step",
} : {
  "Mind map": kinds["Mind map"], Pie: kinds.Pie, Timeline: kinds.Timeline, Plan: kinds.Plan, Flowchart: signIn,
  Journey: kinds.Journey, Sequence: kinds.Sequence, State: "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running: start", Class: "classDiagram\n  Shape <|-- Circle", Entities: kinds.Entities,
  Git: kinds.Git, Quadrant: kinds.Quadrant, Chart: kinds.Chart, Kanban: "kanban\n  Todo\n    [Write docs]\n  Done\n    [Ship it]",
};
const messages: AgentMessage[] = params.has("cards")
  ? [user("u", "Show the diagrams."), {
    id: "report", kind: "tool", toolCallId: "report", toolKind: "mcp", status: "completed",
    title: "mcp__zeros_workspace__visualize_present", rawInput: {}, ...at(),
    rawOutput: visualizationPrefix + JSON.stringify({
      version: 1, title: "Diagrams", columns: [], rows: [], layout: colors ? "dashboard" : "report",
      blocks: Object.entries(cards).map(([title, source]) => ({ kind: "mermaid", title, source, width: colors ? "third" : "half" })),
    }),
  } as AgentMessage]
  : params.has("kinds")
  ? [user("u", "One of each, please."), say("a", Object.entries(kinds).map(([name, code]) => `${name}:\n\n${fence(code)}`).join("\n\n"))]
  : [...older, user("u", "How does sign-in work now? Draw it."),
    { id: "t", kind: "tool", toolCallId: "t", toolKind: "read", title: "Read", status: "completed", rawInput: { path: "src/auth/callback.ts" },
      rawOutput: [{ type: "text", text: "save(session);" }], ...at() } as AgentMessage,
    say("a", `The callback saves the session first and redirects second:\n\n${fence(signIn)}\n\nBefore the fix, the redirect came first, so Safari dropped the cookie.`)];

const file = { content: readme };
const read = () => ({ kind: "text", path: "README.md", content: file.content, bytes: file.content.length });
window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async (command: string) => command === "read_file" ? read() : null } as never;
const { setActiveBridge } = await import("../platform/bridge/active-bridge");
const agents = [{ id: "claude", name: "Claude", installed: true, authenticated: true, version: "1.0.0", description: "" }];
setActiveBridge({
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected", statusForWorkspace: () => "connected", onStatusChange: () => () => {}, onWorkspaceStatusChange: () => () => {},
  forceReconnect: async () => {}, on: () => () => {}, send: () => {},
  request: async ({ type, op }: { type: string; op?: string }) => {
    if (type === "AGENT_LIST_AGENTS") return { type: "AGENT_AGENTS_LIST", agents };
    const result = op === "file.read" ? read()
      : op === "codeReview.list" ? { workspaceId: folder, threads: [], partial: false }
      : op === "git.status" ? { staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null }
      : op === "workspace.list" ? [] : {};
    return { type: "WORKSPACE_RESPONSE", op, result };
  },
} as unknown as RuntimeClient);

const { AgentChat } = await import("../features/agent/agent-chat");
const { ActionsCtx } = await import("../features/agent/sessions-context");
const { useChatSession } = await import("../features/agent/sessions-hooks");
const { BLANK, useSessionsStore } = await import("../features/agent/sessions-store");
const { closeActivityForSession } = await import("../features/agent/session-close-lifecycle");
const { loadAgents } = await import("../features/agent/agents-cache");
const { FileViewer } = await import("../shell/workbench/tabs/file-viewer");
const { invalidateWorkspaceFileData } = await import("../shell/workspace-file-data-cache");
const { useWorkspaceStore } = await import("../state/workspace-store");
const { TooltipProvider } = await import("../shared/ui/primitives");

useWorkspaceStore.setState({ activeChatId: chatId, activePage: "workspace", chats: [{ id: chatId, folder, agentId: "claude", agentName: "Claude",
  title: "Fix the login loop", model: "claude-opus-5-6", effort: "high", permissionMode: "auto", createdAt: 1, updatedAt: 1 }] });
useSessionsStore.getState().setSession(chatId, { ...BLANK, agentId: "claude", agentName: "Claude", cwd: folder, status: "ready",
  sessionId: chatId, executionId: chatId, transcriptState: "resident", hasTranscript: true, messages });

const session = () => useSessionsStore.getState().sessions[chatId];
const patch = (change: object) => useSessionsStore.getState().patchSession(chatId, change);
let refresh = () => {};
let hide = (_hidden: boolean) => {};
Object.assign(window, {
  diagrams: {
    signIn, fence,
    theme: (mode: "dark" | "light") => setPrefs({ mode }),
    ownColors: (theme: ThemeColorInput | null) => setColorTheme(theme),
    prompt: (text: string) => patch({ status: "streaming", messages: [...session().messages, user("live-user", text),
      { ...say("live", ""), createdAt: Date.now(), phase: "final_answer" } as AgentMessage] }),
    write: (text: string) => patch({ messages: session().messages.map((message) =>
      message.id === "live" && message.kind === "text" ? { ...message, text: message.text + text } : message) }),
    done: () => patch({ status: "ready" }),
    edit(content: string) {
      file.content = content;
      invalidateWorkspaceFileData(folder);
      refresh();
    },
    hide: (hidden: boolean) => hide(hidden),
  },
});

const actions = {
  getSession: (id: string) => useSessionsStore.getState().sessions[id],
  getCloseActivity: (id: string) => closeActivityForSession(useSessionsStore.getState().sessions[id], { localSendInFlight: false, queuedCount: 0 }),
  getSendGeneration: () => 0, prepareForSend: () => null, listAgents: async () => agents, hydrateChat: async () => {}, ensureSession: async () => {},
  updateConfig: () => {}, holdQueue: () => {}, releaseQueue: () => {},
} satisfies Partial<SessionsActions>;
await loadAgents(actions.listAgents);

function Chat({ active }: { active: boolean }) {
  return <AgentChat chatId={chatId} session={useChatSession(chatId)} surfaceActive={active} onBack={() => {}} />;
}
function Harness() {
  const [hidden, setHidden] = useState(false);
  const [revision, setRevision] = useState(0);
  hide = setHidden;
  refresh = () => setRevision((last) => last + 1);
  return <ActionsCtx.Provider value={actions as unknown as SessionsActions}>
    <TooltipProvider delayDuration={100}>
      <main className="bg-bg1 text-fg1 flex h-screen">
        <div data-pane-root="" className={hidden ? "hidden" : "flex min-w-0 flex-1 flex-col"} {...(hidden ? { inert: "" } : {})}>
          <Chat active={!hidden} />
        </div>
        {params.has("file") && <aside className="border-border1 min-w-0 flex-1 border-l">
          <FileViewer tabId="readme" active cwd={folder} path="README.md" fileEditor workspaceId={folder} refreshKey={revision} />
        </aside>}
      </main>
    </TooltipProvider>
  </ActionsCtx.Provider>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
