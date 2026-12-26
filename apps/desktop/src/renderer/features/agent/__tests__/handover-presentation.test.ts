import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AGENT_HANDOVER_REFUSALS } from "@zeros/protocol/agent-handover";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { workspaceOperations } from "@zeros/protocol/workspace-tools";
import { AGENT_HANDOVER_OVER_ACTION, AGENT_HANDOVER_OVER_LABEL, agentHandoverOver } from "@zeros/protocol/agent-handover-result";
import type { AgentMessage, AgentTextMessage, AgentToolMessage } from "../use-agent-session";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { metaForEvent } from "../renderers/event-meta";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import { handoverRow, workOver } from "../renderers/handover-presentation";
import { WorkOverRows } from "../renderers/handover-row";
import { LocalNoteRow } from "../local-links/note-row";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";

const HOST = "11111111-1111-4111-8111-111111111111", CHAT = "33333333-3333-4333-8333-333333333333";
vi.mock("../../remote-hosts/remote-workspaces-sync", async original => {
  const machines = [{ hostId: "11111111-1111-4111-8111-111111111111", pairing: "p", name: "Server", connected: true }];
  return { ...await original<object>(), remoteMachines: () => machines, useRemoteMachines: () => machines };
});

const there = remoteScopedId({ hostId: HOST, workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT);
const create = { operation: "session.create", input: { computer: HOST, repository: "web", agent: "claude", text: "Run the benchmarks" } };
const send = { operation: "message.send", input: { sessionId: there, text: "Once more" } };
const ok = (data: object) => JSON.stringify({ version: 1, placement: "local", ok: true, data });
const no = (code: string, message: string) => JSON.stringify({ version: 1, placement: "local", ok: false, error: { code, message, retryable: false } });
const call = (args: object, status: AgentToolMessage["status"] = "completed", text?: string, title = "mcp__zeros_local__CallWorkspaceTool", rawInput: unknown = args) =>
  ({ kind: "tool", id: "t", toolCallId: "t", nativeToolCallId: "t", title, toolKind: "mcp", status, rawInput, createdAt: 1, updatedAt: 2,
    content: text ? [{ type: "content", content: { type: "text", text } }] : [] }) as unknown as AgentToolMessage;
const says = (tool: AgentToolMessage) => metaForEvent(tool as unknown as AgentMessage).label;
const html = (tool: AgentToolMessage) => renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(EventRowRenderer as never, { message: tool,
  ctx: { editBaselines: new Map(), writeBaselines: new Map(), pendingPermission: null, pendingQuestionToolCallIds: new Set(), subagentChildren: new Map(), chatId: "here", isStreaming: false } as never }) }));

it("shows work elsewhere that is over in Local's own row, and a chat of this Mac as before", () => {
  const render = (note: object) => renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(LocalNoteRow, { note: { chatId: "here", title: "Parent", agentId: "claude", link: "zeros-dev://chat/here", event: "done", ...note } as never }) } as never));
  const over = render({ elsewhere: [{ sessionId: there, title: "Benchmarks", ended: "completed" }] });
  expect(over).toMatch(/Chat finished.*data-local-link-label[^>]*>Benchmarks<.*on Server · completed/s);
  expect(over).not.toContain("Parent");
  expect(render({ status: "completed" })).not.toContain("on Server");
});

describe("an agent's work for another computer in the chat that sent it", () => {
  it("says what it did, by each provider's own shape, with the chat there", () => {
    const done = ok({ sessionId: there, workspaceId: "w", name: "Benchmarks", agent: "claude", link: null });
    for (const tool of [call(create, "completed", done), call(create, "completed", done, "zeros_local:CallWorkspaceTool", { server: "zeros_local", tool: "CallWorkspaceTool", arguments: create }),
      call(create, "completed", done, "MCP CallWorkspaceTool", { providerIdentifier: "zeros_local", toolName: "CallWorkspaceTool", args: create })]) {
      expect(says(tool)).toBe("Handed work to Server");
      expect(handoverRow(tool)).toMatchObject({ chatId: there, name: "Benchmarks", agentId: "claude" });
    }
    const row = html(call(create, "completed", done));
    expect(row).toMatch(/Handed work to Server.*data-local-link-label[^>]*>Benchmarks</s);
    expect(row).not.toMatch(/CallWorkspaceTool|zeros_local/);
    // The chat's pill is a button of its own, beside the row's.
    expect(row).not.toMatch(/<button(?:(?!<\/button>).)*<button/s);
    expect(says(call(create, "in_progress"))).toBe("Asking to hand work to Server");
  });

  it("says the same in a chat in Cloud, whose agents have these tools from another server", () => {
    const cloud = (args: object, status?: AgentToolMessage["status"], text?: string) => call(args, status, text?.replace('"local"', '"cloud"'), "mcp__zeros_workspace__CallWorkspaceTool");
    const tools = [cloud(create, "in_progress"), cloud(create, "completed", ok({ sessionId: there, workspaceId: "w", name: "Benchmarks", agent: "claude", link: null })),
      cloud(create, "failed", no("UNAVAILABLE", "The user didn't agree to this work on Server. Do it here, or say what is open and end your turn.")),
      cloud(create, "failed", no("UNAVAILABLE", "Server isn't connected right now. Nothing was started there, so you can send this work again later under a new requestId."))];
    const words = ["Asking to hand work to Server", "Handed work to Server", "Work not handed to Server · You said no", "Work not handed to Server · Not connected"];
    expect(tools.map(says)).toEqual(words);
    tools.forEach((tool, index) => expect(html(tool)).toContain(words[index]));
    expect(html(tools[1]!)).toMatch(/data-local-link-label[^>]*>Benchmarks</);
  });

  it("offers no way to a chat on a computer that this app doesn't know, as in a chat that a colleague reads", () => {
    const far = remoteScopedId({ hostId: "99999999-9999-4999-8999-999999999999", workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT);
    const row = html(call({ operation: "message.send", input: { sessionId: far, text: "Go on" } }, "completed", ok({ sessionId: far, messageId: "m", delivery: "queued" })));
    expect(row).toMatch(/Message sent to another computer.*Waiting there/s);
    expect(row).not.toContain("data-local-link");
  });

  it("tells a further message, one that waits there, and looking after the work apart", () => {
    expect(handoverRow(call(send, "completed", ok({ sessionId: there, messageId: "m", delivery: "starting" })))).not.toHaveProperty("after");
    expect(html(call(send, "completed", ok({ sessionId: there, messageId: "m", delivery: "queued" })))).toMatch(/Message sent to Server.*Waiting there/s);
    for (const [operation, words] of [["session.status", "Checked Server"], ["session.wait", "Waited for Server"], ["message.list", "Read chat on Server"]] as const) {
      expect(Object.keys(workspaceOperations)).toContain(operation);
      expect(says(call({ operation, input: { sessionId: there } }, "completed", ok({})))).toBe(words);
    }
    expect(says(call({ operation: "computer.list", input: {} }, "completed", ok({ items: [] })))).toBe("Computers listed");
    // It can last ten minutes.
    expect(says(call({ operation: "session.wait", input: { sessionId: there } }, "in_progress"))).toBe("Waiting for Server");
  });

  it.each([
    ["The user didn't agree to this work on Server. Do it here, or say what is open and end your turn.", " · You said no"],
    [AGENT_HANDOVER_REFUSALS.busy, " · 8 chats already work there"], [AGENT_HANDOVER_REFUSALS["stopped-by-person"], " · You stopped that chat"],
    [AGENT_HANDOVER_REFUSALS["not-possible"], " · Not possible there"], [AGENT_HANDOVER_REFUSALS.disabled, " · Turned off there"],
    ["Server isn't connected right now.", " · Not connected"], ["Server needs a newer Zeros before it can take work from agents.", " · Needs a newer Zeros"],
    ["Zeros stopped this message: agents have handed work on 20 times within a minute without a person.", ""],
  ])("says that nothing began, and why in a few words: %s", (message, why) => {
    for (const args of [create, send]) {
      const tool = call(args, "failed", no("UNAVAILABLE", message));
      expect([says(tool), handoverRow(tool)?.chatId]).toEqual([`Work not handed to Server${why}`, undefined]);
    }
  });

  it("never claims that nothing began when no answer came, and names no chat then", () => {
    const unknown = "Work may have started on Server. Look there before sending it again.";
    for (const tool of [call(create, "failed", no("OUTCOME_UNKNOWN", "No answer came.")), call(create, "failed", "The tool call timed out."), call(send, "completed")])
      expect([says(tool), handoverRow(tool)?.chatId]).toEqual([unknown, undefined]);
  });

  it("leaves every other call alone: in Local, of another server, or with a title that only looks like it", () => {
    for (const tool of [call({ operation: "session.create", input: { workspaceId: "w", text: "Work" } }), call({ operation: "message.send", input: { sessionId: "local-chat", text: "Hi" } }),
      call(create, "completed", undefined, "mcp__other__CallWorkspaceTool"), call(create, "completed", undefined, "zeros_local", { server: "other", tool: "CallWorkspaceTool", arguments: create })])
      expect(handoverRow(tool)).toBeNull();
    // A Cloud chat's calls for its own workspace come from the same tool, with plain IDs.
    for (const [operation, sessionId] of [["session.status", CHAT], ["session.wait", CHAT], ["message.send", "chat-1"], ["message.list", CHAT]] as const) {
      const own = call({ operation, input: { sessionId, ...(operation === "message.send" && { text: "Hi" }) } }, "completed", undefined, "mcp__zeros_workspace__CallWorkspaceTool");
      expect(handoverRow(own)).toBeNull();
      expect(html(own)).not.toMatch(/Cloud|another computer/);
    }
    expect(says(call({ ...create, input: { ...create.input, computer: "99999999-9999-4999-8999-999999999999" } }, "in_progress"))).toBe("Asking to hand work to another computer");
  });

  it("names Cloud, and has the chat there", () => {
    const at = { organizationId: "44444444-4444-4444-8444-444444444444", workspaceId: "22222222-2222-4222-8222-222222222222" }, cloud = cloudScopedId(at, CHAT);
    const start = { ...create, input: { ...create.input, computer: "cloud" } }, again = { operation: "message.send", input: { sessionId: cloud, text: "Once more" } };
    const begun = call(start, "completed", ok({ sessionId: cloud, workspaceId: at.workspaceId, name: "Benchmarks", agent: "claude", link: null }));
    expect([says(call(start, "in_progress")), says(begun), handoverRow(begun)]).toMatchObject(["Asking to hand work to Cloud", "Handed work to Cloud", { computer: "cloud", chatId: cloud }]);
    expect(html(begun)).toMatch(/Handed work to Cloud.*data-local-link-label[^>]*>Benchmarks</s);
    expect(html(begun)).not.toContain("another computer");
    expect(says(call(again, "completed", ok({ sessionId: cloud, messageId: "m", delivery: "queued" })))).toBe("Message sent to Cloud");
    expect(says(call(start, "completed", no("UNAVAILABLE", "The user didn't agree to this work on Cloud. Do it here, or say what is open and end your turn.")))).toBe("Work not handed to Cloud · You said no");
    expect(says(call({ operation: "session.wait", input: { sessionId: cloud } }, "completed", ok({ state: "idle" })))).toBe("Waited for Cloud");
    expect(says(call({ operation: "message.list", input: { sessionId: cloud } }, "completed", ok({ items: [] })))).toBe("Read chat in Cloud");
    expect(says(call(start, "failed", no("OUTCOME_UNKNOWN", "No answer came.")))).toBe("Work may have started in Cloud. Look there before sending it again.");
    const stop = { operation: "session.cancel", input: { sessionId: cloud } }, ended = (outcome: string) => says(call(stop, "completed", ok({ sessionId: cloud, outcome })));
    expect([says(call(stop, "in_progress")), ...["stopped", "already-ended", "goes-on-for-a-person"].map(ended), says(call(stop, "completed", no("UNAVAILABLE", "No answer came.")))])
      .toEqual(["Stopping work in Cloud", "Stopped work in Cloud", "Work in Cloud had already ended", "Work in Cloud goes on · You wrote there", "Work in Cloud not stopped"]);
  });

  it("says what became of a stop, there and in Cloud", () => {
    const cloud = cloudScopedId({ organizationId: "44444444-4444-4444-8444-444444444444", workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT);
    for (const [sessionId, where] of [[there, "on Server"], [cloud, "in Cloud"]] as const) {
      const stop = { operation: "session.cancel", input: { sessionId } }, said = (outcome: string) => says(call(stop, "completed", ok({ sessionId, outcome })));
      expect([says(call(stop, "in_progress")), said("stopped"), said("already-ended"), said("goes-on-for-a-person"), says(call(stop, "failed", no("UNAVAILABLE", "No answer came.")))]).toEqual([
        `Stopping work ${where}`, `Stopped work ${where}`, `Work ${where} had already ended`, `Work ${where} goes on · You wrote there`, `Work ${where} not stopped`]);
      expect(handoverRow(call(stop, "completed", ok({ sessionId, outcome: "stopped" })))).toMatchObject({ chatId: sessionId });
    }
  });
});

describe("the same in a chat on a connected computer, whose rows never hold the call", () => {
  const TITLES = ["mcp__zeros__CallWorkspaceTool", "zeros:CallWorkspaceTool", "MCP CallWorkspaceTool", "zeros_CallWorkspaceTool"];
  const reply = (operation: string, rest: object, computer: string | null = HOST) => JSON.stringify({ version: 1, placement: "local", ...(computer && { computer }), ok: !("error" in rest), operation, ...rest });
  const row = (text?: string, status: AgentToolMessage["status"] = "completed", title = TITLES[0]) => ({ ...call({}, status, text, title), rawInput: undefined }) as AgentToolMessage;
  const refused = (message: string, code = "UNAVAILABLE") => ({ error: { code, message, retryable: false } });

  it("says from its answer what the call did, for each agent's name of the tool, with the chat there", () => {
    const done = reply("session.create", { presentation: "session", requestId: "r", data: { sessionId: there, workspaceId: "w", name: "Benchmarks", agent: "claude", link: null } });
    for (const title of TITLES) {
      expect(says(row(done, "completed", title))).toBe("Handed work to Server");
      expect(handoverRow(row(done, "completed", title))).toMatchObject({ computer: HOST, chatId: there, name: "Benchmarks", agentId: "claude" });
    }
    expect(html(row(done))).toMatch(/Handed work to Server.*data-local-link-label[^>]*>Benchmarks</s);
    expect(html(row(done))).not.toMatch(/CallWorkspaceTool/);
    // The same for work in Cloud, whose chats name their organization.
    const cloud = cloudScopedId({ organizationId: "44444444-4444-4444-8444-444444444444", workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT);
    const begun = row(reply("session.create", { data: { sessionId: cloud, workspaceId: "w", name: "Benchmarks", agent: "claude", link: null } }, "cloud"));
    expect([says(begun), handoverRow(begun), says(row(reply("session.cancel", { data: { sessionId: cloud, outcome: "stopped" } }, "cloud"))), says(row(reply("session.create", refused("The user didn't agree to this work on Cloud. Do it here, or say what is open and end your turn."), "cloud")))])
      .toMatchObject(["Handed work to Cloud", { computer: "cloud", chatId: cloud }, "Stopped work in Cloud", "Work not handed to Cloud · You said no"]);
  });

  it.each<[string, object, string]>([
    ["message.send", { data: { sessionId: there, messageId: "m", delivery: "starting" } }, "Message sent to Server"],
    ["session.status", { data: { sessionId: there } }, "Checked Server"], ["session.wait", { data: { sessionId: there } }, "Waited for Server"],
    ["message.list", { data: { items: [{ senderSessionId: there }] } }, "Read chat on Server"],
    ["session.cancel", { data: { sessionId: there, outcome: "stopped" } }, "Stopped work on Server"], ["session.cancel", { data: { sessionId: there, outcome: "already-ended" } }, "Work on Server had already ended"],
    ["session.cancel", { data: { sessionId: there, outcome: "goes-on-for-a-person" } }, "Work on Server goes on · You wrote there"], ["session.cancel", refused("x"), "Work on Server not stopped"],
    ["session.create", refused("The user didn't agree to this work on Server. Do it here, or say what is open and end your turn."), "Work not handed to Server · You said no"],
    ["session.create", refused("x", "OUTCOME_UNKNOWN"), "Work may have started on Server. Look there before sending it again."],
  ])("%s %j", (operation, rest, words) => {
    const tool = row(reply(operation, rest));
    expect(says(tool)).toBe(words);
    expect(handoverRow(tool)?.chatId).toBe("error" in rest ? undefined : there);
  });

  it("has a plain sentence while it runs, for the list of tools, and for a call that never got anywhere", () => {
    expect(["pending", "in_progress"].map(status => says(row(undefined, status as "pending")))).toEqual(Array(2).fill("Asking another computer"));
    expect(says(row("[]", "completed", "zeros_ListWorkspaceTools"))).toBe("Tools for other computers listed");
    expect(says(row(reply("computer.list", { data: { items: [] } }, null)))).toBe("Computers listed");
    expect(says(row(reply("computer.list", refused("Zeros has to be open on one of the person's devices to hand work over."), null)))).toBe("Computers couldn’t be listed");
    expect([says(row("This turn is over.")), says(row(undefined, "failed")), says(row(reply("session.create", refused("Invalid session.create input at computer.", "USAGE"), null)))]).toEqual(Array(3).fill("Another computer wasn’t reached"));
  });

  it("reads an answer that was cut, and leaves another server's tool of that name alone", () => {
    const long = reply("message.list", { presentation: "list", data: { items: [{ senderSessionId: there, text: "x".repeat(5_000) }] } }).slice(0, 2_000);
    expect(says(row(long))).toBe("Read chat on Server");
    // OpenCode's own note comes first.
    const noted = { ...row(reply("session.wait", { data: { sessionId: there } }), "completed", "zeros_CallWorkspaceTool") } as { content: object[] }; noted.content.unshift({ type: "text", text: "<tool-repair>\nCall it there next time.\n</tool-repair>" });
    expect([says(noted as never), handoverRow(noted as never)?.chatId]).toEqual(["Waited for Server", there]);
    for (const title of ["mcp__other__CallWorkspaceTool", "CallWorkspaceTool", "zeros_other"]) expect(handoverRow(row(long, "completed", title))).toBeNull();
    expect(handoverRow(call({}, "completed", long, TITLES[0], { operation: "session.create" }))).toBeNull();
  });
});

describe("work elsewhere that is over", () => {
  const cloud = cloudScopedId({ organizationId: HOST, workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT);
  const strange = remoteScopedId({ hostId: CHAT, workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT);
  const rows = (work: Parameters<typeof WorkOverRows>[0]["work"]) => renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(WorkOverRows, { work }) }));
  const plain = (html: string) => html.replaceAll(/<[^>]*>/g, "|").replaceAll(/\|+/g, "|");

  it("is read from Zeros' own message, never from one that somebody sent", () => {
    const work = [{ sessionId: there, ended: "completed" as const }], retryText = agentHandoverOver(work);
    const message = (change: Partial<AgentTextMessage>) => ({ kind: "text", id: "m", role: "user", text: AGENT_HANDOVER_OVER_LABEL, retryText, autoAction: AGENT_HANDOVER_OVER_ACTION, createdAt: 1, ...change }) as AgentTextMessage;
    expect(workOver(message({}))).toEqual(work);
    expect(workOver(message({ text: retryText, retryText: undefined }))).toEqual(work);
    for (const other of [message({ autoAction: undefined }), message({ autoAction: "create-pr" }), message({ role: "agent" }), message({ retryText: "Something else" }), null]) expect(workOver(other)).toBeNull();
  });

  it("has a line for each chat, with a pill only where it leads somewhere", () => {
    const html = rows([{ sessionId: there, ended: "completed", title: "Benchmarks" }, { sessionId: cloud, ended: "failed" }, { sessionId: strange, ended: "completed", title: "Compare builds" }, { sessionId: "gone", ended: "completed" }]);
    expect(plain(html)).toBe("|Chat finished|Benchmarks|on Server · completed|Chat finished|Chat|in Cloud · failed|Chat finished|Compare builds|on another computer · completed|Chat finished|on another computer · completed|");
    expect(html.match(/data-local-link-pill/g)).toHaveLength(2);
  });
});
