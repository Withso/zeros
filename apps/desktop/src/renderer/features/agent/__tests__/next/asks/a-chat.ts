import { act, createElement, Fragment, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { TooltipProvider } from "../../../../../shared/ui/primitives/tooltip";
import type { PermissionOption, RequestPermissionRequest } from "../../../../../platform/bridge/agent-events";
import { useComposerEditor, type ComposerEditorApi } from "../../../composer-editor";
import { AskDeskContext, boxWords, createAskDesk, useAskDeskBox, useAskDeskView, type AskDesk } from "../../../next/asks/ask-desk";
import { PermissionAsk } from "../../../next/asks/permission-ask";
import { FrameHost, FrameProvider } from "../../../next/look";

// A chat's box with what stands around it, wired as agent-chat.tsx wires it. Presses come as a browser sends them.

let clock = 0;
export const later = (ms: number) => { clock += ms; };

export interface Asked { id: string; command?: string; options?: PermissionOption[]; extra?: Partial<RequestPermissionRequest>; raw?: Record<string, unknown> }
export const OPTIONS: PermissionOption[] = [
  { optionId: "once", name: "Yes", kind: "allow_once" }, { optionId: "always", name: "Yes, and don't ask again", kind: "allow_always" }, { optionId: "no", name: "No", kind: "reject_once" }];
const request = ({ id, command = `run ${id}`, options = OPTIONS, extra, raw }: Asked) => ({
  sessionId: "s", options, toolCall: { toolCallId: id, title: command, kind: "execute", status: "pending", rawInput: { command, ...raw } }, ...extra }) as RequestPermissionRequest;

export interface Chat {
  box: ComposerEditorApi; desk: AskDesk;
  /** Each answer, as "request answer". */
  answers: string[];
  /** Each message, and what was said with a No. */
  sent: string[]; said: string[];
  /** What is allowed in this chat from now on. */
  rules: string[];
  /** The draft that the chat would keep. */
  draft: string;
  /** What the chat asks now, the first in front. */
  waiting: Asked[];
  show: (waiting?: Asked[]) => Promise<void>;
  pane: HTMLElement;
}

/** `holds`: an answer stays on its way until `chat.settle()`, as in a cloud workspace. `asks`: what stands around the box in place of permissions. */
export function createChat({ holds = false, focused = true, visible = true, asks }: { holds?: boolean; focused?: boolean; visible?: boolean; asks?: (chat: Chat) => ReactNode } = {}): Chat & { settle: () => Promise<void>; focus: (on: boolean) => void; isVisible: (on: boolean) => void; off: () => Promise<void> } {
  const pane = document.body.appendChild(document.createElement("div")), root: Root = createRoot(pane), onWay: (() => void)[] = [];
  pane.dataset.paneRoot = "";
  pane.dataset.paneFocused = String(focused);
  let on = true;
  const chat = { answers: [] as string[], sent: [] as string[], said: [] as string[], rules: [] as string[], draft: "", waiting: [] as Asked[], pane } as unknown as Chat;
  function View({ waiting }: { waiting: Asked[] }) {
    const [desk] = useState(createAskDesk), view = useAskDeskView(desk), first = waiting[0];
    const box = useComposerEditor({
      agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd: "/repo", originUrl: null, placeholder: boxWords(view) ?? "Message",
      availableCommands: [], discoverSkills: false, stageIntoContextGraph: false,
      onSubmit: () => { if (!desk.submit()) { chat.sent.push(own.serialize()!.displayText.trim()); own.clear(); } },
      onChange: () => { if (!desk.typed()) keep(); },
    });
    const own = useAskDeskBox(desk, box, () => keep()), keep = () => { chat.draft = own.serialize()?.displayText.trim() ?? ""; };
    Object.assign(chat, { box, desk });
    const around: ReactNode = asks ? asks(chat) : on && first && createElement(PermissionAsk, {
      key: first.id, agent: "Claude", onSay: text => chat.said.push(text),
      asked: {
        request: request(first), permissionId: first.id, chatId: "chat", cwd: "/repo", waiting: waiting.length,
        onRecordPolicy: rule => { chat.rules.push(rule.toolTitle ?? ""); },
        onRespond: ({ outcome }, accepted) => {
          const settle = () => { if (chat.waiting[0]?.id !== first.id) return; chat.answers.push(`${first.id} ${"optionId" in outcome ? outcome.optionId : outcome.outcome}`); chat.waiting = chat.waiting.slice(1); accepted?.(); void chat.show(); };
          if (holds) onWay.push(settle); else settle();
        },
      },
    });
    return createElement(AskDeskContext.Provider, { value: desk }, createElement(FrameProvider, null, around, createElement(FrameHost, { isWriting: desk.isWriting, children: createElement(Fragment, null, box.editorContent) })));
  }
  chat.show = async (waiting = chat.waiting) => { chat.waiting = waiting; await act(async () => root.render(createElement(TooltipProvider, null, createElement(View, { waiting })))); };
  return Object.assign(chat, {
    settle: () => act(async () => { onWay.splice(0).forEach(done => done()); }),
    focus: (is: boolean) => { pane.dataset.paneFocused = String(is); },
    isVisible: (is: boolean) => { on = is; if (!visible) on = false; },
    off: async () => { await act(async () => root.unmount()); pane.remove(); },
  });
}

/** Each test starts long after the presses of the one before. */
export function startClock() {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
  (globalThis.CSS ??= {} as typeof CSS).escape ??= text => text.replace(/["\\]/g, "\\$&");
  Object.defineProperties(Range.prototype, { getClientRects: { configurable: true, writable: true, value: () => [] }, getBoundingClientRect: { configurable: true, writable: true, value: () => new DOMRect() } });
  clock += 60_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
}

export const button = (chat: Chat, name: string) => {
  const found = [...chat.pane.querySelectorAll("button")].find(each => !each.closest("[inert]") && (each.getAttribute("aria-label") ?? each.textContent ?? "").startsWith(name));
  if (!found) throw new Error(`No button ${name} in: ${chat.pane.textContent}`);
  return found;
};
const mouse = (chat: Chat, type: string, name: string, detail: number) => act(async () => { button(chat, name).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail })); });
export const down = async (chat: Chat, name: string, detail = 1) => { await mouse(chat, "pointerdown", name, 0); await mouse(chat, "mousedown", name, detail); };
export const up = async (chat: Chat, name: string, detail = 1) => { await mouse(chat, "mouseup", name, detail); await mouse(chat, "click", name, detail); };
export const click = async (chat: Chat, name: string, detail = 1) => { await down(chat, name, detail); await up(chat, name, detail); };
/** A key where the keyboard is. A focused button is clicked by it, as browsers do. */
export const key = (name: string, init: KeyboardEventInit = {}) => act(async () => {
  const at = document.activeElement ?? document.body;
  if (at.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })) && name === "Enter" && at instanceof HTMLButtonElement) at.click();
  at.dispatchEvent(new KeyboardEvent("keyup", { key: name, bubbles: true }));
});
/** What is folded or opened takes the keyboard along a frame later. */
export const frame = () => act(async () => { await new Promise(done => requestAnimationFrame(done)); });
export const focusBox = (chat: Chat) => act(async () => { chat.box.editor!.view.dom.focus(); chat.box.editor!.view.focus(); });
export const type = (chat: Chat, text: string) => act(async () => { chat.box.editor!.commands.insertContentAt(chat.box.editor!.state.doc.content.size - 1, text); });
export const attach = (chat: Chat, name: string) => act(async () => { chat.box.insertTextAttachment({ sourceKey: name, name, text: `what ${name} holds` }, { atEnd: true, focus: false }); });
/** What the box holds: its words, then its files. */
export const shows = ({ box }: Chat) => { const now = box.serialize()!; return [now.displayText.trim(), ...now.attachments.map(({ name }) => name)]; };
export const placeholder = ({ pane }: Chat) => pane.querySelector("[data-placeholder]")?.getAttribute("data-placeholder") ?? null;
/** The card in front, or null. */
export const card = ({ pane }: Chat) => pane.querySelector<HTMLElement>("[data-in-frame]:not([inert]) [data-ask]");
