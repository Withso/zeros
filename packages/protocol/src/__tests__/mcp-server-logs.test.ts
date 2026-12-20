import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpServerLogs } from "../mcp-server-logs";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "zeros-mcp-output-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
/** Ends a stream and waits until its last output has been read. */
const finish = (stream: PassThrough, text: string) => new Promise<void>((resolve) => { stream.once("end", () => resolve()); stream.end(text); });

describe("reading one server's kept output (U11)", () => {
  it("reads the masked tail from memory, then from its file after a restart", async () => {
    const logs = new McpServerLogs(dir, { lines: 2 });
    const err = new PassThrough();
    logs.capture("user/server", [err], ["sk-live-fixture-secret"]);
    await finish(err, "starting\nkey sk-live-fixture-secret loaded\nlistening\n");
    await logs.settled();
    expect(await logs.read("user/server")).toMatchObject({ lines: ["key •••• loaded", "listening"] });
    expect(await logs.read("other")).toBeNull();

    // A new process (the worker after a wake) has nothing in memory: the file's last lines, as masked.
    const again = new McpServerLogs(dir);
    const read = await again.read("user/server", 2);
    expect(read?.lines).toEqual(["key •••• loaded", "listening"]);
    expect(typeof read?.updatedAt).toBe("string");
    expect(await again.read("user/other")).toBeNull();
  });

  it("reads nothing from disk without a directory", async () => {
    const logs = new McpServerLogs(null);
    expect(await logs.read("server")).toBeNull();
  });
});

describe("writing one server's output file", () => {
  it("offers the file only once a write has landed", async () => {
    // A file where the folder should be: every write fails.
    const blocked = path.join(dir, "not-a-folder");
    await writeFile(blocked, "");
    const logs = new McpServerLogs(path.join(blocked, "logs"));
    const out = new PassThrough();
    logs.capture("server", [out], []);
    await finish(out, "hello\n");
    await logs.settled();
    expect(logs.list()).toEqual([expect.objectContaining({ name: "server", log: expect.objectContaining({ path: null, lines: ["hello"] }) })]);

    const ok = new McpServerLogs(dir);
    const again = new PassThrough();
    ok.capture("server", [again], []);
    await finish(again, "hello\n");
    await ok.settled();
    expect(ok.list()[0]?.log?.path).toMatch(/server-[0-9a-f]{8}\.log$/);
  });

  it("keeps one bounded buffer while a write is in flight, newest output last", async () => {
    const logs = new McpServerLogs(dir, { fileBytes: 64 });
    // Hold the first write open so every later line has to wait behind it.
    type Writer = { write(file: string, text: string): Promise<void>; pending: Map<string, string> };
    const internals = logs as unknown as Writer;
    const realWrite = internals.write.bind(logs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const write = vi.spyOn(internals, "write").mockImplementationOnce(async (file, text) => { await held; await realWrite(file, text); });
    const out = new PassThrough();
    logs.capture("chatty", [out], []);
    for (let i = 0; i < 199; i += 1) out.write(`line ${i}\n`);
    await finish(out, "line 199\n");

    // The window is open: one write in flight, everything else in one buffer no bigger than a file.
    expect(write).toHaveBeenCalledTimes(1);
    const waiting = [...internals.pending.values()];
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.length).toBeLessThanOrEqual(64);
    expect(waiting[0]!.endsWith("line 199\n")).toBe(true);

    release();
    await logs.settled();
    expect(write).toHaveBeenCalledTimes(2);
    const read = await new McpServerLogs(dir).read("chatty", 3);
    expect(read?.lines).toEqual(["line 197", "line 198", "line 199"]);
  });

  it("masks a saved value that crosses the line limit before cutting the line", async () => {
    const logs = new McpServerLogs(null);
    const out = new PassThrough();
    logs.capture("long", [out], ["sk-crossing-secret"]);
    await finish(out, `${"x".repeat(495)}sk-crossing-secret\n`);
    const line = logs.list()[0]?.log?.lines[0] ?? "";
    expect(line).not.toContain("sk-c");
    expect(line.startsWith("x".repeat(495))).toBe(true);
  });
});
