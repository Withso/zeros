import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { cancelledQueuedMessageAction } from "../session-reload-lifecycle";
import { SendQueue } from "../send-queue";
import { composerSubmitState } from "../composer-submit-action";

const agentChat = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
const keyboard = readFileSync(new URL("../use-composer-keyboard.ts", import.meta.url), "utf8");
const chatBoxAst = ts.createSourceFile(
  "chat-box-card.tsx",
  readFileSync(new URL("../chat-box-card.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

function callbackFromChatBox(
  tagName: string,
  attributeName: string,
  nodeIncludes: string,
): ts.Expression {
  let callback: ts.Expression | undefined;
  function visit(node: ts.Node): void {
    if (
      ts.isJsxOpeningElement(node) &&
      node.tagName.getText(chatBoxAst) === tagName &&
      node.getText(chatBoxAst).includes(nodeIncludes)
    ) {
      const attribute = node.attributes.properties.find(
        (property): property is ts.JsxAttribute =>
          ts.isJsxAttribute(property) && property.name.getText(chatBoxAst) === attributeName,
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
  visit(chatBoxAst);
  if (!callback) throw new Error(`Missing ${tagName}.${attributeName} callback`);
  return callback;
}

function evaluateCallback(callback: ts.Expression, globals: Record<string, unknown>) {
  const javascript = ts.transpileModule(
    `globalThis.callback = ${callback.getText(chatBoxAst)};`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText;
  vm.runInNewContext(javascript, globals);
  return (globals as Record<string, unknown>).callback as (...args: unknown[]) => void;
}

function jsxName(node: ts.JsxElement | ts.JsxSelfClosingElement): string {
  return (ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName).getText(chatBoxAst);
}

function jsxElement(tagName: string, nodeIncludes: string): ts.JsxElement | ts.JsxSelfClosingElement {
  let found: ts.JsxElement | ts.JsxSelfClosingElement | undefined;
  function visit(node: ts.Node): void {
    if ((ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) && jsxName(node) === tagName &&
      node.getText(chatBoxAst).includes(nodeIncludes)) found = node;
    if (!found) ts.forEachChild(node, visit);
  }
  visit(chatBoxAst);
  if (!found) throw new Error(`Missing ${tagName}`);
  return found;
}

/** The toolbar child that holds a control: itself, its Tooltip, or the `cond && (...)` around it. */
function toolbarSlot(node: ts.Node): ts.Node {
  let slot = node;
  while (slot.parent && !(ts.isJsxElement(slot.parent) && jsxName(slot.parent) === "div")) slot = slot.parent;
  return slot;
}

const runningStates = [
  { hasDraft: false, editingQueuedMessage: false, followUpPolicy: undefined },
  { hasDraft: true, editingQueuedMessage: false, followUpPolicy: undefined },
  { hasDraft: true, editingQueuedMessage: false, followUpPolicy: "steer" as const },
  { hasDraft: false, editingQueuedMessage: false, followUpPolicy: "steer" as const },
  { hasDraft: true, editingQueuedMessage: true, followUpPolicy: undefined },
];

describe("running composer submit controls", () => {
  it("queues a draft from Send and exposes Stop in its own slot", () => {
    expect(composerSubmitState({
      streaming: true,
      hasDraft: true,
      editingQueuedMessage: false,
    })).toEqual({
      primary: "queue",
      stop: true,
      followUpBehaviorOverride: "queue",
    });
  });

  it.each(runningStates)("never turns Send into Stop while a turn runs (%o)", (state) => {
    const submit = composerSubmitState({ streaming: true, ...state });
    expect(submit.primary).not.toBe("stop");
    expect(submit.stop).toBe(true);
  });

  it("shows Stop only while a turn runs", () => {
    expect(composerSubmitState({ streaming: false, hasDraft: true, editingQueuedMessage: false }))
      .toEqual({ primary: "send", stop: false });
    expect(composerSubmitState({ streaming: false, hasDraft: false, editingQueuedMessage: false }))
      .toEqual({ primary: "send", stop: false });
  });

  // Owner decision, 13 Dec 2026 (reverses 6 Dec): Stop's hover label is "Stop" and its shortcut,
  // nothing else. "Stop agent" stays its accessible name.
  it("keeps Send right-most with Stop immediately left of it, and labels Stop with its shortcut", () => {
    const send = jsxElement("PromptInputSubmit", "aria-label");
    const stop = jsxElement("IconButton", 'label="Stop agent"');
    const sendSlot = toolbarSlot(send), stopSlot = toolbarSlot(stop);
    const row = sendSlot.parent as ts.JsxElement;
    const slots = row.children.filter(child => !ts.isJsxText(child) || child.getText(chatBoxAst).trim() !== "");
    expect(slots.at(-1)).toBe(sendSlot);
    expect(slots.at(-2)).toBe(stopSlot);
    const sendTooltip = send.parent;
    expect(sendTooltip && ts.isJsxElement(sendTooltip) && jsxName(sendTooltip)).toBe("Tooltip");
    const stopTooltip = stop.parent;
    expect(stopTooltip && ts.isJsxElement(stopTooltip) && jsxName(stopTooltip)).toBe("Tooltip");
    const stopTooltipOpening = (stopTooltip as ts.JsxElement).openingElement;
    const attributes = Object.fromEntries(stopTooltipOpening.attributes.properties
      .filter((property): property is ts.JsxAttribute => ts.isJsxAttribute(property))
      .map(property => [property.name.getText(chatBoxAst), property.initializer?.getText(chatBoxAst)]));
    // A place that can't stop the turn from here now says why instead.
    expect(attributes).toEqual({ label: '{place.stopBlocked ?? "Stop"}', shortcut: "{place.stopBlocked ? undefined : stopKeys}" });
    expect(stop.getText(chatBoxAst)).toContain("aria-keyshortcuts={stopAriaKeys}");
    expect(stop.getText(chatBoxAst)).toContain('size="compact"');
    expect(send.getText(chatBoxAst)).not.toContain("Stop agent");
    expect(send.getText(chatBoxAst)).not.toContain("<Square");
  });

  it("submits a draft and never cancels from Send; Stop cancels", () => {
    const submit = callbackFromChatBox(
      "PromptInput",
      "onSubmit",
      "composerSubmit.primary === \"save\"",
    );
    const stopClick = callbackFromChatBox(
      "IconButton",
      "onClick",
      'label="Stop agent"',
    );

    for (const hasDraft of [false, true]) {
      const state = composerSubmitState({ streaming: true, hasDraft, editingQueuedMessage: false });
      const cancel = vi.fn(() => Promise.resolve());
      const submitComposer = vi.fn();
      const event = { preventDefault: vi.fn() };
      evaluateCallback(submit, {
        composerSubmit: state,
        session: { cancel },
        submitComposer,
        saveQueuedEdit: vi.fn(),
      })(event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
      expect(submitComposer).toHaveBeenCalledWith({ followUpBehavior: "queue" });
    }

    const cancel = vi.fn(() => Promise.resolve());
    // The box calls what the chat's place answers for Stop.
    const [answer] = /onStop: \(\) => void session\.cancel\(\)/.exec(agentChat)!;
    const { onStop } = vm.runInNewContext(`({ ${answer} })`, { session: { cancel } }) as { onStop: () => void };
    evaluateCallback(stopClick, { place: { onStop } })();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("binds ⇧⌘⌫ to Stop's own cancel, only while Stop shows in the visible composer", () => {
    const stop = jsxElement("IconButton", 'label="Stop agent"');
    expect(stop.getText(chatBoxAst)).toContain("aria-keyshortcuts={stopAriaKeys}");
    expect(agentChat).toContain(
      "const stopShortcutLive = interactive && !askCollapsed && composerReplacement == null && composerSubmit.stop;",
    );
    expect(agentChat).toMatch(/useStopTurnKeys\(\{[^}]*\n {4}stop: session\.cancel,/);
    expect(keyboard).toContain("cancelTurnRef.current = stop;");
    expect(agentChat).toMatch(/useStopTurnKeys\(\{[^}]*\n {4}live: stopShortcutLive,/);
    expect(keyboard).toMatch(/if \(!live\) return;\s*return listenForStopTurnShortcut\(/);
    expect(keyboard).toContain("stop: () => void cancelTurnRef.current(),");
  });

  it("saves an edited queued message from Send while running, with Stop beside it", () => {
    expect(composerSubmitState({
      streaming: true,
      hasDraft: true,
      editingQueuedMessage: true,
    })).toEqual({ primary: "save", stop: true });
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

  it("only lets the failed send recognize its own pause during recovery", () => {
    const queue = new SendQueue<{ bubbleId: string }>();
    const send = Symbol();
    queue.pause("chat", "turn-failed", send);
    expect(queue.pausedBy("chat", send)).toBe(true);
    expect(queue.pausedBy("chat", Symbol())).toBe(false);
    queue.pause("chat", "stop");
    expect(queue.pausedBy("chat", send)).toBe(false);
    queue.pause("chat", "turn-failed");
    expect(queue.pausedBy("chat", send)).toBe(false);
  });

  it("keeps the latest pause reason until the queue resumes, and reports each change", () => {
    const queue = new SendQueue<{ bubbleId: string }>();
    const changed: string[] = [];
    queue.onChange = chatId => changed.push(chatId);
    queue.pause("chat", "stop");
    expect(queue.pauseReason("chat")).toBe("stop");
    queue.pause("chat", "stop");
    queue.pause("chat", "send-failed");
    expect(queue.pauseReason("chat")).toBe("send-failed");
    expect(queue.pauseReason("other")).toBeUndefined();
    expect(changed).toEqual(["chat", "chat"]);
    expect(queue.resume("chat")).toBe(true);
    expect(queue.resume("chat")).toBe(false);
    expect(queue.pauseReason("chat")).toBeUndefined();
    expect(changed).toEqual(["chat", "chat", "chat"]);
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
