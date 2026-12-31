import { createHash, randomUUID } from "node:crypto";
import type { HostAgentChange, HostAgentRead } from "@zeros/protocol/remote-host-agents";
import type { HostSpacesRead } from "@zeros/protocol/remote-host-spaces";
import type { HostUpdateChange, HostUpdateRead } from "@zeros/protocol/remote-host-update";
import { expect } from "vitest";
import type { HandedWorkRead, HandoutRead } from "../../../../shared/agent-handout";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS, type HostOperationName, type HostReadName } from "../operation-params";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Valid params for everything a device may name a workspace in: what the host refuses is then the workspace, not the request. */
export function requests(at: { head: string; chatId: string; terminalId: string }) {
  const { head, chatId, terminalId } = at, digest = sha("x"), turnId = randomUUID();
  const reads: Record<Exclude<HostReadName, "workspace.list" | "agents.list" | HostAgentRead | HostUpdateRead | HostSpacesRead | "hostAutomation.show" | "hostGithub.show" | "hostGithub.projects" | "hostApprovals.list" | "previews.open" | HandoutRead | HandedWorkRead>, unknown> = {
    "workspace.setupInfo": {}, "workspace.runInfo": {}, "workspace.runLog": { actionId: "run", operationId: randomUUID() },
    "mcp.resolveComposed": {}, "mcp.gateway.status": {}, "previews.servers": {},
    AGENT_BACKGROUND_TASK_OUTPUT: { chatId, turnId, taskId: "task" },
    "workspace.get": {}, "workspace.access": {}, "checkout.list": {}, "checkout.read": { path: "README.md" }, "chats.list": {},
    "chats.history": { chatId, limit: 200 }, "chats.historyChanges": { chatId, since: "X".repeat(32) },
    "chats.attachments": { operationIds: [randomUUID()] }, "chats.attachment": { attachmentId: randomUUID(), offset: 0, maxBytes: 1 },
    "chats.queue": { chatId }, "chats.agent": { chatId }, "chats.titleSeeds": { chatIds: [chatId] }, "chats.summariesForFolder": {}, "messages.window": { chatId },
    "messages.search": { query: "plan", limit: 5 }, "agents.signIn": { signInId: randomUUID() }, PTY_LIST: {},
    "git.status": {}, "git.hasChanges": {}, "git.changeCounts": {}, "git.changeLineCounts": {}, "git.diff": {}, "git.log": {},
    "git.show": { path: "README.md", sha: head }, "git.blame": { path: "README.md", sha: head },
    "git.branches": {}, "git.remoteBranches": {}, "git.target": {}, "git.listAllBranches": {}, "git.tagList": {}, "git.stashList": {},
  };
  const name = { name: "topic", expectedHead: head }, size = { cols: 80, rows: 24 };
  const index = { expectedIndexFingerprint: digest };
  const files = { paths: ["README.md"], expectedDigests: [digest], ...index };
  const hunk = { path: "README.md", patch: "diff", expectedDigest: digest, ...index };
  const history = { expectedHead: head, expectedTarget: head, ...index };
  const stash = { expectedStash: head, expectedHead: head, ...index };
  const ref = { name: "topic", expectedTarget: head };
  const operations: Record<Exclude<HostOperationName, "workspace.create" | "agent.handoverApart" | "workspace.createFromBranch" | "repository.prepare" | "repository.cancelPrepare" | HostAgentChange | HostUpdateChange | "hostAutomation.set" | "hostGithub.allow" | "hostGithub.end" | "hostApprovals.remove">, unknown> = {
    "workspace.rerunSetup": {}, "workspace.startRun": { actionId: "run" },
    "workspace.stopRun": { actionId: "run", operationId: randomUUID() }, "workspace.stopSetup": { operationId: randomUUID() },
    "workspace.share": { visibility: "private", accounts: [], expectedRevision: 1 },
    "workspace.reassign": { toAccountId: randomUUID(), expectedOwnerAccountId: randomUUID(), expectedOwnerRevision: 1 },
    "checkout.create": { path: "new.txt", text: "x" }, "checkout.write": { path: "README.md", text: "x", expectedDigest: digest },
    "checkout.delete": { path: "README.md", expectedDigest: digest }, "checkout.rename": { path: "README.md", to: "b.md", expectedDigest: digest },
    "checkout.upload": { uploadId: randomUUID(), path: "up.txt", size: 1, digest, offset: 0, encoding: "base64", base64: "eA==" },
    "git.stage": { paths: ["README.md"] }, "git.unstage": { paths: ["README.md"] }, "git.commit": { message: "x", expectedIndexFingerprint: digest },
    "git.createBranch": name, "git.tagCreate": name, "git.checkoutBranch": { ...name, expectedTarget: head },
    "git.stageHunk": hunk, "git.unstageHunk": hunk, "git.discardHunk": hunk,
    "git.clean": files, "git.discard": files, "git.restore": { ...files, expectedSource: head },
    "git.cherryPick": history, "git.revert": history, "git.rebase": history, "git.reset": { ...history, mode: "mixed" },
    "git.stashSave": index, "git.stashApply": stash, "git.stashPop": stash, "git.stashDrop": { expectedStash: head },
    "git.deleteBranch": ref, "git.renameBranch": { ...ref, to: "renamed" }, "git.tagDelete": ref,
    "git.setTarget": { base: "main", expectedBase: "main" }, "git.merge": { mode: "ff-only", expectedHead: head, expectedTarget: head },
    "git.continue": { kind: "merge", expectedTarget: head, expectedIndexFingerprint: digest },
    "git.abort": { kind: "merge", expectedTarget: head, expectedIndexFingerprint: digest },
    "git.fetch": {}, "git.push": { expectedHead: head, expectedRemote: null, project: "zeros/web" },
    "chats.createChild": { chatId: randomUUID(), parentChatId: chatId }, "chats.detach": { attachmentId: randomUUID() },
    "chats.attach": { attachmentId: randomUUID(), name: "plan.txt", mimeType: "text/plain", size: 1, digest, offset: 0, encoding: "base64", base64: "eA==" },
    AGENT_COMPACT: { chatId, turnId }, AGENT_STOP_BACKGROUND_TASK: { chatId, turnId, taskId: "task" },
    "workspace.rename": { title: "Renamed" }, "workspace.setStatus": { status: "done" }, "workspace.archive": {}, "workspace.restore": {}, "chats.rename": { chatId, title: "Renamed" }, "chats.rewind": { chatId, at: { from: 1, lastPrompt: 1 } }, "chats.undoRewind": { chatId, rewindId: randomUUID() },
    "chats.upsert": { chat: { chatId } }, "agent.handover": { agreed: false, handover: {
      version: 1, handoverId: randomUUID(), sentBy: "agent", handOns: 1, personAt: 0, text: "go",
      startedBy: { accountId: randomUUID(), name: null, chat: { at: "computer", computerId: randomUUID(), workspaceId: "ws", chatId: "lead" } },
      from: { chat: { at: "computer", computerId: randomUUID(), workspaceId: "ws", chatId: "lead" }, title: null, depth: 0, mode: "ask" },
      to: { kind: "chat", chat: { at: "computer", computerId: randomUUID(), workspaceId: "ws", chatId } },
    } },
    AGENT_PROMPT: { chatId, prompt: "go" }, AGENT_UNQUEUE: { chatId, operationId: randomUUID() },
    AGENT_RESUME_QUEUE: { chatId }, AGENT_STEER: { chatId, prompt: "go", turnId }, AGENT_CANCEL: { chatId, turnId },
    AGENT_SET_MODE: { chatId, modeId: "plan" }, AGENT_SET_MODEL: { chatId, modelId: null },
    AGENT_SIGN_IN: { ...size, provider: "claude" }, AGENT_SIGN_IN_LINK: { provider: "codex" }, AGENT_SIGN_IN_CANCEL: { signInId: randomUUID() },
    PTY_CREATE: size, PTY_WRITE: { terminalId, data: "x" }, PTY_RESIZE: { terminalId, ...size }, PTY_KILL: { terminalId },
  };
  for (const [name, params] of Object.entries(reads)) expect(HOST_READ_PARAMS[name as HostReadName].safeParse(params).success, name).toBe(true);
  for (const [name, params] of Object.entries(operations)) expect(HOST_OPERATION_PARAMS[name as HostOperationName].safeParse(params).success, name).toBe(true);
  return { reads, operations };
}
