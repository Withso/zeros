import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotReplySchema } from "../../../control-plane/src/cloud/bot-conversations";
import { BotSourceSchema } from "../../../control-plane/src/cloud/bot-source";
import { BotParentTools, prepareBotHome, type BotReply, type BotSource } from "../bot-parent";
import { botParentRole } from "../drivers/bot-parent";
import { ClaudeDriver } from "../drivers/claude/driver";
import { harness, input, result, text, tick } from "../drivers/claude/__tests__/fake-query";
import { WorkspaceToolsMcp } from "../mcp/workspace-tools";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const turn = { chatId: randomUUID(), userMessageId: randomUUID(), deliveryId: randomUUID() };
async function setup() {
  const f = await repositoryFixture(), send = vi.fn(async (_body: BotReply, _signal: AbortSignal) => {}), check = vi.fn(() => {});
  const tools = new BotParentTools({ directory: f.state, scope: f.scope, mcp: new WorkspaceToolsMcp(), send }, turn, check, check);
  const call = (name: string, args: unknown) => tools.callTool(name, args, new AbortController().signal);
  return { ...f, tools, send, check, call, reply: (args: unknown) => call("ReplyToOwner", args) };
}

it.each([true, "projectless"] as const)("puts the delivery rule first and only once for Bot mode %s", mode => {
  const role = botParentRole(mode);
  const [before, investigation] = role.split("Investigation v1");
  expect(investigation).toBeTruthy();
  expect(before.split("\n")[1]).toMatch(/owner sees only .*ReplyToOwner.*stays hidden/i);
  expect(before).toContain("each message from the owner with exactly one call");
  expect(before).toMatch(/cannot complete.*explain/i);
  expect(before).toMatch(/reply with only .*exactly .* in the text field/i);
  expect(before).toMatch(/Markdown.*attachment.*same call.*file\.name.*file\.markdown/);
  expect(role.match(/ReplyToOwner/g)).toHaveLength(1);
  expect(role.match(/file\.markdown/g)).toHaveLength(1);
});

describe("parent execution grant", () => {
  it("rejects malformed or misaddressed replies without reserving a delivery", async () => {
    const { send, reply } = await setup();
    for (const text of [" ", "a".repeat(32769), "a\0b", "\ud800", "\udfff"]) expect((await reply({ text })).isError).toBe(true);
    for (const file of [{ name: "../x.md", markdown: "text" }, { name: "x.md", markdown: "" }, { name: "file.md", markdown: "\udfff" },
      { name: "x.md", markdown: "x".repeat(65537) }, { name: "x.md", markdown: "text", path: "/etc" }])
      expect((await reply({ text: "Done", file })).isError).toBe(true);
    expect((await reply({ text: "hi", userMessageId: "other" })).isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect((await reply({ text: " Answer " })).isError).toBe(false);
    expect(send).toHaveBeenCalledWith({ ...turn, text: "Answer" }, expect.any(AbortSignal));
  });

  it("explains malformed fields without echoing values or reserving a reply", async () => {
    const { send, reply } = await setup();
    const secret = "private-value";
    for (const [args, field] of [
      [{ text: "ok", file: { name: secret, markdown: "ok" } }, /file\.name.*\.md/],
      [{ text: "ok", file: { name: "leaf.md", content: secret } }, /content.*file\.markdown/],
      [{ text: "ok", results: [{ kind: "session", chatId: secret }] }, /chatId.*UUID/],
      [{ text: secret, results: [{ kind: secret }] }, /kind.*session.*git/],
      [{ text: secret, content: secret }, /content/],
      [{ text: "ok", file: { name: "leaf.md", markdown: " " } }, /file\.markdown/],
      [{ text: secret.repeat(3000) }, /text.*32768/],
    ] as const) {
      const response = await reply(args);
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toMatch(field);
      expect(response.content[0].text).not.toContain(secret);
    }
    expect(send).not.toHaveBeenCalled();
    expect((await reply({ text: "Corrected" })).isError).toBe(false);
  });

  it("waits for an in-flight reply and permits only an identical repeat after an uncertain receipt", async () => {
    const { tools, send, reply } = await setup();
    let reject!: () => void;
    send.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    const first = reply({ text: "Original" });
    expect(tools.takeReminder()).toBeUndefined();
    reject();
    expect((await first).content[0].text).toContain("Reply not confirmed");
    expect(tools.takeReminder()).toMatch(/identical/i);
    expect(tools.takeReminder()).toBeUndefined();
    expect((await reply({ text: "Changed" })).isError).toBe(true);
    expect((await reply({ text: "Original" })).isError).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps the original reply wire format in both directions", async () => {
    const { send, reply } = await setup();
    const answer = { text: "Done", file: { name: "notes.md", markdown: "Notes" } };
    const original = { ...turn, ...answer };
    expect(BotReplySchema.parse(original)).toEqual(original);
    expect((await reply(answer)).isError).toBe(false);
    expect(send.mock.calls[0][0]).toEqual(original);
  });

  it("passes structured references but never accepts a destination URL or another repository", async () => {
    const { send, reply, git } = await setup();
    const revision = await git("rev-parse", "HEAD");
    const commit = { kind: "git", repository: "fixture/repo", revision };
    const link = { kind: "session", chatId: randomUUID() };
    expect((await reply({ text: "Done", results: [{ ...commit, repository: "example/other" }] })).isError).toBe(true);
    expect((await reply({ text: "Done", results: [{ ...link, url: "https://example.test" }] })).isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
    const body = { text: "Done", results: [commit, link] };
    expect((await reply(body)).isError).not.toBe(true);
    expect(send.mock.calls[0]?.[0]).toEqual({ ...turn, ...body });
  });

  it("retains the same intent across an uncertain receipt and retires it on Stop", async () => {
    const { check, send, reply } = await setup();
    send.mockRejectedValueOnce(new Error("uncertain"));
    const body = { text: "Final", file: { name: "read-me.md", markdown: "ok" } };
    expect((await reply(body)).isError).toBe(true);
    expect((await reply({ text: "Changed" })).isError).toBe(true);
    expect((await reply(body)).isError).toBe(false);
    expect((await reply(body)).isError).toBe(false);
    check.mockImplementation(() => { throw new Error("retired"); });
    expect((await reply(body)).isError).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    for (const call of send.mock.calls) expect(call[0]).toEqual({ ...turn, ...body });
  });

  it("reads only committed regular blobs, without traversal, links, credentials or untracked content", async () => {
    const { root, git, call } = await setup();
    await symlink("/etc/passwd", join(root, "public.txt"));
    const privateFiles = [".env", "config.env.local", "credentials.json", "private.KEY", "server.pem", "keystore.pfx", "id_ed25519"];
    for (const file of privateFiles) await writeFile(join(root, file), "fixture");
    await git("add", "."); await git("commit", "-m", "fixture");
    await writeFile(join(root, "extra.txt"), "untracked");
    await writeFile(join(root, "readme.txt"), "changed on disk");
    const repository = "fixture/repo";
    expect((await call("ListProjects", {})).isError).toBe(true);
    expect((await call("ListProjectFiles", { projectId: randomUUID(), repository })).isError).toBe(true);
    for (const path of ["../readme.txt", "/etc/passwd", "public.txt", ...privateFiles, ".git/config", "extra.txt"])
      expect((await call("ReadProjectFile", { repository, path })).isError).toBe(true);
    expect((await call("ReadProjectFile", { repository: "other/repo", path: "readme.txt" })).isError).toBe(true);
    expect((await call("ReadProjectFile", { repository, path: "readme.txt" })).content[0].text).toContain("initial");
  });
});

describe("projectless parent", () => {
  const projectId = randomUUID(), repository = "fixture/repo", path = "README.md";
  const revision = "a".repeat(40), commit = { kind: "git", repository, revision };
  const projects = { projects: [{ id: projectId, name: "Example", repositories: [repository] }], total: 1 };
  const listing = { repository, revision, paths: [path], total: 1 };
  const file = { repository, revision, path, line: 2, totalLines: 2, text: "Hello" };
  const answer = { text: "Done", results: [commit] };
  function grant() {
    const send = vi.fn(async () => {}), source = vi.fn(async (_body: BotSource, _signal: AbortSignal): Promise<unknown> => projects);
    const running = vi.fn(() => {});
    const tools = new BotParentTools({ directory: "/fixture", mcp: new WorkspaceToolsMcp(), send, source }, turn, running, running);
    const controller = new AbortController();
    const call = (name: string, args: unknown) => tools.callTool(name, args, controller.signal);
    return { tools, call, source, send, running, controller };
  }

  it.each(["error", "max_tokens"])("reminds the next Bot turn on the same Claude process after %s", async previous => {
    const sdk = harness(), driver = new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} });
    let current = grant();
    try {
      await driver.open({ ...input, modeId: "plan", botParent: "projectless", botReplyReminder: () => current.tools.takeReminder(),
        mcpServers: { zeros_workspace: { type: "http", url: "http://127.0.0.1:1", headers: {} } } });
      const first = driver.prompt(text("First")), query = sdk.queries[0], sent = await query.read();
      if (previous === "error") {
        query.push(result(sent.uuid, { subtype: "error_during_execution", is_error: true, errors: ["Rate limited"] }));
        await expect(first).rejects.toThrow();
      } else {
        query.push(result(sent.uuid, { stop_reason: "max_tokens" }));
        expect((await first).stopReason).toBe("max_tokens");
      }
      current = grant();
      const second = driver.prompt(text("Second")), next = await query.read();
      expect(sdk.queries).toHaveLength(1);
      query.push({ type: "assistant", session_id: input.nativeSessionId, message: { content: text("Private draft") } });
      await tick();
      const hook = query.args.options.hooks!.Stop![0].hooks[0];
      const stop = () => hook({ hook_event_name: "Stop", session_id: input.nativeSessionId, cwd: input.cwd,
        transcript_path: "", stop_hook_active: false }, undefined, { signal: current.controller.signal });
      expect(await stop()).toMatchObject({ decision: "block", reason: expect.stringContaining("ReplyToOwner") });
      expect(current.send).not.toHaveBeenCalled();
      expect((await current.call("ReplyToOwner", { text: "Delivered" })).isError).toBe(false);
      expect(await stop()).toEqual({});
      query.push(result(next.uuid));
      expect((await second).stopReason).toBe("end_turn");
      expect(current.send).toHaveBeenCalledTimes(1);
    } finally { await driver.dispose(); }
  });

  it("binds strict, paginated queries to the live delivery and returns each result directly", async () => {
    const { tools, source, call, controller } = grant();
    expect(tools.listTools().map(tool => tool.name)).toEqual(["ListProjects", "ListProjectFiles", "ReadProjectFile", "ReplyToOwner"]);
    for (const [name, kind, args, output] of [
      ["ListProjects", "projects", { offset: 0 }, projects],
      ["ListProjectFiles", "files", { projectId, repository, contains: "README", offset: 0 }, listing],
      ["ReadProjectFile", "read", { projectId, repository, path, line: 2 }, file],
    ] as const) {
      source.mockResolvedValueOnce(output);
      const response = await call(name, args);
      expect(response.isError).toBe(false);
      expect(JSON.parse(response.content[0].text)).toEqual(output);
      const body = { ...turn, query: { kind, ...args } };
      expect(source).toHaveBeenLastCalledWith(body, controller.signal);
      expect(BotSourceSchema.parse(source.mock.calls.at(-1)![0])).toEqual(body);
    }
  });

  it("rejects invalid arguments before transport and never lets the model supply the operation or delivery", async () => {
    const { call, source } = grant();
    for (const args of [{ chatId: turn.chatId }, { kind: "projects" }, { offset: -1 }, { offset: 1.5 }])
      expect((await call("ListProjects", args)).isError).toBe(true);
    for (const args of [{ repository }, { projectId }, { projectId: "bad", repository }, { projectId, repository, contains: "x".repeat(257) },
      { projectId, repository, offset: -1 }, { projectId, repository, kind: "projects" }])
      expect((await call("ListProjectFiles", args)).isError).toBe(true);
    for (const invalid of ["../repo", "fixture/.", "x".repeat(101) + "/repo", "fixture/" + "x".repeat(101)]) {
      const args = { projectId, repository: invalid };
      expect(BotSourceSchema.safeParse({ ...turn, query: { kind: "files", ...args } }).success).toBe(false);
      expect((await call("ListProjectFiles", args)).isError).toBe(true);
    }
    for (const extra of [{ line: 0 }, { path: "" }, { path: "x".repeat(1025) }, { deliveryId: turn.deliveryId }, { offset: 1 }])
      expect((await call("ReadProjectFile", { projectId, repository, path, ...extra })).isError).toBe(true);
    expect(source).not.toHaveBeenCalled();
  });

  it("accepts only exact repository and revision pairs observed in this turn, including earlier pages", async () => {
    const { source, send, call } = grant();
    await call("ListProjects", {});
    expect((await call("ReplyToOwner", answer)).isError).toBe(true);
    source.mockResolvedValueOnce(listing).mockResolvedValueOnce({ ...file, revision: "b".repeat(40) });
    await call("ListProjectFiles", { projectId, repository });
    await call("ReadProjectFile", { projectId, repository, path, line: 2 });
    for (const ref of [{ ...commit, repository: "fixture/other" }, { ...commit, revision: "c".repeat(40) }])
      expect((await call("ReplyToOwner", { ...answer, results: [ref] })).isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect((await call("ReplyToOwner", { ...answer, results: [commit, { ...commit, revision: "b".repeat(40) }] })).isError).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await grant().call("ReplyToOwner", answer)).isError).toBe(true);
  });

  it("redacts credentials in remote text before returning it to a provider", async () => {
    const { source, call } = grant();
    source.mockResolvedValueOnce({ ...file, text: "Bearer syntheticvalue" });
    const output = await call("ReadProjectFile", { projectId, repository, path, line: 2 });
    expect(JSON.parse(output.content[0].text).text).toBe("Bearer [redacted]");
  });

  it("checks the live turn again before returning a read or crediting its revision", async () => {
    const { source, call, running } = grant();
    source.mockImplementationOnce(async () => {
      running.mockImplementationOnce(() => { throw new Error("Retired"); });
      return listing;
    });
    expect((await call("ListProjectFiles", { projectId, repository })).isError).toBe(true);
    expect((await call("ReplyToOwner", answer)).isError).toBe(true);
  });

  it("does not surface or credit malformed, mismatched or cancelled results", async () => {
    const { source, send, call, controller } = grant();
    for (const invalid of [listing, { ...file, repository: "fixture/other" }, { ...file, path: "other" }, { ...file, token: "unexpected" }]) {
      source.mockResolvedValueOnce(invalid);
      expect((await call("ReadProjectFile", { projectId, repository, path, line: 2 })).isError).toBe(true);
    }
    expect((await call("ReplyToOwner", answer)).isError).toBe(true);
    source.mockImplementationOnce(async () => { controller.abort(); return listing; });
    expect((await call("ListProjectFiles", { projectId, repository })).isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});

it("opens only an empty Bot home on first boot and wake, refusing links and existing contents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-home-"));
  try {
    const home = join(directory, "bot"), link = join(directory, "link");
    await prepareBotHome(home);
    await prepareBotHome(home);
    await symlink(home, link);
    await expect(prepareBotHome(link)).rejects.toThrow();
    await writeFile(join(home, "file"), "unexpected");
    await expect(prepareBotHome(home)).rejects.toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
});
