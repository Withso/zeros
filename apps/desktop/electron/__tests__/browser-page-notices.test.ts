import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { browserDownloadDisplayName, saveBrowserDownloadCopy } from "../browser/files";
import {
  LocalCertificateAllowance,
  NoticeThrottle,
  SignInGate,
  downloadNoticeId,
  httpOrigin,
  isLocalCertificateHost,
  pageDialogToken,
  parsePageDialogReport,
  popupNoticeUrl,
} from "../browser/page-notices";

function clock(start = 1_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("HTTP sign-in gate", () => {
  it("cancels a challenge, then answers the next one once with what the person typed", () => {
    const time = clock();
    const gate = new SignInGate(time.now);
    expect(gate.challenge("https://intranet.example")).toBeNull();
    expect(gate.provide("https://intranet.example", "ada", "secret")).toBe(true);
    expect(gate.challenge("https://intranet.example")).toEqual({
      username: "ada",
      password: "secret",
    });
    // Used once: a wrong password asks again instead of looping.
    expect(gate.challenge("https://intranet.example")).toBeNull();
  });

  it("only takes credentials for an origin that asked, recently", () => {
    const time = clock();
    const gate = new SignInGate(time.now);
    expect(gate.provide("https://never-asked.example", "ada", "secret")).toBe(false);
    gate.challenge("https://intranet.example");
    expect(gate.provide("https://other.example", "ada", "secret")).toBe(false);
    time.advance(5 * 60_000 + 1);
    expect(gate.provide("https://intranet.example", "ada", "secret")).toBe(false);
  });

  it("drops armed credentials that wait too long, and rejects bad input", () => {
    const time = clock();
    const gate = new SignInGate(time.now);
    gate.challenge("https://intranet.example");
    expect(gate.provide("https://intranet.example", 1, "secret")).toBe(false);
    expect(gate.provide("https://intranet.example", "ada", "x".repeat(1_025))).toBe(false);
    expect(gate.provide("https://intranet.example", "ada", "secret")).toBe(true);
    time.advance(60_001);
    expect(gate.challenge("https://intranet.example")).toBeNull();
    gate.clear();
    expect(gate.provide("https://intranet.example", "ada", "secret")).toBe(false);
  });
});

describe("armed credentials", () => {
  afterEach(() => vi.useRealTimers());

  it("leave memory when no challenge used them in time", () => {
    vi.useFakeTimers();
    const gate = new SignInGate();
    gate.challenge("https://intranet.example");
    expect(gate.provide("https://intranet.example", "ada", "secret")).toBe(true);
    expect(gate.isArmed("https://intranet.example")).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(gate.isArmed("https://intranet.example")).toBe(false);
  });
});

describe("local certificate allowance", () => {
  it("trusts a local origin's certificate only after it failed and the person continued", () => {
    const time = clock();
    const allowance = new LocalCertificateAllowance(time.now);
    expect(allowance.allow("https://localhost:8443/")).toBe(false);
    expect(allowance.check("https://localhost:8443/app", "sha256/A")).toBe(false);
    expect(allowance.allow("https://localhost:8443/other")).toBe(true);
    expect(allowance.check("https://localhost:8443/app", "sha256/A")).toBe(true);
    // A different certificate for the same origin asks again.
    expect(allowance.check("https://localhost:8443/app", "sha256/B")).toBe(false);
    // Another port is another origin.
    expect(allowance.check("https://localhost:9443/", "sha256/A")).toBe(false);
  });

  it("never offers a way past a public site's certificate", () => {
    const allowance = new LocalCertificateAllowance();
    for (const url of [
      "https://example.com/",
      "https://localhost.example.com/",
      "http://localhost:8443/",
      "https://10.0.0.5/",
    ]) {
      expect(allowance.check(url, "sha256/A")).toBe(false);
      expect(allowance.allow(url)).toBe(false);
    }
    expect(allowance.allow(42)).toBe(false);
  });

  it("forgets a failure the person didn't act on", () => {
    const time = clock();
    const allowance = new LocalCertificateAllowance(time.now);
    allowance.check("https://127.0.0.1:8443/", "sha256/A");
    time.advance(10 * 60_000 + 1);
    expect(allowance.allow("https://127.0.0.1:8443/")).toBe(false);
  });

  it("knows which hosts are on this Mac", () => {
    for (const host of ["localhost", "app.localhost", "127.0.0.1", "127.9.8.7", "[::1]", "::1"]) {
      expect(isLocalCertificateHost(host), host).toBe(true);
    }
    for (const host of ["localhost.example.com", "128.0.0.1", "127.0.0.256", "example.com", "0.0.0.0"]) {
      expect(isLocalCertificateHost(host), host).toBe(false);
    }
  });
});

describe("page notice helpers", () => {
  it("limits how often one page can raise cards", () => {
    const time = clock();
    const throttle = new NoticeThrottle(2, 1_000, time.now);
    expect(throttle.take()).toBe(true);
    expect(throttle.take()).toBe(true);
    expect(throttle.take()).toBe(false);
    time.advance(1_000);
    expect(throttle.take()).toBe(true);
  });

  it("reads only token-prefixed dialog reports, bounded", () => {
    const token = pageDialogToken();
    expect(token).not.toBe(pageDialogToken());
    expect(
      parsePageDialogReport(token, `${token}${JSON.stringify({ kind: "confirm", message: " Leave\n  page? " })}`),
    ).toEqual({ dialog: "confirm", message: "Leave page?" });
    expect(
      parsePageDialogReport(token, `${token}${JSON.stringify({ kind: "prompt", message: "x".repeat(500) })}`)?.message,
    ).toHaveLength(300);
    expect(parsePageDialogReport(token, `zeros-dialog-forged:${JSON.stringify({ kind: "alert", message: "Hi" })}`)).toBeNull();
    expect(parsePageDialogReport(token, `${token}${JSON.stringify({ kind: "print", message: "Hi" })}`)).toBeNull();
    expect(parsePageDialogReport(token, `${token}{not json`)).toBeNull();
    expect(parsePageDialogReport(token, 42)).toBeNull();
  });

  it("shows popups as http(s) addresses without credentials", () => {
    expect(popupNoticeUrl("https://user:pass@example.com/login?next=1")).toBe(
      "https://example.com/login?next=1",
    );
    expect(popupNoticeUrl("javascript:alert(1)")).toBeNull();
    expect(popupNoticeUrl("about:blank")).toBeNull();
    expect(popupNoticeUrl(`https://example.com/${"a".repeat(2_100)}`)).toBeNull();
    expect(httpOrigin("https://example.com:8443/a")).toBe("https://example.com:8443");
    expect(httpOrigin("file:///etc/passwd")).toBeNull();
  });

  it("names downloads with ids the renderer protocol accepts", () => {
    expect(downloadNoticeId()).toMatch(/^download-[0-9a-f]{24}$/);
  });
});

describe("saving a finished download", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("copies into Downloads under a free name, never over a file", async () => {
    const root = await mkdtemp(join(tmpdir(), "zeros-download-"));
    dirs.push(root);
    const source = join(root, "source.bin");
    await writeFile(source, "new");
    const downloads = join(root, "Downloads");
    const first = await saveBrowserDownloadCopy({ source, downloadsDir: downloads, name: "report.csv" });
    const second = await saveBrowserDownloadCopy({ source, downloadsDir: downloads, name: "report.csv" });
    expect(first).toBe(join(downloads, "report.csv"));
    expect(second).toBe(join(downloads, "report (2).csv"));
    await writeFile(first, "kept");
    await saveBrowserDownloadCopy({ source, downloadsDir: downloads, name: "report.csv" });
    expect(await readFile(first, "utf8")).toBe("kept");
    expect((await readdir(downloads)).sort()).toEqual(["report (2).csv", "report (3).csv", "report.csv"]);
  });

  it("keeps a page-chosen name inside the folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "zeros-download-"));
    dirs.push(root);
    const source = join(root, "source.bin");
    await writeFile(source, "x");
    const downloads = join(root, "Downloads");
    const saved = await saveBrowserDownloadCopy({ source, downloadsDir: downloads, name: "../../escape.sh" });
    expect(saved.startsWith(`${downloads}/`)).toBe(true);
    expect(browserDownloadDisplayName(`${"a".repeat(300)}.pdf`)).toHaveLength(120);
    // A right-to-left override can't disguise the real extension.
    expect(browserDownloadDisplayName("report\u202Efdp.app")).toBe("reportfdp.app");
    await expect(
      saveBrowserDownloadCopy({ source, downloadsDir: "relative/Downloads", name: "a.txt" }),
    ).rejects.toThrow();
  });
});
