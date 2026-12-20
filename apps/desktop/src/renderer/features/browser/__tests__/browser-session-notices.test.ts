import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]) => true as unknown),
  dispatch: vi.fn(),
  openSession: vi.fn(),
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: fixture.invoke,
  nativeListen: vi.fn(async () => () => undefined),
}));
vi.mock("../../../state/open-session", () => ({ openSession: fixture.openSession }));
vi.mock("../../../state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/store")>()),
  useWorkspaceStore: {
    getState: () => ({
      chats: [{ id: "conversation-1", folder: "/work/web", agentName: "Claude Code" }],
      workbenchByScope: {},
      dispatch: fixture.dispatch,
    }),
  },
}));

import { presentBrowserSessionNotice } from "../browser-session-notices";
import {
  browserNoticeConversationHost,
  browserNotices,
  closeBrowserNotice,
  resetBrowserNoticesForTests,
  runBrowserNoticeAction,
} from "../browser-notice-store";
import type { BrowserSessionNotice } from "@zeros/protocol/browser-tools";

const HOST = browserNoticeConversationHost("conversation-1");
const present = (notice: BrowserSessionNotice) =>
  presentBrowserSessionNotice({
    browserSessionId: "browser_a",
    workspaceId: "workspace-1",
    conversationId: "conversation-1",
    notice,
  });

beforeEach(() => {
  resetBrowserNoticesForTests();
  fixture.invoke.mockClear();
  fixture.dispatch.mockClear();
  fixture.openSession.mockClear();
});

describe("agent page notices", () => {
  it("keeps one card per download, ending with Show in Finder by id only", () => {
    const download = { kind: "download", downloadId: "download-1", fileName: "a.csv", receivedBytes: 1, totalBytes: 10 } as const;
    present({ ...download, state: "progress" });
    present({ ...download, state: "done", receivedBytes: 10 });
    const cards = browserNotices(HOST);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ title: "Downloaded a.csv", tone: "ok" });
    runBrowserNoticeAction(HOST, cards[0]!.id, 0);
    expect(fixture.invoke).toHaveBeenCalledWith("browser_session_reveal_download", { downloadId: "download-1" });
  });

  it("drops the progress card when Stop or a closed page cancels the download", () => {
    const download = { kind: "download", downloadId: "download-2", fileName: "b.zip", receivedBytes: 1, totalBytes: 10 } as const;
    present({ ...download, state: "progress" });
    expect(browserNotices(HOST)).toHaveLength(1);
    present({ ...download, state: "cancelled" });
    expect(browserNotices(HOST)).toEqual([]);
  });

  it("keeps a closed progress card closed, then still shows the result", () => {
    const download = { kind: "download", downloadId: "download-3", fileName: "c.zip", receivedBytes: 1, totalBytes: 10 } as const;
    present({ ...download, state: "progress" });
    closeBrowserNotice(HOST, "download:download-3");
    present({ ...download, state: "progress", receivedBytes: 5 });
    expect(browserNotices(HOST)).toEqual([]);
    present({ ...download, state: "done", receivedBytes: 10 });
    expect(browserNotices(HOST)).toHaveLength(1);
    expect(browserNotices(HOST)[0]).toMatchObject({ title: "Downloaded c.zip" });
  });

  it("opens a blocked popup in the person's own preview tab", () => {
    present({ kind: "popup", url: "https://pay.example/checkout" });
    const [card] = browserNotices(HOST);
    expect(card?.actions?.[0]?.label).toBe("Open in a new tab");
    runBrowserNoticeAction(HOST, card!.id, 0);
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "/work/web" }),
    );
    expect(browserNotices(HOST)).toEqual([]);
  });

  it("names the agent when an approval timed out, and opens its chat", () => {
    present({ kind: "approval-timed-out", confirmationId: "c-1" });
    const [card] = browserNotices(HOST);
    expect(card).toMatchObject({
      tone: "warn",
      description: "Claude Code was told no after 4 minutes. It can ask again.",
    });
    runBrowserNoticeAction(HOST, card!.id, 0);
    expect(fixture.openSession).toHaveBeenCalledWith(fixture.dispatch, "conversation-1");
  });

  it("asks for sign-in on the chat's stack, and the ask stays", () => {
    present({ kind: "sign-in", origin: "https://intranet.example" });
    const [card] = browserNotices(HOST);
    expect(card?.title).toBe("intranet.example needs a username and password");
    expect(card?.autoDismissMs).toBeUndefined();
  });

  it("says what a page asked and how the agent's browser answered", () => {
    present({ kind: "dialog", dialog: "prompt", message: "Your name?" });
    present({ kind: "dialog", dialog: "prompt", message: "Your name?" });
    expect(browserNotices(HOST)).toHaveLength(1);
    expect(browserNotices(HOST)[0]).toMatchObject({
      title: "The page asked: “Your name?”",
      description: "Claude Code’s browser answered Cancel.",
    });
  });

  it("counts denied requests on one card and starts over once it closes", () => {
    present({ kind: "approvals-denied" });
    expect(browserNotices(HOST)).toEqual([
      expect.objectContaining({ id: "approvals-denied", title: "Denied 1 browser request", tone: "warn" }),
    ]);
    present({ kind: "approvals-denied" });
    expect(browserNotices(HOST)).toHaveLength(1);
    expect(browserNotices(HOST)[0]).toMatchObject({
      title: "Denied 2 browser requests",
      description: "Too many were waiting. Claude Code can ask again.",
    });
    closeBrowserNotice(HOST, "approvals-denied");
    present({ kind: "approvals-denied" });
    expect(browserNotices(HOST)[0]).toMatchObject({ title: "Denied 1 browser request" });
  });
});
