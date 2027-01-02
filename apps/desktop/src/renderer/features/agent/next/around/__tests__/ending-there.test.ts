// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import type { AgentMessage } from "../../../use-agent-session";
import { FrameHost, FrameProvider } from "../../look";
import { HOST_ENDS } from "../host-notes";
import { TurnEnding, type TurnEndingProps } from "../turn-ending";

const mocks = vi.hoisted(() => ({ send: vi.fn(async (_again?: string) => {}) }));
vi.mock("../../../../remote-hosts/remote-interruption", () => ({ useSendThere: () => mocks.send, useComputerName: () => "studio" }));
vi.mock("../../../../remote-hosts/use-machine-page", () => ({ useRemoteAgentSignIn: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0)) end(); mocks.send.mockClear(); });

const chatId = remoteScopedId({ hostId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }, crypto.randomUUID());
const note = { id: "n", kind: "error_notice", severity: "warning", recoverable: true, message: HOST_ENDS.limit, createdAt: 2 } as AgentMessage;
const step = { id: "s", kind: "tool", toolCallId: "s", title: "Edit", status: "completed", createdAt: 1, updatedAt: 1 } as unknown as AgentMessage;
async function again(events: AgentMessage[], attachments?: object[]) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  ends.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => root.render(createElement(FrameProvider, null, createElement(FrameHost, null, createElement("textarea")), createElement(TurnEnding, {
    chatId, turnId: "t1", folder: null, events, turn: { status: "failed", stopReason: null }, last: true, live: false, failure: null, signIn: null, agentId: "claude", active: true, reads: false,
    prompt: { id: "t1", kind: "text", role: "user", text: "Repair it", createdAt: 1, attachments },
  } as unknown as TurnEndingProps))));
  const button = [...host.querySelectorAll("button")].find((each) => each.textContent === "Try again");
  await act(async () => button?.click());
  return { button, sent: mocks.send.mock.calls };
}

it("goes on with work that was begun on the other computer, instead of doing it twice", async () => {
  expect((await again([step, note])).sent).toEqual([[]]);
});
it("sends the same message again when nothing was done yet", async () => {
  expect((await again([note])).sent).toEqual([["Repair it"]]);
});
it("has no button for a message with files that did nothing, because they can't be sent from here again", async () => {
  expect((await again([note], [{ name: "a.png" }])).button).toBeUndefined();
  expect((await again([step, note], [{ name: "a.png" }])).sent).toEqual([[]]);
});
