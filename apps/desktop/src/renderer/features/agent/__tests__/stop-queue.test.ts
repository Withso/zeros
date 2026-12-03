import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { cancelledQueuedMessageAction } from "../session-reload-lifecycle";
import { SendQueue } from "../send-queue";
import { composerSubmitState } from "../composer-submit-action";

const agentChat = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
const agentChatAst = ts.createSourceFile(
  "agent-chat.tsx",
  agentChat,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

function callbackFromAgentChat(
  tagName: string,
  attributeName: string,
  nodeIncludes: string,
): ts.Expression {
  let callback: ts.Expression | undefined;
  function visit(node: ts.Node): void {
    if (
      ts.isJsxOpeningElement(node) &&
      node.tagName.getText(agentChatAst) === tagName &&
      node.getText(agentChatAst).includes(nodeIncludes)
    ) {
      const attribute = node.attributes.properties.find(
        (property): property is ts.JsxAttribute =>
          ts.isJsxAttribute(property) && property.name.getText(agentChatAst) === attributeName,
      );
      if (
        attribute?.initializer &&
        ts.isJsxExpression(attribute.initializer) &&
        attribute.initializer.expression
      ) {
        callback = attribute.initializer.expression;
      }
    }
    if (!callback) ts.forEachChild(node, visit);
  }
  visit(agentChatAst);
  if (!callback) throw new Error(`Missing ${tagName}.${attributeName} callback`);
  return callback;
}

function evaluateCallback(callback: ts.Expression, globals: Record<string, unknown>) {
  const javascript = ts.transpileModule(
    `globalThis.callback = ${callback.getText(agentChatAst)};`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText;
  vm.runInNewContext(javascript, globals);
  return (globals as Record<string, unknown>).callback as (...args: unknown[]) => void;
}

describe("running composer submit controls", () => {
  it("queues a draft from the primary control and exposes Stop separately", () => {
    expect(composerSubmitState({
      streaming: true,
      hasDraft: true,
      editingQueuedMessage: false,
    })).toEqual({
      primary: "queue",
      separateStop: true,
      followUpBehaviorOverride: "queue",
    });
  });

  it("cancels a pending first turn with no draft and keeps Queue separate from Stop with a draft", () => {
    const pendingFirstTurn = true;
    const submit = callbackFromAgentChat(
      "PromptInput",
      "onSubmit",
      "composerSubmit.primary === \"stop\"",
    );
    const stopClick = callbackFromAgentChat(
      "IconButton",
      "onClick",
      'label="Stop agent"',
    );

    const emptyState = composerSubmitState({
      streaming: pendingFirstTurn,
      hasDraft: false,
      editingQueuedMessage: false,
    });
    const emptyCancel = vi.fn(() => Promise.resolve());
    const emptySubmit = vi.fn();
    const emptyHandler = evaluateCallback(submit, {
      composerSubmit: emptyState,
      session: { cancel: emptyCancel },
      submitComposer: emptySubmit,
      saveQueuedEdit: vi.fn(),
    });
    const emptyEvent = { preventDefault: vi.fn() };
    emptyHandler(emptyEvent);
    expect(emptyEvent.preventDefault).toHaveBeenCalledOnce();
    expect(emptyCancel).toHaveBeenCalledOnce();
    expect(emptySubmit).not.toHaveBeenCalled();

    const draftState = composerSubmitState({
      streaming: pendingFirstTurn,
      hasDraft: true,
      editingQueuedMessage: false,
    });
    const draftCancel = vi.fn(() => Promise.resolve());
    const draftSubmit = vi.fn();
    const draftHandler = evaluateCallback(submit, {
      composerSubmit: draftState,
      session: { cancel: draftCancel },
      submitComposer: draftSubmit,
      saveQueuedEdit: vi.fn(),
    });
    draftHandler({ preventDefault: vi.fn() });
    expect(draftSubmit).toHaveBeenCalledOnce();
    expect(draftSubmit.mock.calls[0]?.[0]).toMatchObject({
      followUpBehavior: "queue",
    });
    expect(draftCancel).not.toHaveBeenCalled();
    expect(draftState.separateStop).toBe(true);

    evaluateCallback(stopClick, { session: { cancel: draftCancel } })();
    expect(draftCancel).toHaveBeenCalledOnce();
  });

  it("keeps Stop as the primary action when a running composer is empty", () => {
    expect(composerSubmitState({
      streaming: true,
      hasDraft: false,
      editingQueuedMessage: false,
    })).toEqual({ primary: "stop", separateStop: false });
  });

  it("does not turn an edited queued message into a new draft while running", () => {
    expect(composerSubmitState({
      streaming: true,
      hasDraft: true,
      editingQueuedMessage: true,
    })).toEqual({ primary: "stop", separateStop: false });
  });
});

describe("Stop preserves pending user instructions", () => {
  it.each([undefined, "queued-card"] as const)(
    "keeps a %s follow-up editable in the paused queue",
    (presentation) => {
      expect(cancelledQueuedMessageAction(presentation)).toBe(
        "preserve-in-queue",
      );
    },
  );

  it("still settles a first prompt stopped during admission as the stopped turn", () => {
    expect(cancelledQueuedMessageAction("active-turn")).toBe(
      "preserve-as-turn",
    );
  });
});

describe("paused follow-up workflow", () => {
  it("keeps B/C/D editable after Stop, then sends C followed by B and D", () => {
    const queue = new SendQueue<{ bubbleId: string; text: string }>();
    queue.set(
      "chat",
      ["B", "C", "D"].map((id) => ({ bubbleId: id, text: id })),
    );
    queue.pause("chat");
    expect(queue.canDrain("chat")).toBe(false);
    queue.get("chat")![0]!.text = "edited B";
    expect(queue.isPaused("chat")).toBe(true);
    queue.prioritize("chat", "C");
    queue.resume("chat");
    expect(queue.canDrain("chat")).toBe(true);
    expect(queue.get("chat")!.map((entry) => entry.text)).toEqual([
      "C",
      "edited B",
      "D",
    ]);
    queue.get("chat")!.shift();
    expect(queue.canDrain("chat")).toBe(true);
    queue.pause("chat");
    expect(queue.get("chat")!.map((entry) => entry.bubbleId)).toEqual([
      "B",
      "D",
    ]);
    expect(queue.canDrain("chat")).toBe(false);
  });

  it("keeps an in-flight steer owned through Stop and never resumes on its reply", () => {
    const queue = new SendQueue<{ bubbleId: string }>();
    queue.set("chat", [{ bubbleId: "B" }, { bubbleId: "C" }]);
    expect(queue.claim("chat", "C")).toBe(true);
    expect(queue.claim("chat", "C")).toBe(false);
    queue.pause("chat");
    expect(queue.get("chat")).toHaveLength(2);
    queue.release("chat", "C");
    expect(queue.canDrain("chat")).toBe(false);
    queue.resume("chat");
    expect(queue.canDrain("chat")).toBe(true);
  });

  it("isolates chats and releases pause/claim ownership when a chat closes", () => {
    const queue = new SendQueue<{ bubbleId: string }>();
    queue.pause("a");
    queue.claim("a", "message");
    expect(queue.canDrain("b")).toBe(true);
    queue.delete("a");
    expect(queue.canDrain("a")).toBe(true);
  });
});
