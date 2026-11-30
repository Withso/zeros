// @vitest-environment jsdom

import { beforeEach, expect, it, vi } from "vitest";

const key = "zeros:viewed-files:v1";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

it("bounds old persisted marks on load and keeps recently marked files", async () => {
  const oldFiles = Object.fromEntries(
    Array.from({ length: 501 }, (_, i) => [`file-${i}`, "hash"]),
  );
  localStorage.setItem(key, JSON.stringify({ workspace: oldFiles }));
  const { isFileViewed, setFileViewed } = await import("../use-viewed-files");
  expect(isFileViewed("workspace", "file-0")).toBe(false);
  setFileViewed("workspace", "file-1", true, "hash");
  setFileViewed("workspace", "new-file", true, "hash");
  expect(isFileViewed("workspace", "file-1")).toBe(true);
  expect(isFileViewed("workspace", "file-2")).toBe(false);
  expect(Object.keys(JSON.parse(localStorage.getItem(key)!).workspace)).toHaveLength(500);
});

it("limits the number of saved workspaces and drops empty entries", async () => {
  const { isFileViewed, setFileViewed } = await import("../use-viewed-files");
  for (let i = 0; i < 100; i++) setFileViewed(`workspace-${i}`, "path", true, "hash");
  setFileViewed("workspace-0", "path", true, "hash");
  setFileViewed("latest", "path", true, "hash");
  expect(isFileViewed("workspace-0", "path")).toBe(true);
  expect(isFileViewed("workspace-1", "path")).toBe(false);
  setFileViewed("latest", "path", false);
  expect(JSON.parse(localStorage.getItem(key)!)).not.toHaveProperty("latest");
});
