import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { publishFacts, someFiles } from "../publish-request";
import { publishTools, publishText, type PublishAsk, type PublishOffer, type PublishOutcome } from "../publish-tool";
import { gitHost } from "./host-git-fixture";
import { windowsTimeout } from "./profile-fixtures";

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

it("offers what this computer can do when the session starts, and gives the other calls to it", async () => {
  const hand = vi.fn(async () => ({ content: [{ type: "text" as const, text: "tower" }] })), start = async (publishes: boolean, hands: boolean) => {
    const tools = await publishTools(() => publishes, vi.fn() as never, { offered: () => hands, call: hand })({ executionId: "s1", cwd: "/x", signal: new AbortController().signal });
    if (!tools) return null;
    onTestFinished(() => tools.dispose());
    const [server] = tools.mcpServers as unknown as [{ url: string }], client = new Client({ name: "agent", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: Object.values(tools.env)[0]! } } }));
    onTestFinished(() => client.close());
    return { client, hint: String(await tools.preparePrompt!()), names: (await client.listTools()).tools.map(tool => tool.name) };
  };
  expect(await start(false, false)).toBeNull();
  const both = (await start(true, true))!, only = (await start(false, true))!, publish = (await start(true, false))!;
  expect([both.names, only.names, publish.names]).toEqual([["open_pull_request", "ListWorkspaceTools", "CallWorkspaceTool"], ["ListWorkspaceTools", "CallWorkspaceTool"], ["open_pull_request"]]);
  expect([both, only, publish].map(({ hint }) => [hint.includes("pull request"), hint.includes("another of the person's computers")])).toEqual([[true, true], [false, true], [true, false]]);
  const input = { operation: "computer.list" };
  expect(await only.client.callTool({ name: "CallWorkspaceTool", arguments: input })).toMatchObject({ content: [{ text: "tower" }] });
  expect(hand).toHaveBeenCalledExactlyOnceWith("s1", "CallWorkspaceTool", input, expect.any(AbortSignal));
  for (const [client, name] of [[publish.client, "CallWorkspaceTool"], [only.client, "open_pull_request"], [both.client, "run"]] as const) expect(await client.callTool({ name, arguments: input }).then(reply => reply.isError, () => true)).toBe(true);
  expect(hand).toHaveBeenCalledOnce();
});

it("forbids git push and gh only where they don't reach GitHub", async () => {
  const read = async (offer: PublishOffer) => {
    const tools = (await publishTools(workspace => workspace === "native" && offer, vi.fn() as never)({ executionId: "s1", workspaceId: "native", cwd: "/x", signal: new AbortController().signal }))!;
    onTestFinished(() => tools.dispose());
    const [server] = tools.mcpServers as unknown as [{ url: string }], client = new Client({ name: "agent", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: Object.values(tools.env)[0]! } } }));
    onTestFinished(() => client.close());
    return [(await client.listTools()).tools[0]!.description!, String(await tools.preparePrompt!())];
  };
  for (const text of await read(true)) expect(text).toContain("Don't use git push or gh");
  const beside = await read("beside-git");
  for (const text of beside) expect(text).not.toMatch(/Don't|gh\b/);
  expect(beside[0]).toContain("asks them first in a chat that asks");
});

it("refuses words that can't be on GitHub, and another caller", async () => {
  const publish = vi.fn(), s = (await session(publish as never))!;
  for (const bad of [{}, { title: "a\nb" }, { title: "a", base: "../x" }, { title: "a", labels: [] }, { title: "a\u200bb" }, { title: "a", body: "b\u{e0041}" }, { title: "a", body: "b\u001b[8m" }])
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
  expect(publishText({ state: "stopped", reason: "pull-request-unavailable", done: "pushed" }).text).toBe("The work is pushed, but there is no pull request. Zeros couldn't open it just now. Ask once more.");
  // Everything the control plane may answer for the pull request.
  for (const reason of ["not-a-member", "capability-not-granted", "github-app-required", "repository-refused", "device-clock-wrong", "pull-request-empty", "pull-request-refused"])
    expect(publishText({ state: "stopped", reason, done: "pushed" }).text, reason).not.toMatch(/Nothing was pushed|couldn't be reached/);
  expect(publishText({ state: "stopped", reason: "conflict", done: "committed" }).text).toMatch(/^The work is committed here, but not pushed\. GitHub has newer commits/);
  expect(publishText({ state: "stopped", reason: "commit-refused", why: "This commit includes Git LFS files." }).text).toBe("This commit includes Git LFS files.");
  for (const reason of ["host-operation-failed", "operation-in-progress", "private-files-staged", "untracked-files-not-granted"])
    expect(publishText({ state: "stopped", reason }).text, reason).not.toContain("GitHub couldn't be reached");
  expect(publishText({ state: "opened", number: 1, url: "https://github.com/a/b/pull/1", existing: false, leftOut: ".env" }).text).toContain("Left out: .env.");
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

const ask = (host: Awaited<ReturnType<typeof gitHost>>) => host.c.port.publishFacts(host.c.nativeWorkspaceId, "web").then(facts => facts!);
const press = (host: Awaited<ReturnType<typeof gitHost>>, seen: Awaited<ReturnType<typeof ask>>, authorize = () => true) =>
  host.c.port.commitEverything(host.c.nativeWorkspaceId, "web", "Fix the login", seen, authorize);

it("commits what Changes shows, and leaves out what it hides", async () => {
  const host = await gitHost(), { c } = host, at = (name: string) => join(c.path, name);
  writeFileSync(at("shared.txt"), "changed\n"); rmSync(at("README.md"));
  writeFileSync(at("new file.ts"), "x"); writeFileSync(at(".env"), "KEY=1");
  mkdirSync(at("lib")); c.git(at("lib"), "init", "-q"); writeFileSync(at("lib/own"), "x");
  const seen = await ask(host);
  expect(seen).toMatchObject({ files: 3, added: ["new file.ts"], leftOut: [".env", "lib/"] });
  expect(someFiles(["a\nb", `${"long/".repeat(30)}name.ts`, "c", "d"])).toEqual({ count: 4, names: ["a␊b", "…" + `${"long/".repeat(30)}name.ts`.slice(-79), "c"] });
  expect(await press(host, seen)).toEqual({ state: "committed", head: c.head() });
  expect(c.git(c.path, "show", "--name-status", "--format=%s", "HEAD").split("\n").filter(Boolean)).toEqual(["Fix the login", "D\tREADME.md", "A\tnew file.ts", "M\tshared.txt"]);
  expect([existsSync(at(".env")), c.git(c.path, "ls-files", "--", ".env", "lib")]).toEqual([true, ""]);
}, windowsTimeout(60_000));

it("commits nothing once a file has other content than when the card was shown", async () => {
  const host = await gitHost(), { c } = host, file = join(c.path, "shared.txt"), head = c.head();
  writeFileSync(file, "first\n");
  const seen = await ask(host);
  writeFileSync(file, "other\n"); utimesSync(file, new Date(), new Date(Date.now() + 5000));
  expect(await press(host, seen)).toEqual({ state: "changed" });
  expect([c.head(), c.git(c.path, "diff", "--cached", "--name-only")]).toEqual([head, ""]);
}, windowsTimeout(60_000));

it("touches no conflict, and says what Git itself refuses", async () => {
  const host = await gitHost(), { c } = host, git = (...args: string[]) => c.git(c.path, ...args), own = c.git(c.path, "branch", "--show-current");
  git("switch", "-qc", "theirs"); c.commitIn(c.path, { "shared.txt": "theirs\n" }, "theirs");
  git("switch", "-q", own); c.commitIn(c.path, { "shared.txt": "ours\n" }, "ours");
  expect(() => git("merge", "theirs")).toThrow();
  const seen = await ask(host);
  expect(seen.blocked).toBe("operation-in-progress");
  expect(await press(host, seen)).toEqual({ state: "changed" });
  expect(git("ls-files", "--unmerged", "--", "shared.txt")).not.toBe("");
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toContain("<<<<<<<");
  git("merge", "--abort");
  writeFileSync(join(c.path, ".env"), "KEY=1"); git("add", "-f", ".env");
  expect((await ask(host)).blocked).toBe("private-files-staged");
  git("rm", "-qf", "--cached", ".env");
  writeFileSync(join(c.path, ".gitattributes"), "*.bin filter=lfs\n"); writeFileSync(join(c.path, "big.bin"), "x");
  expect(await press(host, await ask(host))).toMatchObject({ state: "commit-refused", why: expect.stringContaining("big.bin") });
}, windowsTimeout(60_000));

it("says what is here already after a no, no answer or an ended turn", () => {
  expect(publishText({ state: "declined" }).text).toBe("The person said no. Nothing more was committed or pushed. Ask them what to change.");
  expect(publishText({ state: "no-answer" }).text).toBe("Nobody answered within 30 minutes. Nothing more was committed or pushed, and the work is still in the workspace. The person can publish it with the Git button.");
  expect(publishText({ state: "cancelled" }).text).toBe("The turn ended before the person answered. Nothing more was committed or pushed.");
});

it("says why a push stopped in the words of the Git button, and that one which may have arrived may have", () => {
  const stopped = (reason: string, done?: "committed") => publishText({ state: "stopped", reason, ...(done && { done }) }).text;
  expect(stopped("github-unreachable", "committed")).toBe("The work is committed here, but not pushed. This computer couldn’t reach GitHub. Nothing was pushed or fetched. Check its internet connection, then try again.");
  expect(stopped("git-stopped", "committed")).toBe("The work is committed here, but not pushed. Git stopped with an error on this computer. Nothing was pushed or fetched. Its log says where.");
  expect(stopped("git-stopped")).not.toMatch(/internet|connection/);
  expect(stopped("git-folder-refused")).toBe("This repository shares its Git data with another folder, so Zeros can’t push or fetch here. Nothing was pushed or fetched. Use a full clone instead.");
  expect(stopped("github-denied")).toMatch(/^GitHub didn’t accept the access for this repository\. Nothing was pushed or fetched\./);
  expect(stopped("publish-refused", "committed")).toBe("The work is committed here, but not pushed. GitHub did not allow this push with your account. Nothing was pushed.");
  expect(stopped("access-changed")).toBe("Who can see this workspace changed. Check it, then try again.");
  expect(stopped("github-unavailable")).toBe("Zeros could not check your GitHub access. Nothing was pushed or fetched. Try again.");
  expect(stopped("push-unfinished")).toBe("The work is committed here. The push to GitHub didn't finish and may have arrived. Ask once more: Zeros checks that first.");
  expect(stopped("host-failed", "committed")).toBe("The work is committed here, but not pushed. Something went wrong on this computer. Nothing more was done. Its log says where.");
  expect(stopped("something-new")).toBe("Something went wrong on this computer. Nothing more was done. Its log says where.");
  for (const reason of ["toString", "__proto__", "constructor"]) expect(stopped(reason), reason).toMatch(/^Something went wrong/);
});
