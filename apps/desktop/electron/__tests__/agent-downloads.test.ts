import { parseBrowserSessionNoticeEvent, type BrowserSessionNotice } from "@zeros/protocol/browser-tools";
import { describe, expect, it, vi } from "vitest";

import type { DownloadView } from "../../shared/browser-downloads";
import { agentDownloadResult, agentDownloadSource, type AgentDownloadPage } from "../browser/agent-downloads";

const view = (state: DownloadView["state"], input: Partial<DownloadView> = {}): DownloadView => ({
  id: "download-1", state, fileName: "report.csv", count: 1, site: "http://localhost:3000",
  receivedBytes: 6, totalBytes: 6, folder: "exports", ...input,
});

function setup(url = "http://localhost:3000/orders") {
  const notices: BrowserSessionNotice[] = [];
  const relabel = vi.fn();
  const close = vi.fn(() => reply(false));
  let reply: (allowed: boolean) => void = () => undefined;
  const ask = vi.fn<AgentDownloadPage["ask"]>((_question, opened) => {
    opened({ relabel, close });
    return new Promise((resolve) => { reply = resolve; });
  });
  const answer = vi.fn(() => true);
  const source = agentDownloadSource({
    sessionId: "browser_a",
    page: () => ({ url, title: "Orders" }),
    isNewClick: () => true,
    downloads: () => ({ answer }),
    ask,
    notice: (notice) => notices.push(notice),
    keep: (name) => `/private/${name}`,
  });
  return { notices, relabel, close, ask, answer, source, reply: (allowed: boolean) => reply(allowed) };
}

describe("a download of the agent's page", () => {
  it("asks in the chat with the page's own address, for a file the page built too", async () => {
    const { source, ask, answer, reply } = setup();
    expect(source.site("blob:http://localhost:3000/1")).toBe("http://localhost:3000");
    expect(source.site("data:text/csv,a")).toBe("http://localhost:3000");
    source.show(view("ask"));
    expect(ask.mock.calls[0]![0]).toEqual({
      label: "Download “report.csv” from http://localhost:3000",
      origin: "http://localhost:3000",
      url: "http://localhost:3000/orders",
    });
    reply(true);
    await vi.waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith("download-1", true, 1));
  });

  it("asks once for several files and says how many", async () => {
    const { source, ask, relabel, answer, reply } = setup();
    source.show(view("ask"));
    source.show(view("ask", { count: 2 }));
    source.show(view("ask", { count: 3 }));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(relabel.mock.calls).toEqual([
      ["Download “report.csv” and 1 more file from http://localhost:3000"],
      ["Download “report.csv” and 2 more files from http://localhost:3000"],
    ]);
    reply(false);
    await vi.waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith("download-1", false, 3));
  });

  it("takes the question back when it is over, as when downloads are turned off", async () => {
    const { source, close, notices } = setup();
    source.show(view("ask"));
    source.show(view("gone"));
    expect(close).toHaveBeenCalledTimes(1);
    expect(notices.map((notice) => notice.kind === "download" && notice.state)).toEqual(["cancelled"]);
  });

  it("names the site of a file from elsewhere", () => {
    const { source, ask } = setup();
    source.show(view("ask", { site: "https://cdn.example" }));
    expect(ask.mock.calls[0]![0]).toMatchObject({ origin: "https://cdn.example", url: "https://cdn.example/" });
  });

  it("tells its Browser tab how it went", () => {
    const { source, notices } = setup();
    source.show(view("progress"));
    source.show(view("done", { count: 2 }));
    source.show(view("gone"));
    source.show(view("off", { id: "off:browser_a" }));
    source.show(view("limit", { id: "limit:browser_a" }));
    source.show(view("failed", { id: "download-1:failed", failure: "not-saved" }));
    expect(notices.map((notice) => notice.kind === "download" && [notice.state, notice.count, notice.folder])).toEqual([
      ["progress", 1, "exports"], ["done", 2, "exports"], ["cancelled", 1, "exports"], ["off", 1, "exports"],
      ["limit", 1, "exports"], ["failed", 1, "exports"],
    ]);
    // The window takes only what passes this check.
    for (const notice of notices) {
      const event = { browserSessionId: "browser_a", workspaceId: "workspace-1", conversationId: "chat-1", notice };
      expect(parseBrowserSessionNoticeEvent(event)?.notice).toEqual(notice);
    }
  });
});

describe("what the agent hears", () => {
  const page = { url: "http://localhost:3000/orders", at: 1 };
  const loaded = { name: "report.csv", kept: "/private/report.csv", bytes: 6, mimeType: "text/csv" };

  it("gets its own copy and where the person's is", () => {
    expect(agentDownloadResult({ state: "saved", savedTo: "/Users/a/exports/report (2).csv", ...loaded }, page)).toEqual({
      download: {
        kind: "browser-download", path: "/private/report.csv", name: "report.csv", mimeType: "text/csv", size: 6,
        url: page.url, downloadedAt: 1, savedTo: "/Users/a/exports/report (2).csv",
      },
    });
  });

  it("gets its copy also when the person's folder didn't take one, and hears so", () => {
    const result = agentDownloadResult({ state: "failed", failure: "not-saved", ...loaded }, page);
    expect(result).toMatchObject({ download: { path: "/private/report.csv", note: expect.stringContaining("The download works.") } });
    expect(result).not.toHaveProperty("download.savedTo");
  });

  it("isn't led to change a page that did nothing wrong", () => {
    const off = agentDownloadResult({ state: "off", name: "report.csv" }, page);
    expect(off).toMatchObject({ refusal: { reason: "downloads-off", message: expect.stringMatching(/turned off in Zeros Settings.*its code needs no change/) } });
    const denied = agentDownloadResult({ state: "denied", name: "report.csv" }, page);
    expect(denied).toMatchObject({ refusal: { reason: "not-allowed", message: expect.stringContaining("needs no change") } });
  });

  it("hears why a file never came", () => {
    const failed = (failure: "too-large" | "timed-out" | "interrupted") =>
      agentDownloadResult({ state: "failed", failure, ...loaded, kept: null }, page);
    expect(failed("too-large")).toMatchObject({ refusal: { reason: "too-large" } });
    expect(failed("timed-out")).toMatchObject({ refusal: { reason: "timed-out" } });
    expect(failed("interrupted")).toMatchObject({ refusal: { message: "The connection ended before the file was complete." } });
    expect(agentDownloadResult({ state: "stopped", name: "report.csv" }, page)).toBeNull();
  });
});
