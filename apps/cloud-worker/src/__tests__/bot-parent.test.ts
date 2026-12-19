import { randomUUID } from "node:crypto";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotParentTools, type BotReply } from "../bot-parent";
import { WorkspaceToolsMcp } from "../mcp/workspace-tools";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const turn = { chatId: randomUUID(), userMessageId: randomUUID(), deliveryId: randomUUID() };
async function setup() {
  const f = await repositoryFixture(), send = vi.fn(async (_body: BotReply, _signal: AbortSignal) => {}), check = vi.fn(() => {});
  const tools = new BotParentTools({ directory: f.state, scope: f.scope, mcp: new WorkspaceToolsMcp(), send }, turn, check, check);
  const call = (name: string, args: unknown) => tools.callTool(name, args, new AbortController().signal);
  return { ...f, send, check, call, reply: (args: unknown) => call("ReplyToOwner", args) };
}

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
    for (const path of ["../readme.txt", "/etc/passwd", "public.txt", ...privateFiles, ".git/config", "extra.txt"])
      expect((await call("ReadProjectFile", { repository, path })).isError).toBe(true);
    expect((await call("ReadProjectFile", { repository: "other/repo", path: "readme.txt" })).isError).toBe(true);
    expect((await call("ReadProjectFile", { repository, path: "readme.txt" })).content[0].text).toContain("initial");
  });
});
