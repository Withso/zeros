// Find in the production AgentChat, Local or cloud (?cloud): folded steps, a
// diff, a sub-agent, a long prompt, and a thousand older messages that only the
// synthetic engine holds. `window.chatFind` drives streaming and reads the log.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { EditorView } from "@codemirror/view";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { AgentMessage } from "../features/agent/use-agent-session";
import type { LeadingPrompt } from "../features/agent/transcript-leading-prompt";
import type { SessionsActions } from "../features/agent/sessions-context";
import { setPrefs } from "../shared/theme/store";
import { cloudScopedId, cloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { RuntimeClient } from "../platform/bridge/ws-client";

const params = new URLSearchParams(location.search);
const cloud = params.has("cloud");
localStorage.clear();
setPrefs({ mode: params.get("theme") === "light" ? "light" : "dark" });

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloud ? cloudWorkspaceKey(target) : "/Users/dev/zeros/workspaces/example/amber";
const scoped = (id: string) => cloud ? cloudScopedId(target, id) : id;
const chatIds = [scoped("chat-find"), scoped("chat-other")];

let clock = 1;
const at = () => ({ createdAt: ++clock, updatedAt: clock, settledAt: clock });
const user = (id: string, text: string) => ({ id, kind: "text", role: "user", text, ...at() }) as AgentMessage;
const say = (id: string, text: string) => ({ id, kind: "text", role: "agent", text, ...at() }) as AgentMessage;
const tool = (id: string, toolKind: string, title: string, rawInput: unknown, rawOutput: unknown, more: object = {}) =>
  ({ id, kind: "tool", toolCallId: id, toolKind, title, status: "completed", rawInput, rawOutput, ...at(), ...more }) as AgentMessage;

const older: AgentMessage[] = Array.from({ length: Number(params.get("older") ?? 0) }, (_, index) => {
  const turn = Math.floor(index / 4);
  if (index % 4 === 0) return user(`old-${index}`, index === 0 ? "Start here: write the marmalade guide." : `Older question ${turn}`);
  if (index % 4 === 1) return tool(`old-${index}`, "execute", "Bash", { command: `pnpm vitest run part-${turn}` }, { exitCode: 0, output: `part ${turn} passed` });
  if (index % 4 === 2) return tool(`old-${index}`, "read", "Read", { path: `src/part-${turn}.ts` }, [{ type: "text", text: "source" }]);
  // One answer is many screens long.
  if (turn === 200) return say(`old-${index}`, Array.from({ length: 300 }, (_, line) =>
    `${line === 270 ? "The kiwano is here." : `Line ${line}.`} The parser reads one line at a time.`).join("\n\n"));
  return say(`old-${index}`, `Older answer ${turn}. ${"The parser reads one line at a time. ".repeat(6)}`);
});

const messages: AgentMessage[] = [
  { ...user("c0", "Create a pull request"), autoAction: "create-pr", segments: [
    { type: "text", text: "Tell the pangolin about " }, { type: "mention", label: "callback.ts", path: "src/auth/callback.ts", kind: "file" },
  ] } as AgentMessage,
  user("c1", "People who sign in on Safari land back on the login page. Find out why and fix it."),
  tool("c2", "read", "Read", { path: "src/auth/callback.ts" }, [{ type: "text", text: "source" }]),
  tool("c3", "search", "Grep", { pattern: "set-cookie" }, "src/auth/session.ts"),
  tool("c4", "edit", "Edit", { file_path: "src/auth/callback.ts",
    old_string: "redirect(home);\nsave(session);", new_string: "save(session);\n// The cookie comes first.\nredirect(home);" }, null),
  tool("c5", "execute", "Bash", { command: "pnpm vitest run auth" }, { exitCode: 0, output: "auth.test.ts\nzanzibar suite: 18 passed" }),
  say("c6", "The loop is fixed. Safari dropped the session cookie because it was set after the redirect, so the login page opened again.\n\nThe callback now saves the session first and redirects second. All 18 sign-in tests pass."),
  user("c7", `Pick how long people stay signed in. ${"Write down the reason for the choice in the guide. ".repeat(60)}Finish with the word quokka.`),
  tool("c8", "agent", "Agent", { description: "Check the limits", prompt: "Compare the common session limits.", subagent_type: "general-purpose" },
    "Thirty days is common. The narwhal report has the rest."),
  tool("c8a", "execute", "Bash", { command: "cat limits.md" }, { exitCode: 0, output: "wombat: 30 days" }, { parentToolId: "c8" }),
  say("c10", "I went with **30 days**, and wrote the reason in the sign-in guide.\n\n| Where | How long |\n| --- | --- |\n| Session cookie | 30 days |\n| Remembered device | 90 days |\n\n```ts\nexport const cookieDays = 30;\n```\n\nBanks use shorter limits, but this app holds no payment details."),
  user("c11", "Does this work for people who sign in with their company account?"),
  tool("c12", "search", "Grep", { pattern: "company" }, "src/auth/sso.ts"),
  say("c14", "Yes. Company sign-in comes back through the same callback, so it gets the same fix.\n\nSome companies block every cookie from another site. Those people see a short message that says how to allow it."),
];

const log = { ops: [] as string[], gitShortcuts: 0 };
window.addEventListener("keydown", (event) => {
  // Git's own ⇧⌘G stands down like this for a key someone else took.
  if (event.metaKey && event.shiftKey && event.code === "KeyG" && !event.defaultPrevented) log.gitShortcuts += 1;
});
window.__ZEROS_NATIVE__ = { on: () => () => {}, async invoke<T>(): Promise<T> { return null as T; } } as never;

const { setActiveBridge } = await import("../platform/bridge/active-bridge");
const agents = [{ id: "claude", name: "Claude", installed: true, authenticated: true, version: "1.0.0", description: "" }];
setActiveBridge({
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected", onStatusChange: () => () => {}, forceReconnect: async () => {}, on: () => () => {}, send: () => {},
  request: async (request: { type: string; op?: string; params?: { beforeMsgId?: string; limit?: number } }) => {
    if (request.type === "AGENT_LIST_AGENTS") return { type: "AGENT_AGENTS_LIST", agents };
    log.ops.push(request.op ?? request.type);
    let result: unknown = {};
    if (request.op === "messages.windowOlder") {
      const before = older.findIndex(({ id }) => id === request.params?.beforeMsgId);
      const end = before < 0 ? older.length : before;
      const page = older.slice(Math.max(0, end - (request.params?.limit ?? 200)), end);
      if (params.has("slow")) await new Promise((resolve) => setTimeout(resolve, 600));
      result = { messages: page.map((message) => ({ msgId: message.id, kind: message.kind, payload: JSON.stringify(message), createdAt: message.createdAt })) };
    }
    return { type: "WORKSPACE_RESPONSE", op: request.op, result };
  },
} as unknown as RuntimeClient);

const { AgentChat } = await import("../features/agent/agent-chat");
const { ActionsCtx } = await import("../features/agent/sessions-context");
const { useChatSession } = await import("../features/agent/sessions-hooks");
const { BLANK, useSessionsStore } = await import("../features/agent/sessions-store");
const { closeActivityForSession } = await import("../features/agent/session-close-lifecycle");
const { loadAgents } = await import("../features/agent/agents-cache");
const { useWorkspaceStore } = await import("../state/workspace-store");
const { Button, Input, TooltipProvider } = await import("../shared/ui/primitives");

const chats = chatIds.map((id, index) => ({ id, folder, agentId: "claude", agentName: "Claude", title: index ? "Other" : "Fix the login loop",
  model: "claude-opus-5-6", effort: "high" as const, permissionMode: "auto" as const, createdAt: 1, updatedAt: 1 }));
useWorkspaceStore.setState({ chats, activeChatId: chatIds[0], activePage: "workspace" });
for (const [index, id] of chatIds.entries()) useSessionsStore.getState().setSession(id, { ...BLANK, agentId: "claude", agentName: "Claude",
  cwd: folder, status: "ready", sessionId: id, executionId: id, transcriptState: "resident", hasTranscript: true,
  // ?inside: the loaded part starts inside a long turn, whose own message stands above the gap.
  leadingPrompt: !index && params.has("inside") ? older[0] as LeadingPrompt : null,
  messages: index ? [user("o1", "Another chat about a cookie.")] : params.has("inside") ? messages.slice(2) : messages });

const session = () => useSessionsStore.getState().sessions[chatIds[0]];
Object.assign(window, {
  chatFind: {
    log,
    loaded: () => session().messages.length,
    /** The agent writes: a new turn, then more of its reply. */
    prompt(text: string) {
      useSessionsStore.getState().patchSession(chatIds[0], { status: "streaming", messages: [...session().messages, user("live-user", text), say("live", "")] });
    },
    write(text: string) {
      useSessionsStore.getState().patchSession(chatIds[0], { messages: session().messages.map((message) =>
        message.id === "live" && message.kind === "text" ? { ...message, text: message.text + text } : message) });
    },
    done: () => useSessionsStore.getState().patchSession(chatIds[0], { status: "ready" }),
  },
});

const actions = {
  getSession: (id: string) => useSessionsStore.getState().sessions[id],
  getCloseActivity: (id: string) => closeActivityForSession(
    useSessionsStore.getState().sessions[id], { localSendInFlight: false, queuedCount: 0 },
  ),
  getSendGeneration: () => 0,
  prepareForSend: () => null,
  listAgents: async () => agents,
  hydrateChat: async () => {},
  ensureSession: async () => {},
  updateConfig: () => {},
  holdQueue: () => {}, releaseQueue: () => {},
} satisfies Partial<SessionsActions>;
await loadAgents(actions.listAgents);

function Chat({ id, active }: { id: string; active: boolean }) {
  return <AgentChat chatId={id} session={useChatSession(id)} surfaceActive={active} onBack={() => {}} />;
}
/** The editor a file opens in, so ⌘F there is the real one's to take. */
function openFile(parent: HTMLDivElement | null) {
  if (parent && !parent.firstChild) new EditorView({ parent, doc: "cookie", extensions: EditorView.contentAttributes.of({ "aria-label": "File" }) });
}
function Harness() {
  const [selected, setSelected] = useState(0);
  return <ActionsCtx.Provider value={actions as unknown as SessionsActions}>
    <TooltipProvider delayDuration={100}>
      <main className="bg-bg1 text-fg1 flex h-screen">
        <div data-pane-root="" className="flex min-w-0 flex-1 flex-col">
          {chatIds.map((id, index) => <div key={id} data-chat-pane={index}
            className={selected === index ? "flex min-h-0 flex-1 flex-col" : "hidden"} {...(selected === index ? {} : { inert: "" })}>
            <Chat id={id} active={selected === index} />
          </div>)}
        </div>
        <aside className="flex w-60 flex-col gap-2 p-4">
          {["First chat", "Other chat"].map((label, index) => <Button key={label} onClick={() => {
            useWorkspaceStore.setState({ activeChatId: chatIds[index] });
            setSelected(index);
          }}>{label}</Button>)}
          <div ref={openFile} />
          <div className="xterm"><Input aria-label="Terminal" /></div>
        </aside>
      </main>
    </TooltipProvider>
  </ActionsCtx.Provider>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
