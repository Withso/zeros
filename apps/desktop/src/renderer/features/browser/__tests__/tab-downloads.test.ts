import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]) => true as unknown),
  dispatch: vi.fn(),
  section: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
  state: { workbenchByScope: {} as Record<string, { tabs: { id: string; url?: string }[] }> },
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: fixture.invoke,
}));
vi.mock("../../../shared/ui/primitives/elements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shared/ui/primitives/elements")>()),
  toast: fixture.toast,
}));
vi.mock("../../settings/settings-navigation", () => ({ requestUserSettingsSection: fixture.section }));
vi.mock("../../../state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/store")>()),
  useWorkspaceStore: { getState: () => ({ ...fixture.state, dispatch: fixture.dispatch }) },
}));

import type { TabDownload } from "../../../../../shared/browser-downloads";
import {
  browserNoticeTabHost,
  browserNotices,
  closeBrowserNotice,
  resetBrowserNoticesForTests,
  runBrowserNoticeAction,
} from "../browser-notice-store";
import { leaveWorkspaceDownloads, presentMissedDownload, presentTabDownload, resetTabDownloadsForTests } from "../tab-downloads";

const FOLDER = "/work/web";
const HOST = browserNoticeTabHost(FOLDER, "tab-1");
const download = (state: TabDownload["state"], input: Partial<TabDownload> = {}): TabDownload => ({
  id: "download-1", frameName: "zeros-browser-tab-1", state, fileName: "report.csv", count: 1,
  site: "http://localhost:3000", receivedBytes: 142, totalBytes: 142, folder: "exports", ...input,
});
const cards = (host = HOST) =>
  browserNotices(host).map(({ title, description, actions, tone, whole }) => ({
    title, tone, ...(whole ? { whole } : {}), ...(description ? { description } : {}), actions: actions?.map(({ label, variant }) => (variant ? `${label}*` : label)) ?? [],
  }));

beforeEach(() => {
  resetBrowserNoticesForTests();
  resetTabDownloadsForTests();
  vi.clearAllMocks();
  fixture.state.workbenchByScope = {
    "/work/other": { tabs: [{ id: "tab-9" }] },
    [FOLDER]: { tabs: [{ id: "tab-1", url: "http://localhost:3000/orders" }, { id: "tab-2" }] },
  };
});

describe("the question", () => {
  it("shows in the tab of the page and sends the answer with what was asked", () => {
    presentTabDownload(download("ask"));
    expect(cards()).toEqual([
      { title: "Download “report.csv” from localhost:3000?", tone: "neutral", whole: true, actions: ["Don’t download", "Download*"] },
    ]);
    runBrowserNoticeAction(HOST, "download:download-1", 1);
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-answer", { id: "download-1", allow: true, count: 1 });
    runBrowserNoticeAction(HOST, "download:download-1", 0);
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-answer", { id: "download-1", allow: false, count: 1 });
  });

  it("changes in place when the page started more files", () => {
    presentTabDownload(download("ask"));
    presentTabDownload(download("ask", { count: 3 }));
    expect(cards().map(({ title }) => title)).toEqual(["Download 3 files from localhost:3000?"]);
    runBrowserNoticeAction(HOST, "download:download-1", 1);
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-answer", { id: "download-1", allow: true, count: 3 });
  });

  it("counts a closed card as no, and goes when it is over", () => {
    presentTabDownload(download("ask"));
    closeBrowserNotice(HOST, "download:download-1");
    expect(fixture.invoke).toHaveBeenCalledExactlyOnceWith("browser:download-answer", { id: "download-1", allow: false, count: 1 });
    presentTabDownload(download("ask", { id: "download-2" }));
    presentTabDownload(download("gone", { id: "download-2" }));
    expect(cards()).toEqual([]);
  });

  it("finds its tab also when the frame's name says where the workspace runs", () => {
    presentTabDownload(download("ask", { frameName: "zeros-browser-elsewhere:tab-1" }));
    expect(cards()).toHaveLength(1);
    expect(fixture.invoke).not.toHaveBeenCalled();
    presentTabDownload(download("ask", { id: "download-2", frameName: "zeros-browser-elsewhere:other-tab-1" }));
    expect(cards()).toHaveLength(1);
  });

  it("shows the address bar's address when main names none, as for a Cloud preview", () => {
    presentTabDownload(download("ask", { site: null }));
    expect(cards()[0]!.title).toBe("Download “report.csv” from localhost:3000?");
  });

  it("names no address that isn't the preview's own when its tab moved on or shows another one", () => {
    fixture.state.workbenchByScope[FOLDER]!.tabs[0]!.url = "https://grant-7f3a.preview.example/orders";
    presentTabDownload(download("ask", { site: null }));
    expect(cards()[0]!.title).toBe("Download “report.csv” from this page?");
  });

  it("keeps the ending of a long name in sight", () => {
    presentTabDownload(download("ask", { fileName: `${"quarterly-report-".repeat(12)}2026.csv.app` }));
    expect(cards()[0]!.title).toMatch(/^Download “quarterly-report-.*….*2026\.csv\.app” from localhost:3000\?$/);
  });
});

describe("how it goes", () => {
  it("counts up with a way to stop, then says where the file is", () => {
    presentTabDownload(download("progress", { receivedBytes: 1_200_000, totalBytes: 4_800_000 }));
    expect(cards()).toEqual([
      { title: "Downloading report.csv", description: "1.2 MB of 4.8 MB", tone: "neutral", actions: ["Stop"] },
    ]);
    runBrowserNoticeAction(HOST, "download:download-1", 0);
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-stop", { id: "download-1" });
    presentTabDownload(download("done", { fileName: "report (2).csv" }));
    expect(cards()).toEqual([
      { title: "Downloaded report (2).csv", description: "142 B · saved to exports", tone: "ok", actions: ["Show in Finder"] },
    ]);
    runBrowserNoticeAction(HOST, "download:download-1", 0);
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-reveal", { id: "download-1" });
  });

  it("stays quiet after its progress card was closed, and still says how it ended", () => {
    presentTabDownload(download("progress"));
    closeBrowserNotice(HOST, "download:download-1");
    presentTabDownload(download("progress", { receivedBytes: 150 }));
    expect(cards()).toEqual([]);
    presentTabDownload(download("done"));
    expect(cards()[0]!.title).toBe("Downloaded report.csv");
  });

  it("offers the setting when the folder didn't take the file or downloads are off", () => {
    presentTabDownload(download("failed", { failure: "not-saved" }));
    presentTabDownload(download("off", { id: "off:zeros-browser-tab-1" }));
    presentTabDownload(download("failed", { id: "download-3", failure: "interrupted", count: 2 }));
    presentTabDownload(download("limit", { id: "limit:zeros-browser-tab-1" }));
    expect(cards()).toEqual([
      { title: "Didn’t download report.csv", description: "It couldn’t be saved to exports.", tone: "error", actions: ["Open Settings"] },
      { title: "Downloads are turned off", tone: "neutral", actions: ["Open Settings"] },
      { title: "Didn’t download 2 files", description: "The download stopped.", tone: "error", actions: [] },
      { title: "Stopped more downloads from localhost:3000", tone: "neutral", whole: true, actions: [] },
    ]);
    runBrowserNoticeAction(HOST, "download:off:zeros-browser-tab-1", 0);
    expect(fixture.section).toHaveBeenCalledExactlyOnceWith("browser-use");
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "SET_ACTIVE_PAGE", page: "settings" });
  });
});

describe("when the tab is gone", () => {
  const closeTab = () => { fixture.state.workbenchByScope[FOLDER] = { tabs: [{ id: "tab-2" }] }; };

  it("tells main, and says the end in the app's own toast", () => {
    presentTabDownload(download("progress"));
    closeTab();
    presentTabDownload(download("progress", { receivedBytes: 150 }));
    presentTabDownload(download("progress", { receivedBytes: 160 }));
    expect(fixture.invoke.mock.calls).toEqual([["browser:download-tabs-closed", { frameNames: ["zeros-browser-tab-1"] }]]);
    presentTabDownload(download("done"));
    expect(fixture.toast.success).toHaveBeenCalledExactlyOnceWith("Saved report.csv", {
      action: { label: "Show in Finder", onClick: expect.any(Function) },
    });
    fixture.toast.success.mock.calls[0]![1].action.onClick();
    expect(fixture.invoke).toHaveBeenLastCalledWith("browser:download-reveal", { id: "download-1" });
  });

  it("says a failure in a toast with the card's words", () => {
    presentTabDownload(download("progress"));
    closeTab();
    presentTabDownload(download("failed", { failure: "not-saved" }));
    expect(fixture.toast.error).toHaveBeenCalledExactlyOnceWith("Didn’t download report.csv", {
      description: "It couldn’t be saved to exports.",
      action: { label: "Open Settings", onClick: expect.any(Function) },
    });
    presentTabDownload(download("failed", { id: "download-2", failure: "interrupted" }));
    expect(fixture.toast.error).toHaveBeenLastCalledWith("Didn’t download report.csv", { description: "The download stopped." });
  });

  it("does the same for an archived workspace, whose tabs stay for a restore", () => {
    presentTabDownload(download("ask"));
    presentTabDownload(download("progress", { id: "download-2" }));
    presentTabDownload(download("ask", { id: "download-3", frameName: "zeros-browser-tab-9" }));
    leaveWorkspaceDownloads((folder) => folder === FOLDER);
    expect(cards()).toEqual([]);
    expect(cards(browserNoticeTabHost("/work/other", "tab-9"))).toHaveLength(1);
    expect(fixture.invoke.mock.calls).toEqual([["browser:download-tabs-closed", { frameNames: ["zeros-browser-tab-1"] }]]);
    presentTabDownload(download("done", { id: "download-2", count: 2 }));
    presentTabDownload(download("failed", { id: "download-2:failed", failure: "interrupted" }));
    expect(cards()).toEqual([]);
    expect(fixture.toast.success.mock.calls[0]![0]).toBe("Saved 2 files");
    expect(fixture.toast.error).toHaveBeenCalledTimes(1);
  });

  it("says in a toast what failed while there was no window, and shows again what still loads", () => {
    presentMissedDownload(download("failed", { failure: "interrupted" }));
    expect(fixture.toast.error).toHaveBeenCalledExactlyOnceWith("Didn’t download report.csv", { description: "The download stopped." });
    expect(cards()).toEqual([]);
    presentMissedDownload(download("progress", { id: "download-2" }));
    presentTabDownload(download("ask", { id: "download-3" }));
    // An older word about it than the one that came by itself.
    presentMissedDownload(download("progress", { id: "download-3" }));
    expect(cards().map(({ actions }) => actions)).toEqual([["Stop"], ["Don’t download", "Download*"]]);
  });

  it("asks nothing for a tab that is gone", () => {
    closeTab();
    presentTabDownload(download("ask"));
    expect(fixture.invoke).toHaveBeenCalledExactlyOnceWith("browser:download-tabs-closed", { frameNames: ["zeros-browser-tab-1"] });
    expect(cards()).toEqual([]);
    expect(fixture.toast.error).not.toHaveBeenCalled();
  });
});
