import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { DriveMachine } from "@zeros/drive-machine";
import { start, ticket } from "./harness";

it("runs the agent's Drive commands against a room and drains an edit made just before stop", async () => {
  const h = await start(),
    dir = mkdtempSync(join(tmpdir(), "drive-cmd-")),
    drive = "project",
    root = join(dir, ".context/drive");
  const machine = new DriveMachine({
    directory: join(dir, "state"),
    origin: await h.url(),
    ticket: ticket(drive, "cloud", { organization: true }),
    folders: [{ drive, root }],
  });
  const run = (...args: string[]) =>
    machine.command(drive, ["drive", ...args], { workspace: dir, chatId: "chat", workspaceId: "space" });
  try {
    await machine.start();
    await expect(
      machine.command(drive, ["drive", "add", "blocked", "no"], {
        workspace: dir,
        assertWrite: () => {
          throw Error("plan");
        },
      }),
    ).rejects.toThrow("plan");
    const id = crypto.randomUUID();
    await run("add", "log", "one", "--request-id", id);
    await run("add", "log", "one", "--request-id", id);
    await expect.poll(() => existsSync(join(root, "log")) && readFileSync(join(root, "log"), "utf8")).toBe("one\n");
    expect(await run("list")).toMatchObject({ files: [{ path: "log", local: true }] });
    expect(await run("history", "log")).toMatchObject({ versions: [{ version: 1, chat: "chat" }] });
    await run("delete", "log");
    await expect.poll(() => existsSync(join(root, "log"))).toBe(false);
    await run("restore", "log", "1");
    await expect.poll(() => existsSync(join(root, "log"))).toBe(true);
    await run("get", "log");
    expect(await run("status")).toMatchObject({ refused: [] });
    writeFileSync(join(root, "AGENTS.md"), "change");
    await expect
      .poll(() => run("status"), { timeout: 5000 })
      .toMatchObject({
        refused: [{ path: "AGENTS.md", reason: expect.stringContaining("organization") }],
      });
    await expect(run("add", "../out", "bad")).rejects.toThrow();
    await expect(machine.command(drive, ["chat", "list"], { workspace: dir })).rejects.toThrow();
    writeFileSync(join(root, "last"), "last");
    await machine.drain();
    expect(machine.pending).toBe(0);
    expect((await h.inspect(drive).audit()).some((line) => line.includes("last"))).toBe(true);
  } finally {
    await machine.stop();
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses workspace paths for command sources, including files under .context", async () => {
  const h = await start();
  const dir = mkdtempSync(join(tmpdir(), "drive-source-"));
  const drive = "project";
  const root = join(dir, ".context/drive");
  const machine = new DriveMachine({
    directory: join(dir, "state"),
    origin: await h.url(),
    ticket: ticket(drive),
    folders: [{ drive, root }],
  });
  const run = (...args: string[]) => machine.command(drive, ["drive", ...args], { workspace: dir });
  try {
    await machine.start();
    const path = join(dir, ".context", "draft.txt");
    writeFileSync(path, "draft");
    await run("save", path, "--as", "copy");
    await run("add", "lines", "--file", "./.context/draft.txt");
    await expect
      .poll(() => existsSync(join(root, "lines")) && readFileSync(join(root, "lines"), "utf8"))
      .toBe("draft\n");
    expect(await run("list", ".context/drive/")).toMatchObject({
      files: expect.arrayContaining([expect.objectContaining({ path: "copy" })]),
    });
    await expect(run("save", ".context/../out")).rejects.toThrow();
  } finally {
    await machine.stop();
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
