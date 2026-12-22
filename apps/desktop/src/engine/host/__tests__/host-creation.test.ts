import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { getChat } from "../../db/chats";
import { getLocalLink } from "../../db/local-orchestration";
import { getWorkspaceById } from "../../git/state";
import { HostWorkspaceBindings } from "../bindings";
import { gitHost } from "./host-git-fixture";
import { windowsTimeout } from "./profile-fixtures";

it("opens only the reviewed unoccupied local branch in a fresh registered checkout without seeding or claiming the branch", async () => {
  const host = await gitHost();
  const { c, run, other } = host;
  const create = (branch: string, expectedTarget: string) => run("workspace.createFromBranch", { branch, expectedTarget });
  expect((await create("main", c.base)).ok).toBe(false);
  expect((await create("missing", c.base)).ok).toBe(false);
  const branch = "feature/review";
  c.git(c.repo, "branch", branch);
  const expectedTarget = c.commitIn(c.repo, { "file": "present" }, "new");
  c.git(c.repo, "update-ref", "refs/heads/" + branch, expectedTarget);
  writeFileSync(join(c.repo, ".env"), "private");
  expect((await create(branch, c.base)).ok).toBe(false);
  const results = await Promise.all([create(branch, expectedTarget), run("workspace.createFromBranch", { branch, expectedTarget }, other)]);
  const ok = results.filter(r => r.ok);
  expect(ok, JSON.stringify(results)).toHaveLength(1);
  const { workspaceId } = ok[0]!.result as { workspaceId: string };
  host.restart();
  const binding = new HostWorkspaceBindings(c.host.hostDb).get(workspaceId)!;
  const ws = getWorkspaceById(binding.nativeWorkspaceId)!;
  expect(ws.branch).toBe(branch);
  expect(c.git(ws.path, "rev-parse", "HEAD")).toBe(expectedTarget);
  expect(existsSync(join(ws.path, ".env"))).toBe(false);
  expect(c.host.hostDb.prepare("SELECT name FROM host_workspace_refs WHERE name=?").get(branch)).toBeUndefined();
  expect(await c.port.readCheckout(ws.id, "web", { operation: "git.status", params: {} })).toHaveProperty("indexFingerprint");
}, windowsTimeout(60_000));

it("creates a fresh child only with its current workspace's parent and no caller-selected authority", async () => {
  const { c, run, other } = await gitHost();
  const parentChatId = randomUUID(), chatId = randomUUID();
  expect((await run("chats.upsert", { chat: { chatId: parentChatId } })).ok).toBe(true);
  const child = { chatId, parentChatId, title: "child" };
  for (const change of [{ parentChatId: chatId }, { parentChatId: randomUUID() }, { agentId: "claude" }, { permissionMode: "bypass" }])
    expect((await run("chats.createChild", { ...child, ...change })).ok).toBe(false);
  expect(getChat(chatId)).toBeNull();
  const results = await Promise.all([run("chats.createChild", child), run("chats.createChild", child, other)]);
  expect(results.filter(r => r.ok), JSON.stringify(results)).toHaveLength(1);
  expect(getLocalLink(chatId)).toMatchObject({ parentChatId, rootChatId: parentChatId });
  expect(getChat(chatId)).toMatchObject({ folder: c.path, title: "child", agentId: getChat(parentChatId)!.agentId, additionalDirectories: [] });
  const second = randomUUID();
  expect((await run("chats.createChild", { chatId: second, parentChatId: chatId })).ok).toBe(true);
  expect(getLocalLink(second)).toMatchObject({ parentChatId: chatId, rootChatId: parentChatId });
}, windowsTimeout(60_000));

it.each(["workspace.createFromBranch", "chats.createChild"])("%s survives a cut after the effect without creating twice", async operation => {
  const host = await gitHost();
  const { c, run } = host;
  const parentChatId = randomUUID(), chatId = randomUUID();
  await run("chats.upsert", { chat: { chatId: parentChatId } });
  c.git(c.repo, "branch", "feature");
  const id = randomUUID();
  const send = () => run(operation, operation === "workspace.createFromBranch" ? { branch: "feature", expectedTarget: c.base }
    : { chatId, parentChatId }, host.first, id);
  vi.spyOn(host.ledger, "settle").mockImplementationOnce(() => { throw new Error("cut"); });
  await expect(send()).rejects.toThrow("cut");
  host.restart();
  expect(await send()).toMatchObject({ ok: false, reason: "outcome-unknown" });
  if (operation === "workspace.createFromBranch") {
    expect(new HostWorkspaceBindings(c.host.hostDb).list(c.scope.hostId, c.scope.profileId)).toHaveLength(2);
  } else {
    expect(getLocalLink(chatId)).toMatchObject({ parentChatId });
    expect(getChat(chatId)?.folder).toBe(c.path);
  }
}, windowsTimeout(60_000));

it("does not cross a workspace boundary or create a child after access is lost", async () => {
  const { c, run } = await gitHost();
  const foreign = c.port.allocateNativeWorkspaceId();
  await c.port.createWorkspace({ nativeWorkspaceId: foreign, operationId: randomUUID(), workspaceId: randomUUID(), repositoryId: "web" });
  const parentChatId = randomUUID(), chatId = randomUUID();
  await c.port.upsertChatIfOwnedOrAbsent(foreign, { chatId: parentChatId });
  expect((await run("chats.createChild", { parentChatId, chatId })).ok).toBe(false);
  await expect(c.port.createChild(foreign, { chatId, parentChatId }, () => false)).rejects.toThrow();
  expect(getLocalLink(chatId)).toBeNull();
  expect(getChat(chatId)).toBeNull();
}, windowsTimeout(60_000));

it("rolls back branch checkout when access or the reviewed tip changes during preparation", async () => {
  const { c } = await gitHost();
  c.git(c.repo, "branch", "topic");
  const original = c.git(c.repo, "worktree", "list", "--porcelain");
  const next = c.publish({ "file": "later" });
  for (const move of [false, true]) {
    const nativeWorkspaceId = c.port.allocateNativeWorkspaceId();
    const reservation = { operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId, repositoryId: "web", reservedAt: 1 };
    let calls = 0;
    await expect(c.port.createFromBranch(reservation, { branch: "topic", expectedTarget: c.base }, () => {
      if (++calls === 2 && move) c.git(c.repo, "update-ref", "refs/heads/topic", next);
      return move || calls < 2;
    })).rejects.toThrow();
    expect(await c.port.workspaceCreation(reservation)).toBe("absent");
    expect(c.git(c.repo, "worktree", "list", "--porcelain")).toBe(original);
    expect(c.git(c.repo, "rev-parse", "topic")).toBe(move ? next : c.base);
  }
}, windowsTimeout(60_000));
