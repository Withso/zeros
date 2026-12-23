import { expect, it } from "vitest";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { describeFailure, saveWindow } from "./own-mac-diagnostics";

it("keeps the failed control, deadline and source line without echoing Playwright's call log or window text", () => {
  const failure = new Error("locator.waitFor: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('[data-session-crumb]')\nprivate text");
  failure.name = "TimeoutError";
  failure.stack = "TimeoutError: private text\n    at visibleLocalChat (/Users/example/installed-own-mac.ts:59:13)";
  const result = describeFailure(failure, ["Create", "private text", "example@example.invalid", "Choose project"], ["Create project", "/private/example"]);
  expect(result).toMatchObject({ type: "TimeoutError", message: "locator.waitFor: Timeout 30000ms exceeded.",
    source: "installed-own-mac.ts:59", control: "Active Local chat", buttons: ["Create", "Choose project"], dialogs: ["Create project"] });
  expect(JSON.stringify(result)).not.toMatch(/private|example|Users/);
  expect(describeFailure(new Error("No Local chat selected"), [], []).message).toBe("No Local chat selected");
  expect(describeFailure(new Error("Duplicate message: While away"), [], []).message).toBe("Duplicate message: While away");
  expect(describeFailure(new Error("Duplicate message: While away 5f0c private"), [], []).message).toBe("Action failed");
  expect(JSON.stringify(describeFailure(new Error("unrecognized private text"), [], []))).not.toContain("private");
});

it("keeps the window picture private and refuses to overwrite an earlier one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "own-window-"));
  try {
    const page = { screenshot: async () => Buffer.from("fixture"), locator: () => ({}) } as unknown as Page;
    expect(await saveWindow(page, dir)).toBe(true);
    expect(lstatSync(join(dir, "own-mac-window.png")).mode & 0o777).toBe(0o600);
    expect(await saveWindow(page, dir)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
