import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { CursorToolApprovalDecision } from "@zeros/protocol/cursor-tool-approval";
import { sessionKind } from "../../../../host/linux-groups";
import { HostExecutionBoundary } from "../../../containment/host-boundary";
import type { PreparedBoundary } from "../../../containment/types";
import { cursorHostCalls } from "../host-calls";

const { rgPath } = createRequire(import.meta.url)("@vscode/ripgrep") as { rgPath: string };
const yes: CursorToolApprovalDecision = { kind: "approved" }, no: CursorToolApprovalDecision = { kind: "rejected", reason: "The person declined this action." };

/** A checkout with a file, a folder, a link inside and two links that lead out of it. */
function setup({ planning = false, env = {} as Record<string, string>, executionBoundary = undefined as PreparedBoundary | undefined } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cursor-calls-"))), cwd = path.join(root, "checkout");
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  mkdirSync(path.join(cwd, "src", "deep", "er"), { recursive: true });
  mkdirSync(path.join(root, "outside"));
  writeFileSync(path.join(root, "outside", "secret.txt"), "hidden needle\n");
  writeFileSync(path.join(cwd, "readme.md"), "hello\nNeedle here\n");
  writeFileSync(path.join(cwd, "src", "a.ts"), "const needle = 1;\n");
  writeFileSync(path.join(cwd, "src", "deep", "er", "b.ts"), "// needle\n");
  mkdirSync(path.join(cwd, ".git"));
  writeFileSync(path.join(cwd, ".git", "config"), "needle\n");
  symlinkSync("../readme.md", path.join(cwd, "src", "link.md"));
  symlinkSync(path.join(root, "outside"), path.join(cwd, "out"));
  symlinkSync(path.join(root, "outside", "secret.txt"), path.join(cwd, "leak.txt"));
  const ask = vi.fn<(request: Record<string, unknown>) => Promise<CursorToolApprovalDecision>>(async () => yes), abort = new AbortController();
  const calls = cursorHostCalls({ cwd, ripgrep: rgPath, planning: () => planning, ...(executionBoundary && { executionBoundary }),
    env: { PATH: process.env.PATH!, HOME: root, CURSOR_API_KEY: "key-1", ZEROS_ACCOUNT_JWT_SECRET: "engine-1", ...env } });
  const run = (call: string, args: unknown) => calls(call, args, { signal: abort.signal, toolCallId: "tool-1", ask });
  return { root, cwd, ask, abort, run, at: (name: string) => path.join(cwd, name) };
}

describe.skipIf(process.platform === "win32")("Cursor's file and command tools on a host", () => {
  it("reads and searches the checkout without a question", async () => {
    const { cwd, ask, run, at } = setup();
    expect(await run("stat", { path: cwd })).toEqual({ kind: "directory" });
    expect(await run("stat", { path: at("none") })).toEqual({ kind: "missing" });
    expect(await run("read", { path: at("src/link.md") })).toEqual({ text: "hello\nNeedle here\n" });
    writeFileSync(at("pixel.png"), Buffer.from([0x89, 0xff, 0x00]));
    expect(await run("read", { path: at("pixel.png") })).toEqual({ base64: "if8A" });
    await expect(run("read", { path: at("none") })).rejects.toThrow(`not found: ${at("none")}`);
    expect(await run("list", { path: cwd, maxDepth: 2, limit: 10 })).toEqual([
      { path: at("pixel.png") }, { path: at("readme.md") }, { path: at("src/a.ts") }, { path: at("src/deep"), kind: "directory" },
    ]);
    expect(await run("glob", { path: cwd, pattern: "**/*.ts" })).toEqual([{ path: at("src/a.ts") }, { path: at("src/deep/er/b.ts") }]);
    expect(await run("glob", { path: at("src"), pattern: "*.ts" })).toEqual([{ path: at("src/a.ts") }]);
    expect(await run("glob", { path: cwd, pattern: "**" })).not.toContainEqual({ path: at(".git/config") });
    expect(await run("grep", { path: cwd, pattern: "needle", caseInsensitive: true })).toEqual([
      { path: at("readme.md"), lineNumber: 2, line: "Needle here" },
      { path: at("src/a.ts"), lineNumber: 1, line: "const needle = 1;" },
      { path: at("src/deep/er/b.ts"), lineNumber: 1, line: "// needle" },
    ]);
    expect(await run("grep", { path: at("src/a.ts"), pattern: "needle", maxResults: 1 })).toHaveLength(1);
    expect(await run("grep", { path: cwd, pattern: "nothing like it" })).toEqual([]);
    await expect(run("grep", { path: cwd, pattern: "(" })).rejects.toThrow("invalid grep pattern: (");
    expect(ask).not.toHaveBeenCalled();
  });

  it("never reaches outside the checkout, through a link either", async () => {
    const { root, cwd, ask, run, at } = setup();
    for (const file of [path.join(root, "outside/secret.txt"), at("../outside/secret.txt"), at("leak.txt"), at("out/secret.txt"), at("out/new.txt"), "/etc/hosts"])
      for (const [call, more] of [["stat", {}], ["read", {}], ["write", { text: "x" }], ["delete", {}], ["list", {}], ["glob", { pattern: "**" }], ["grep", { pattern: "needle" }]] as const)
        await expect(run(call, { path: file, ...more }), `${call} ${file}`).rejects.toThrow("is outside the checkout");
    const found = JSON.stringify([await run("list", { path: cwd }), await run("glob", { path: cwd, pattern: "**" }), await run("grep", { path: cwd, pattern: "needle" })]);
    expect(found).not.toContain("secret");
    expect(readFileSync(path.join(root, "outside/secret.txt"), "utf8")).toBe("hidden needle\n");
    expect(existsSync(path.join(root, "outside/new.txt"))).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks before each change, and changes nothing after a no", async () => {
    const { ask, run, at } = setup();
    ask.mockResolvedValue(no);
    await expect(run("write", { path: at("readme.md"), text: "bye\n" })).rejects.toThrow(no.kind === "rejected" ? no.reason : "");
    await expect(run("write", { path: at("new/file.txt"), text: "new\n" })).rejects.toThrow("declined");
    await expect(run("delete", { path: at("readme.md") })).rejects.toThrow("declined");
    expect(readFileSync(at("readme.md"), "utf8")).toBe("hello\nNeedle here\n");
    expect(existsSync(at("new"))).toBe(false);

    ask.mockClear().mockResolvedValue(yes);
    await run("write", { path: at("src/link.md"), text: "bye\n" });
    expect(ask).toHaveBeenLastCalledWith({ kind: "write", path: at("readme.md"), isNewFile: false, toolCallId: "tool-1", diff: expect.stringContaining("+bye") });
    await run("write", { path: at("new/file.txt"), text: "new\n" });
    expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ path: at("new/file.txt"), isNewFile: true }));
    await run("delete", { path: at("src/link.md") });
    expect(ask).toHaveBeenLastCalledWith({ kind: "delete", path: at("src/link.md"), toolCallId: "tool-1" });
    expect([readFileSync(at("readme.md"), "utf8"), readFileSync(at("new/file.txt"), "utf8"), lstatSync(at("src/link.md"), { throwIfNoEntry: false })]).toEqual(["bye\n", "new\n", undefined]);
    expect(ask).toHaveBeenCalledTimes(3);
    // Nothing would change, so there is nothing to ask.
    await run("write", { path: at("readme.md"), text: "bye\n" });
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("keeps a change made while the question was open", async () => {
    const { root, ask, run, at } = setup();
    ask.mockImplementationOnce(async () => { writeFileSync(at("readme.md"), "theirs\n"); return yes; });
    await expect(run("write", { path: at("readme.md"), text: "ours\n" })).rejects.toThrow("changed while the question was open");
    ask.mockImplementationOnce(async () => { writeFileSync(at("new.txt"), "theirs\n"); return yes; });
    await expect(run("write", { path: at("new.txt"), text: "ours\n" })).rejects.toThrow("changed while the question was open");
    // A folder that becomes a link out of the checkout.
    ask.mockImplementationOnce(async () => { symlinkSync(path.join(root, "outside"), at("later")); return yes; });
    await expect(run("write", { path: at("later/new.txt"), text: "ours\n" })).rejects.toThrow("is outside the checkout");
    expect([readFileSync(at("readme.md"), "utf8"), readFileSync(at("new.txt"), "utf8"), existsSync(path.join(root, "outside/new.txt"))]).toEqual(["theirs\n", "theirs\n", false]);
  });

  it("shows a long file that is written anew without keeping everybody on this computer waiting", async () => {
    const { ask, run, at } = setup(), text = (word: string) => Array.from({ length: 10_000 }, (_, line) => `${word} ${line}\n`).join("");
    writeFileSync(at("long.txt"), text("before"));
    let last = performance.now(), longest = 0;
    const timer = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
    onTestFinished(() => clearInterval(timer));
    await run("write", { path: at("long.txt"), text: text("after") });
    await new Promise(done => setTimeout(done, 20));
    expect(longest).toBeLessThan(2_000);
    const diff = String(ask.mock.calls[0]![0].diff).split("\n");
    expect([diff[2], diff[3], diff[10_002], diff[10_003], diff[20_002], diff.length]).toEqual(["@@ -1,10000 +1,10000 @@", "-before 0", "-before 9999", "+after 0", "+after 9999", 20_004]);
    expect(readFileSync(at("long.txt"), "utf8")).toBe(text("after"));
    // A long new file takes nothing out.
    await run("write", { path: at("new.txt"), text: "x\n".repeat(400_000) });
    expect(String(ask.mock.calls[1]![0].diff).slice(0, 1_000).split("\n").slice(2, 4)).toEqual(["@@ -0,0 +1,400000 @@", "+x"]);
  }, 60_000);

  it("changes nothing while planning", async () => {
    const { ask, run, at } = setup({ planning: true });
    await expect(run("write", { path: at("readme.md"), text: "x" })).rejects.toThrow("Nothing is changed while planning.");
    await expect(run("delete", { path: at("readme.md") })).rejects.toThrow("Nothing is changed while planning.");
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks before each command, runs it in the checkout and gives it none of the session's own keys", async () => {
    const { cwd, ask, run, at } = setup();
    ask.mockResolvedValueOnce(no);
    await expect(run("command", { command: "touch ran" })).rejects.toThrow("declined");
    expect(existsSync(at("ran"))).toBe(false);
    expect(await run("command", { command: "pwd; cat; echo oops >&2; env | grep -c 'key-1\\|engine-1'; exit 3" }))
      .toEqual({ failed: true, text: expect.stringMatching(/Exit code 3\.$/) });
    expect(ask).toHaveBeenLastCalledWith({ kind: "shell", command: "pwd; cat; echo oops >&2; env | grep -c 'key-1\\|engine-1'; exit 3", workingDirectory: cwd, toolCallId: "tool-1" });
    const { text } = await run("command", { command: "pwd; echo oops >&2; env | grep -c 'key-1\\|engine-1'" }) as { text: string };
    expect([text.includes(cwd), text.includes("oops"), /^0$/m.test(text)]).toEqual([true, true, true]);
    expect((await run("command", { command: "head -c 300000 /dev/zero | tr '\\0' x" }) as { text: string }).text.length).toBeLessThan(70_000);
  });

  it("starts a command so that its memory group knows it from the agent", async () => {
    const kinds: string[] = [];
    const boundary = await new HostExecutionBoundary({ linuxGroup: request => { kinds.push(sessionKind(request)); return null; } }).prepare({
      executionId: "cursor-1", actor: "agent-code", cwd: process.cwd(), workspaceRoot: process.cwd() });
    onTestFinished(() => boundary.stopAndProve());
    expect(await setup({ executionBoundary: boundary }).run("command", { command: "echo ran" })).toMatchObject({ failed: false });
    boundary.cancelUnstartedLaunch!(boundary.wrapSpawn({ command: "/bin/sh", args: ["/opt/agent", "-c"], cwd: process.cwd(), env: {} }));
    expect(kinds).toEqual(["command", "agent"]);
  });

  it("ends what a command leaves running, a command that takes too long, and one whose turn stopped", async () => {
    const { run, at, abort } = setup();
    const gone = (file: string) => { try { process.kill(Number(readFileSync(at(file), "utf8")), 0); return false; } catch { return true; } };
    expect(await run("command", { command: "sleep 60 & echo $! > left; echo done" })).toEqual({ failed: false, text: "done\n\n\nExit code 0." });
    expect(gone("left")).toBe(true);
    expect(await run("command", { command: "echo $$ > slow; exec sleep 60", timeout_ms: 1_000 })).toEqual({ failed: true, text: "Stopped after 1 seconds." });
    expect(gone("slow")).toBe(true);
    const running = run("command", { command: "echo $$ > stopped; exec sleep 60" });
    await vi.waitFor(() => expect(readFileSync(at("stopped"), "utf8")).toMatch(/\d/));
    abort.abort();
    expect(await running).toEqual({ failed: true, text: "Stopped." });
    expect(gone("stopped")).toBe(true);
  });

  it("refuses a call or arguments it doesn't know", async () => {
    const { ask, run, cwd } = setup();
    await expect(run("fetch", { url: "https://example.com" })).rejects.toThrow("Not available on this computer.");
    await expect(run("toString", {})).rejects.toThrow("Not available on this computer.");
    await expect(run("command", { command: " " })).rejects.toThrow("aren't complete");
    await expect(run("read", { path: `${cwd}\0` })).rejects.toThrow("aren't complete");
    expect(ask).not.toHaveBeenCalled();
  });

  it("searches past a folder it can't read", async () => {
    const { cwd, run, at } = setup();
    mkdirSync(at("closed"));
    chmodSync(at("closed"), 0);
    onTestFinished(() => { chmodSync(at("closed"), 0o700); });
    expect(await run("glob", { path: cwd, pattern: "*.md" })).toEqual([{ path: at("readme.md") }]);
    expect(execFileSync(rgPath, ["--version"], { encoding: "utf8" })).toContain("ripgrep");
  });
});
