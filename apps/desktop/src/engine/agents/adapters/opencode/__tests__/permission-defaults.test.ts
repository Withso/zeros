import { chmod, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { prepareOpenCodePermissions } from "../permission-defaults";

describe("OpenCode permission defaults", () => {
  it("inserts defaults before the native rules without changing their order", async () => {
    const data = await mkdtemp(join(tmpdir(), "zeros-opencode-policy-order-"));
    const dir = fileURLToPath(await prepareOpenCodePermissions(data));
    try {
      const { default: plugin } = await import(pathToFileURL(join(dir, "index.mjs")).href);
      type Rule = { action: string; resource: string; effect: string };
      const native: Rule[] = [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "rm *", effect: "deny" },
        { action: "edit", resource: "notes.md", effect: "allow" },
      ];
      const agent = { id: "build", permissions: [...native] };
      const editor = { list: () => [agent], update: (_id: string, update: (value: typeof agent) => void) => update(agent) };
      await plugin.setup({ agent: { transform: (transform: (value: typeof editor) => void) => transform(editor) } });
      expect(agent.permissions).toEqual([native[0],
        { action: "shell", resource: "*", effect: "ask" }, { action: "edit", resource: "*", effect: "ask" },
        native[1], native[2]]);
    } finally {
      await chmod(dir, 0o700);
      await rm(data, { recursive: true, force: true });
    }
  });

  it("refuses a modified entry even when its length and read-only mode match", async () => {
    const data = await mkdtemp(join(tmpdir(), "zeros-opencode-changed-"));
    const dir = fileURLToPath(await prepareOpenCodePermissions(data));
    const file = join(dir, "index.mjs");
    try {
      const source = await readFile(file, "utf8");
      await chmod(file, 0o600);
      await writeFile(file, source.replace("shell", "other"));
      await chmod(file, 0o444);
      await expect(prepareOpenCodePermissions(data)).rejects.toThrow(/OpenCode permission defaults/);
    } finally {
      await chmod(dir, 0o700);
      await rm(data, { recursive: true, force: true });
    }
  });

  it("refuses a redirected app-data installation directory", async () => {
    const data = await mkdtemp(join(tmpdir(), "zeros-opencode-redirect-"));
    const other = await mkdtemp(join(tmpdir(), "zeros-opencode-project-"));
    try {
      await symlink(other, join(data, "agent-runtimes"));
      await expect(prepareOpenCodePermissions(data)).rejects.toThrow(/OpenCode permission defaults/);
      await expect(stat(join(other, "opencode"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([data, other].map(path => rm(path, { recursive: true, force: true })));
    }
  });

  it("installs verified read-only bytes and refuses a missing entry on the next launch", async () => {
    const data = await mkdtemp(join(tmpdir(), "zeros-permission-defaults-"));
    try {
      const [first, competing] = await Promise.all([prepareOpenCodePermissions(data), prepareOpenCodePermissions(data)]);
      expect(competing).toBe(first);
      const dir = fileURLToPath(first);
      expect(dir.startsWith(data + "/")).toBe(true);
      expect((await stat(join(dir, "index.mjs"))).mode & 0o222).toBe(0);
      expect(JSON.parse(await readFile(join(dir, "package.json"), "utf8")).exports["./server"]).toBe("./index.mjs");
      await chmod(dir, 0o700);
      await unlink(join(dir, "index.mjs"));
      await chmod(dir, 0o555);
      await expect(prepareOpenCodePermissions(data)).rejects.toThrow(/OpenCode permission defaults/);
      await chmod(dir, 0o700);
    } finally {
      await rm(data, { recursive: true, force: true });
    }
  });
});
