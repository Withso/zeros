import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
import { openInApp } from "../ipc/commands/open-apps";
import { resolveOpenItem, openInTerminal } from "../ipc/commands/shell";

vi.mock("electron", () => ({ shell: {} }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    existsSync: (p: string) =>
      p === "/Applications/Cursor.app" || fs.existsSync(p),
  };
});
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => {
      child.emit("spawn");
      child.emit("close", 0);
    });
    return child;
  }),
}));

const file = fileURLToPath(import.meta.url);
const folder = dirname(file);
beforeEach(() => vi.clearAllMocks());

it.each([file, folder])(
  "passes the selected item to the installed editor (%s)",
  async (path) => {
    await openInApp({ appId: "cursor", path, item: true }, {} as never);
    expect(spawn).toHaveBeenCalledWith(
      "open",
      ["-a", "/Applications/Cursor.app", path],
      expect.anything(),
    );
  },
);

it.each([file, folder])(
  "opens Terminal at the item's directory (%s)",
  async (path) => {
    await openInTerminal({ path, item: true }, {} as never);
    expect(spawn).toHaveBeenCalledWith(
      "open",
      ["-a", "Terminal", folder],
      expect.anything(),
    );
  },
);

it("checks the current item and revalidates before launch", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-item-"));
  const path = join(root, "recreated.ts");
  const args = { appId: "cursor", path, item: true };
  try {
    expect(await resolveOpenItem({ path }, {} as never)).toBeNull();
    writeFileSync(path, "");
    expect(await resolveOpenItem({ path }, {} as never)).toBe(path);
    rmSync(path);
    await expect(openInApp(args, {} as never)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["//net/share/a", "/Network/share/a", folder + "/../a"])(
  "refuses unsafe item targets for availability and launch (%s)",
  async (path) => {
    expect(await resolveOpenItem({ path }, {} as never)).toBeNull();
    await expect(
      openInApp({ appId: "cursor", path, item: true }, {} as never),
    ).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  },
);

it("keeps directory semantics for workspace callers", async () => {
  await expect(
    openInApp({ appId: "cursor", path: file }, {} as never),
  ).rejects.toThrow(/not a directory/);
  expect(() => openInTerminal({ path: file }, {} as never)).toThrow(
    /not a directory/,
  );
  expect(spawn).not.toHaveBeenCalled();
});

it("expands home-relative items without normalizing away traversal", async () => {
  const root = mkdtempSync(join(homedir(), ".zeros-open-item-"));
  try {
    const target = "~/" + relative(homedir(), root);
    expect(await resolveOpenItem({ path: target }, {} as never)).toBe(root);
    expect(
      await resolveOpenItem({ path: target + "/.." }, {} as never),
    ).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
