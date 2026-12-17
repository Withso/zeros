import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpServerLogs } from "../server-logs";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "zeros-mcp-logs-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("MCP server logs on this computer", () => {
  it("keeps a bounded, redacted tail of each server's output and writes it to its own private file", async () => {
    const logs = new McpServerLogs(path.join(dir, "mcp"), { lines: 3 });
    const out = new PassThrough(), err = new PassThrough();
    logs.capture("Play wright", [out, err], ["fixture-token-1234"]);
    err.write("npm ERR! code ENOTFOUND\nnpm ERR! auth fixture-token-1234 rejec");
    err.write("ted\nAuthorization: Bearer abc.def\n");
    out.write("ready\n");
    await flush();
    const [entry] = logs.list();
    expect(entry).toMatchObject({ name: "Play wright" });
    // Only the last 3 lines; the secret and a bearer token never stay.
    expect(entry!.log!.lines).toEqual(["npm ERR! auth •••• rejected", "Authorization: Bearer ••••", "ready"]);
    const file = await readFile(entry!.log!.path!, "utf8");
    expect(file).toContain("npm ERR! code ENOTFOUND\n");
    expect(file).not.toContain("fixture-token-1234");
    expect(file).not.toContain("abc.def");
    expect((await stat(entry!.log!.path!)).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(dir, "mcp"))).mode & 0o777).toBe(0o700);
    expect(path.dirname(entry!.log!.path!)).toBe(path.join(dir, "mcp"));
  });

  it("masks encoded forms of a saved value and Basic credentials too", async () => {
    const logs = new McpServerLogs(null);
    const out = new PassThrough();
    logs.capture("api", [out], ["fixture-token-1234"]);
    out.write(`token ${Buffer.from("fixture-token-1234").toString("base64")}\n`);
    out.write(`body ${Buffer.from('{"token":"fixture-token-1234"}').toString("base64url")}\n`);
    out.write("Authorization: Basic YWRhOmNvcnJlY3QtaG9yc2U=\n");
    await flush();
    const lines = logs.list()[0]!.log!.lines;
    expect(lines).toEqual(["token ••••", expect.stringMatching(/^body \S*••••\S*$/), "Authorization: Basic ••••"]);
    expect(lines.join("\n")).not.toContain(Buffer.from("fixture-token-1234").toString("base64url").slice(2, -2));
  });

  it("records the latest start failure with the lines before it, and forgets it once the server starts", async () => {
    const logs = new McpServerLogs(path.join(dir, "mcp"));
    const err = new PassThrough();
    logs.capture("playwright", [err], []);
    err.write("npm ERR! network request failed\n");
    await flush();
    logs.recordFailure("playwright", "The command exited with code 1.");
    logs.recordFailure("missing", "This server is missing a saved variable. Edit the server to enter it again.");
    expect(logs.list()).toEqual([
      expect.objectContaining({ name: "playwright", failure: { at: expect.any(String), detail: "The command exited with code 1.", lines: ["npm ERR! network request failed"] } }),
      { name: "missing", failure: { at: expect.any(String), detail: "This server is missing a saved variable. Edit the server to enter it again.", lines: [] } },
    ]);
    logs.started(["playwright", "missing"]);
    expect(logs.list().map((entry) => [entry.name, entry.failure ?? null])).toEqual([["playwright", null]]);
  });

  it("keeps each file small: past its limit it starts again and keeps one older file", async () => {
    const logs = new McpServerLogs(path.join(dir, "mcp"), { fileBytes: 64 });
    const err = new PassThrough();
    logs.capture("chatty", [err], []);
    for (let i = 0; i < 6; i++) { err.write(`line ${i} ${"x".repeat(20)}\n`); await flush(); }
    const file = logs.list()[0]!.log!.path!;
    expect((await stat(file)).size).toBeLessThanOrEqual(64);
    expect((await stat(`${file}.1`)).size).toBeLessThanOrEqual(64);
    expect(await readFile(file, "utf8")).toContain("line 5");
    expect(await readFile(`${file}.1`, "utf8")).toMatch(/^line [0-4] /);
  });

  it("caps a single long line and the number of servers it remembers", async () => {
    const logs = new McpServerLogs(null, { servers: 2 });
    const err = new PassThrough();
    logs.capture("long", [err], []);
    err.write(`${"y".repeat(5000)}\n`);
    await flush();
    expect(logs.list()[0]!.log).toEqual({ path: null, lines: [expect.stringMatching(/^y{500}…$/)], updatedAt: expect.any(String) });
    logs.recordFailure("a", "x"); logs.recordFailure("b", "y");
    expect(logs.list().map((entry) => entry.name)).toEqual(["a", "b"]);
  });

  it("never follows a file someone put in place of a log", async () => {
    const logs = new McpServerLogs(path.join(dir, "mcp"));
    const err = new PassThrough();
    logs.capture("victim", [err], []);
    err.write("first\n");
    await flush();
    const file = logs.list()[0]!.log!.path!;
    await rm(file);
    const target = path.join(dir, "elsewhere.txt");
    await writeFile(target, "keep\n");
    await (await import("node:fs/promises")).symlink(target, file);
    err.write("second\n");
    await flush();
    expect(await readFile(target, "utf8")).toBe("keep\n");
  });
});
