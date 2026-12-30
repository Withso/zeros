import { Unplug } from "lucide-react";
import { describe, expect, it } from "vitest";

import {
  CHAT_UNAVAILABLE_COPY,
  ELEMENT_WITHOUT_CHAT_COPY,
  browserCardText,
  browserStopFailedCopy,
  describeBrowserPopup,
  describeFramePermissionAsk,
  describeFramePermissionBlocked,
  describeBrowserClose,
  describeElementAddedToChat,
  describeBrowserFrameStatus,
  describeBrowserSessionNotice,
  formatBrowserBytes,
  popupDisplayAddress,
} from "../browser-notice-copy";

const page = { agent: "Claude Code", pageUrl: "https://shop.example/cart" };

describe("Browser card copy", () => {
  it("turns the frame's statuses into card titles with one line under them", () => {
    expect(
      describeBrowserFrameStatus({ tone: "error", message: "Can't reach the Zeros engine." }, false),
    ).toEqual({
      tone: "error",
      title: "Can’t reach the Zeros engine",
      description: "Local previews pause until it’s back.",
      icon: Unplug,
    });
    expect(
      describeBrowserFrameStatus({ tone: "pending", message: "Starting the Zeros engine…" }, false),
    ).toMatchObject({ tone: "neutral", title: "Starting the Zeros engine…" });
    expect(
      describeBrowserFrameStatus({ tone: "pending", message: "Starting the Zeros engine…" }, false).icon,
    ).toBeDefined();
    expect(
      describeBrowserFrameStatus({ tone: "error", message: "Couldn’t load the preview." }, true).title,
    ).toBe("Couldn’t connect to the browser");
    expect(
      describeBrowserFrameStatus({ tone: "error", message: "Couldn’t load the preview." }, true, "Claude Code")
        .description,
    ).toBe("Try again, or ask Claude Code to open the page again.");
    expect(
      describeBrowserFrameStatus({ tone: "error", message: "Couldn’t load the preview." }, true).description,
    ).toBe("Try again, or ask the agent to open the page again.");
  });

  it("says why main closed an agent's page, and nothing when its chat went", () => {
    expect(describeBrowserClose("idle", "Claude Code")).toMatchObject({
      tone: "neutral",
      title: "Closed after 20 minutes in the background",
      description: "Reopen to pick up where Claude Code left off.",
      action: "Reopen",
    });
    expect(describeBrowserClose("evicted", "Claude Code")).toMatchObject({
      title: "Closed to make room for another chat’s browser",
      description: "Up to 8 agent browsers stay open.",
      action: "Reopen",
    });
    expect(describeBrowserClose("crashed", "Claude Code")).toMatchObject({
      tone: "error",
      title: "This page crashed",
      action: "Reload",
    });
    expect(describeBrowserClose("chat-deleted", "Claude Code")).toBeNull();
    expect(describeBrowserClose(undefined, "Claude Code")).toBeNull();
  });

  it("describes downloads through their life", () => {
    const base = { kind: "download", downloadId: "download-1", fileName: "report.csv" } as const;
    expect(
      describeBrowserSessionNotice({ ...base, state: "progress", receivedBytes: 1_500_000, totalBytes: 12_000_000 }, page),
    ).toEqual({ tone: "neutral", title: "Downloading report.csv", description: "1.5 MB of 12 MB" });
    expect(
      describeBrowserSessionNotice({ ...base, state: "done", receivedBytes: 2_400, totalBytes: 2_400 }, page),
    ).toEqual({ tone: "ok", title: "Downloaded report.csv", description: "2.4 KB · saved to Downloads" });
    for (const [failure, line] of [
      ["too-large", "Files over 100 MB aren’t downloaded in the agent’s browser."],
      ["timed-out", "It took longer than 5 minutes."],
      ["not-saved", "It couldn’t be saved to Downloads."],
      ["interrupted", "The download stopped."],
    ] as const) {
      expect(
        describeBrowserSessionNotice({ ...base, state: "failed", receivedBytes: 0, totalBytes: 0, failure }, page),
      ).toEqual({ tone: "error", title: "Didn’t download report.csv", description: line });
    }
  });

  it("describes several files, the chosen folder, and downloads that never start", () => {
    const base = {
      kind: "download", downloadId: "download-1", fileName: "a.csv", count: 3, folder: "exports", site: "http://localhost:3000",
      receivedBytes: 2_400, totalBytes: 2_400,
    } as const;
    const words = (notice: Partial<Parameters<typeof describeBrowserSessionNotice>[0]>) => {
      const copy = describeBrowserSessionNotice({ ...base, ...notice } as never, page);
      return copy?.description ? [copy.title, copy.description] : [copy?.title];
    };
    expect(words({ state: "progress" })).toEqual(["Downloading 3 files", "2.4 KB of 2.4 KB"]);
    expect(words({ state: "done" })).toEqual(["Downloaded 3 files", "2.4 KB · saved to exports"]);
    expect(words({ state: "failed", failure: "not-saved" })).toEqual(["Didn’t download 3 files", "They couldn’t be saved to exports."]);
    expect(words({ state: "failed", failure: "not-saved", count: 1 })).toEqual(["Didn’t download a.csv", "It couldn’t be saved to exports."]);
    expect(words({ state: "off" })).toEqual(["Downloads are turned off"]);
    expect(words({ state: "limit" })).toEqual(["Stopped more downloads from localhost:3000"]);
  });

  it("describes popups, dialogs, sign-in and timed-out approvals", () => {
    expect(describeBrowserSessionNotice({ kind: "popup", url: "https://pay.example/checkout" }, page)).toEqual({
      tone: "neutral",
      title: "shop.example tried to open a new window",
      description: "pay.example/checkout",
    });
    expect(
      describeBrowserSessionNotice({ kind: "dialog", dialog: "confirm", message: "Leave this page?" }, page),
    ).toEqual({
      tone: "neutral",
      title: "The page asked: “Leave this page?”",
      description: "Claude Code’s browser answered Cancel.",
    });
    expect(
      describeBrowserSessionNotice({ kind: "dialog", dialog: "alert", message: "" }, page),
    ).toMatchObject({ title: "The page showed a dialog", description: "Claude Code’s browser closed it." });
    expect(
      describeBrowserSessionNotice({ kind: "sign-in", origin: "https://intranet.example:8080" }, page)?.title,
    ).toBe("intranet.example:8080 needs a username and password");
    expect(
      describeBrowserSessionNotice({ kind: "approval-timed-out", confirmationId: "c-1" }, page),
    ).toEqual({
      tone: "warn",
      title: "Approval timed out",
      description: "Claude Code was told no after 4 minutes. It can ask again.",
    });
  });

  it("formats sizes and addresses compactly", () => {
    expect(formatBrowserBytes(999)).toBe("999 B");
    expect(formatBrowserBytes(1_000)).toBe("1 KB");
    expect(formatBrowserBytes(150_000_000)).toBe("150 MB");
    expect(formatBrowserBytes(3_200_000_000)).toBe("3.2 GB");
    expect(popupDisplayAddress("https://example.com/")).toBe("example.com");
  });

  it("names the camera and microphone a preview page asks for, never media", () => {
    const origin = "http://localhost:5173";
    expect(describeFramePermissionAsk(origin, ["camera"]).title).toBe(
      "localhost:5173 wants to use your camera",
    );
    expect(describeFramePermissionAsk(origin, ["microphone"]).title).toBe(
      "localhost:5173 wants to use your microphone",
    );
    expect(describeFramePermissionAsk(origin, ["camera", "microphone"]).title).toBe(
      "localhost:5173 wants to use your camera and microphone",
    );
    expect(describeFramePermissionBlocked(origin, ["notifications"], "page")).toEqual({
      tone: "neutral",
      title: "Notifications were blocked for localhost:5173",
      description: "Pages in Zeros can’t show notifications.",
    });
    expect(describeFramePermissionBlocked(origin, ["camera", "microphone"], "system").description).toBe(
      "Turn on camera and microphone access for Zeros in System Settings.",
    );
    expect(describeBrowserPopup("", "https://a.example/x")).toEqual({
      tone: "neutral",
      title: "This page tried to open a new window",
      description: "a.example/x",
    });
  });
});

describe("Element to chat card copy", () => {
  it("names the element and the chat, as the design does", () => {
    expect(describeElementAddedToChat("LoginForm", "Fix login redirect")).toEqual({
      tone: "ok",
      title: "Added LoginForm to Fix login redirect",
    });
    expect(describeElementAddedToChat("button", null).title).toBe("Added button to the chat");
    expect(ELEMENT_WITHOUT_CHAT_COPY).toEqual({
      tone: "neutral",
      title: "Open a chat to add this element",
    });
    expect(CHAT_UNAVAILABLE_COPY.title).toBe("This chat isn’t available");
  });

  it("cuts a long element name and chat title with an ellipsis", () => {
    const title = describeElementAddedToChat("A".repeat(200), "B".repeat(200)).title;
    expect(title).toBe(`Added ${"A".repeat(39)}… to ${"B".repeat(47)}…`);
    expect(browserCardText("short", 10)).toBe("short");
    expect(browserCardText("exactly10!", 10)).toBe("exactly10!");
    expect(browserCardText("eleven char", 10)).toBe("eleven ch…");
  });

  it("never splits a character made of two code units", () => {
    expect(browserCardText("😀".repeat(12), 10)).toBe(`${"😀".repeat(9)}…`);
  });

  it("keeps page-named text to one plain line", () => {
    expect(browserCardText("Login\n\tForm\u0000", 40)).toBe("Login Form");
    expect(browserCardText("\u202eevil\u202c\u2066Name\u2069\u200f", 40)).toBe("evilName");
    // The Arabic letter mark is a direction mark like U+200E and U+200F.
    expect(browserCardText("\u061cLogin\u061cForm", 40)).toBe("LoginForm");
    expect(describeElementAddedToChat("  \u202e ", "  ").title).toBe(
      "Added the element to the chat",
    );
  });

  it("names who couldn't stop, falling back to the agent", () => {
    expect(browserStopFailedCopy("Claude Code")).toEqual({
      tone: "error",
      title: "Couldn’t stop Claude Code",
      description: "Try again, or press esc in the page.",
    });
    expect(browserStopFailedCopy("  ").title).toBe("Couldn’t stop the agent");
  });
});
