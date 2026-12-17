import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpServerLogs } from "../mcp-server-logs";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "zeros-mcp-output-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("reading one server's kept output (U11)", () => {
  it("reads the masked tail from memory, then from its file after a restart", async () => {
    const logs = new McpServerLogs(dir, { lines: 2 });
    const err = new PassThrough();
    logs.capture("user/server", [err], ["sk-live-fixture-secret"]);
    err.write("starting\nkey sk-live-fixture-secret loaded\nlistening\n");
    await flush();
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
