import { afterEach, expect, it, vi } from "vitest";
import { localChatOpened } from "../local-chat-notifications";
import type { ChatThread } from "../store";

const send = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => ({ status: "connected" }) }));
vi.mock("../../platform/bridge/workspace-bridge", () => ({ workspaceOp: send }));

afterEach(() => {
  vi.unstubAllGlobals();
  send.mockClear();
});

it("keeps restore, cloud and paired computers out of Local note delivery", () => {
  const local = { id: "lead", folder: "/repo" } as ChatThread;
  vi.stubGlobal("navigator", { userActivation: { isActive: false } });
  localChatOpened(local);
  vi.stubGlobal("navigator", { userActivation: { isActive: true } });
  localChatOpened({ ...local, folder: "cloud://org/workspace" });
  localChatOpened({ ...local, id: "remote://host/lead" });
  expect(send).not.toHaveBeenCalled();
  localChatOpened(local);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.anything(), "local.chatOpened", { chatId: "lead", folder: "/repo" }, 10_000, true);
});
