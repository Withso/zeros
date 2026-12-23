import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { publishFacts } from "../publish-request";
import { publishTools, publishText, type PublishAsk, type PublishOutcome } from "../publish-tool";

async function session(publish: (ask: PublishAsk, signal: AbortSignal) => Promise<PublishOutcome>, offered = true) {
  const tools = await publishTools(() => offered, (_id, ask, signal) => publish(ask, signal))({ executionId: "s1", cwd: "/x", signal: new AbortController().signal });
  if (!tools) return null;
  onTestFinished(() => tools.dispose());
  const [server] = tools.mcpServers as unknown as [{ url: string; name: string }], client = new Client({ name: "agent", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: Object.values(tools.env)[0]! } } }));
  onTestFinished(() => client.close());
  return { tools, server, client };
}

it("gives an agent one tool, which waits for its person and says how it ended", async () => {
  let settle!: (outcome: PublishOutcome) => void;
  const waiting = new Promise<PublishOutcome>(resolve => { settle = resolve; }), publish = vi.fn(() => waiting), s = (await session(publish))!;
  const { tools } = await s.client.listTools();
  expect(tools.map(({ name }) => name)).toEqual(["open_pull_request"]);
  const call = s.client.callTool({ name: "open_pull_request", arguments: { title: "Fix the login", body: "Why." } });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith({ title: "Fix the login", body: "Why.", draft: false }, expect.anything()));
  settle({ state: "opened", number: 12, url: "https://github.com/owner/web/pull/12", existing: false });
  expect(await call).toEqual({ content: [{ type: "text", text: "Opened pull request #12: https://github.com/owner/web/pull/12" }] });
});

it("refuses words that can't be on GitHub, and another caller", async () => {
  const publish = vi.fn(), s = (await session(publish as never))!;
  for (const bad of [{}, { title: "a\nb" }, { title: "a", base: "../x" }, { title: "a", labels: [] }])
    expect(await s.client.callTool({ name: "open_pull_request", arguments: bad })).toMatchObject({ isError: true });
  expect(publish).not.toHaveBeenCalled();
  expect((await fetch(s.server.url, { method: "POST", body: "{}", headers: { authorization: "Bearer x" } })).ok).toBe(false);
});

it("gives nothing on a computer that can't open pull requests", async () => {
  expect(await session(vi.fn() as never, false)).toBeNull();
});

it("ends a waiting call with its session", async () => {
  let signal: AbortSignal | undefined;
  const s = (await session((_ask, given) => { signal = given; return new Promise(resolve => given.addEventListener("abort", () => resolve({ state: "cancelled" }))); }))!;
  const call = s.client.callTool({ name: "open_pull_request", arguments: { title: "a" } }).catch(() => "gone");
  await vi.waitFor(() => expect(signal).toBeDefined());
  s.tools.revoke();
  expect(signal!.aborted).toBe(true);
  await call;
});

it("never says that nothing happened once the work is on GitHub", () => {
  expect(publishText({ state: "stopped", reason: "github-unavailable", pushed: true }).text).toBe("The work is pushed, but there is no pull request. GitHub couldn't be reached. Try again later.");
  expect(publishText({ state: "stopped", reason: "changed" }).text).not.toContain("pushed");
});

it("counts every changed, new and deleted file, and notices one more", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "publish-")), git = (...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  git("init", "-qb", "main");
  for (const name of ["a", "b", "c"]) writeFileSync(join(cwd, name), name);
  git("add", "."); git("commit", "-qm", "first");
  expect(await publishFacts(cwd, "origin/main")).toMatchObject({ head: git("rev-parse", "HEAD"), files: 0, base: "main" });
  writeFileSync(join(cwd, "a"), "changed"); rmSync(join(cwd, "b")); writeFileSync(join(cwd, "new file"), "");
  const seen = await publishFacts(cwd, "refs/remotes/origin/release/1");
  expect(seen).toMatchObject({ files: 3, base: "release/1" });
  writeFileSync(join(cwd, "another"), "");
  expect((await publishFacts(cwd, "main")).changes).not.toBe(seen.changes);
});
