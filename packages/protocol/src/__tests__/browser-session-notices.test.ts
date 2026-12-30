import { describe, expect, it } from "vitest";

import {
  BROWSER_SESSION_CLOSE_REASONS,
  parseBrowserSessionNoticeEvent,
} from "../browser-tools";

const base = {
  browserSessionId: "browser_abc-DEF",
  workspaceId: "workspace-1",
  conversationId: "conversation-1",
};
const parse = (notice: unknown, extra: Record<string, unknown> = {}) =>
  parseBrowserSessionNoticeEvent({ ...base, ...extra, notice });

describe("browser session notice events", () => {
  it("names every reason main closes a page without the person", () => {
    expect([...BROWSER_SESSION_CLOSE_REASONS].sort()).toEqual(
      ["chat-deleted", "crashed", "evicted", "idle"],
    );
  });

  it("accepts each notice kind main sends", () => {
    const download = {
      kind: "download",
      downloadId: "download-0123abcd",
      state: "failed",
      fileName: "report.csv",
      receivedBytes: 10,
      totalBytes: 20,
      failure: "too-large",
    };
    expect(parse(download)).toEqual({ ...base, notice: download });
    const { failure: _failure, ...progress } = download;
    expect(parse({ ...progress, state: "cancelled" })?.notice).toMatchObject({
      state: "cancelled",
    });
    const several = { ...progress, state: "limit", count: 3, folder: "exports", site: "http://localhost:3000" };
    expect(parse(several)?.notice).toEqual(several);
    expect(parse({ ...several, state: "off", count: 0, folder: 4, site: "file:///etc" })?.notice).toEqual({ ...progress, state: "off" });
    expect(parse({ kind: "popup", url: "https://example.com/a" })?.notice).toEqual({
      kind: "popup",
      url: "https://example.com/a",
    });
    expect(parse({ kind: "dialog", dialog: "confirm", message: "Leave?" })?.notice).toEqual({
      kind: "dialog",
      dialog: "confirm",
      message: "Leave?",
    });
    expect(parse({ kind: "sign-in", origin: "https://intranet.example" })?.notice).toEqual({
      kind: "sign-in",
      origin: "https://intranet.example",
    });
    expect(
      parse({ kind: "approval-timed-out", confirmationId: "8f14e45f-ceea-467a-9575-0c3f4f1a2b3c" })?.notice.kind,
    ).toBe("approval-timed-out");
    expect(parse({ kind: "approvals-denied" })?.notice).toEqual({ kind: "approvals-denied" });
  });

  it("rejects ids, addresses and text a page could abuse", () => {
    expect(parse({ kind: "popup", url: "https://example.com/" }, { browserSessionId: "../x y" })).toBeNull();
    expect(parse({ kind: "popup", url: "javascript:alert(1)" })).toBeNull();
    expect(parse({ kind: "popup", url: "https://user:pass@example.com/" })).toBeNull();
    expect(parse({ kind: "popup", url: `https://example.com/${"a".repeat(2_100)}` })).toBeNull();
    expect(parse({ kind: "sign-in", origin: "https://example.com/path" })).toBeNull();
    expect(parse({ kind: "sign-in", origin: "file://" })).toBeNull();
    expect(parse({ kind: "dialog", dialog: "print", message: "Hi" })).toBeNull();
    expect(parse({ kind: "dialog", dialog: "alert", message: "x".repeat(400) })).toBeNull();
    expect(
      parse({
        kind: "download",
        downloadId: "download-1",
        state: "done",
        fileName: "a.txt",
        receivedBytes: -1,
        totalBytes: 0,
      }),
    ).toBeNull();
    expect(
      parse({
        kind: "download",
        downloadId: "download-1",
        state: "done",
        fileName: "a.txt",
        receivedBytes: 1,
        totalBytes: 1,
        failure: "virus",
      }),
    ).toBeNull();
    expect(parse({ kind: "camera" })).toBeNull();
    expect(parseBrowserSessionNoticeEvent(null)).toBeNull();
    expect(parseBrowserSessionNoticeEvent([])).toBeNull();
  });
});
