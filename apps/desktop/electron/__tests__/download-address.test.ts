import { describe, expect, it } from "vitest";

import {
  downloadQuestion,
  downloadSiteName,
  parseBrowserDownloadSettings,
  parseTabDownload,
  shortDownloadName,
} from "../../shared/browser-downloads";
import { downloadSite, pageTitle } from "../browser/download-address";

describe("the site a file comes from", () => {
  it.each([
    ["http://localhost:3000/report.csv", "http://localhost:3000/orders", "http://localhost:3000"],
    ["https://cdn.example/a.zip", "http://localhost:3000/", "https://cdn.example"],
    ["blob:http://localhost:3000/4f1c", "http://localhost:3000/orders", "http://localhost:3000"],
    ["blob:null/4f1c", "http://localhost:3000/orders", "http://localhost:3000"],
    ["data:text/csv,a", "http://localhost:3000/orders", "http://localhost:3000"],
    ["data:text/csv,a", "about:srcdoc", null],
  ])("of %s on %s is %s", (url, page, site) => {
    expect(downloadSite(url, page)).toBe(site);
  });
});

describe("a page's title", () => {
  it("names a file, unless it is only the page's address", () => {
    expect(pageTitle("  Orders 2026 ", "http://localhost:3000/orders")).toBe("Orders 2026");
    expect(pageTitle("localhost:3000/orders", "http://localhost:3000/orders")).toBe("");
    expect(pageTitle("", "http://localhost:3000/orders")).toBe("");
  });
});

describe("the words for a download", () => {
  it("name one file, or how many", () => {
    expect(downloadQuestion({ fileName: "report.csv", count: 1 }, "http://localhost:3000")).toBe("Download “report.csv” from localhost:3000?");
    expect(downloadQuestion({ fileName: "report.csv", count: 3 }, "https://shop.example")).toBe("Download 3 files from shop.example?");
  });

  it("say where a name ends, so that it can't pass for the site", () => {
    const ask = (fileName: string) => downloadQuestion({ fileName, count: 1 }, "https://evil.example");
    expect(ask("report.csv from apple.com")).toBe("Download “report.csv from apple.com” from evil.example?");
    for (const quote of ["”", "\"", "»", "″", "＂"]) {
      expect(ask(`a.csv${quote} from apple.com`)).toBe("Download “a.csv’ from apple.com” from evil.example?");
    }
  });

  it("keep the end of a long site, which says whose it is", () => {
    const name = downloadSiteName("https://accounts.google.com.signin.security.check.evil.example:8443");
    expect(name).toBe("…\u2060in.security.check.evil.example:8443");
    expect(downloadSiteName("http://localhost:3000")).toBe("localhost:3000");
    expect(downloadSiteName("http://[2001:db8:85a3:8d3:1319:8a2e:370:7348]:3000")).toMatch(/^…\u2060.*:7348\]:3000$/);
  });

  it("keep the ending of a long name", () => {
    const short = shortDownloadName(`${"a".repeat(200)} invoice.pdf.command`);
    expect(Array.from(short).length).toBeLessThanOrEqual(36);
    expect(short).toMatch(/…oice\.pdf\.command$/);
    expect(shortDownloadName("数据报告.csv")).toBe("数据报告.csv");
  });
});

describe("what main tells the window", () => {
  const download = {
    id: "download-1", frameName: "zeros-browser-tab-1", state: "ask", fileName: "report.csv", count: 1,
    site: null, receivedBytes: 0, totalBytes: 0, folder: "exports",
  };
  it("is taken only when it is whole", () => {
    expect(parseTabDownload({ ...download, path: "/Users/person/exports/report.csv" })).toEqual(download);
    for (const wrong of [{ state: "maybe" }, { count: 0 }, { id: "" }, { site: 3 }, { receivedBytes: -1 }, { failure: "because" }, { frameName: undefined }]) {
      expect(parseTabDownload({ ...download, ...wrong })).toBeNull();
    }
    expect(parseBrowserDownloadSettings({ permission: "ask", folder: "~/exports" })).toEqual({ permission: "ask", folder: "~/exports" });
    expect(parseBrowserDownloadSettings({ permission: "sometimes", folder: "~/exports" })).toBeNull();
  });
});
