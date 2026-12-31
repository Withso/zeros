import { describe, expect, it } from "vitest";
import {
  OperationCatalogSchema, REMOTE_BASE_OPERATIONS, REMOTE_EXCLUDED_OPERATIONS, REMOTE_GIT_CHANGE_PARAMS, REMOTE_OPERATION_REVISIONS,
  RemoteGitInProgressParamsSchema, UnsupportedOperationSchema,
} from "../remote-operation-catalog";
import { REMOTE_OPERATIONS, remoteHostOperationPermission, remoteOperationParamsAllowed } from "../remote-host";
import { RemoteSessionCapabilitiesParamsSchema, RemoteSessionCapabilitySchema } from "../remote-agents";

const oid = "a".repeat(40), other = "b".repeat(40), digest = "c".repeat(64), index = { expectedIndexFingerprint: digest };
const accepted = {
  "git.stageHunk": { path: "a.txt", patch: "@@", expectedDigest: digest, ...index },
  "git.unstageHunk": { path: "a.txt", patch: "@@", expectedDigest: null, ...index },
  "git.discardHunk": { path: "a.txt", patch: "@@", expectedDigest: digest, ...index },
  "git.discard": { paths: ["a.txt", "gone.txt"], expectedDigests: [digest, null], ...index },
  "git.restore": { paths: ["a.txt"], expectedDigests: [null], expectedSource: oid, staged: true, ...index },
  "git.clean": { paths: ["new.txt"], expectedDigests: [digest], ...index },
  "git.reset": { mode: "mixed", expectedTarget: oid, expectedHead: other, ...index },
  "git.rebase": { expectedTarget: oid, expectedHead: other, ...index },
  "git.revert": { expectedTarget: oid, expectedHead: other, ...index },
  "git.cherryPick": { expectedTarget: oid, expectedHead: other, ...index },
  "git.stashSave": { message: "wip", ...index },
  "git.stashPop": { expectedStash: oid, expectedHead: other, ...index },
  "git.stashApply": { expectedStash: oid, expectedHead: other, ...index },
  "git.stashDrop": { expectedStash: oid },
  "git.deleteBranch": { name: "zeros/w-1", expectedTarget: oid },
  "git.renameBranch": { name: "zeros/w-1", to: "topic", expectedTarget: oid },
  "git.tagDelete": { name: "v1", expectedTarget: oid },
} as const satisfies Record<keyof typeof REMOTE_GIT_CHANGE_PARAMS, unknown>;

describe("operation catalogue", () => {
  it("lists each operation once, with a reason and nothing more when it can't run", () => {
    const row = { operation: "git.push", revision: 1, state: "unavailable", reason: "not-set-up", detail: "publishing" };
    expect(OperationCatalogSchema.safeParse({ operations: [row, { operation: "git.log", revision: 1, state: "available" }] }).success).toBe(true);
    for (const operations of [[row, row], [{ ...row, reason: "not-permitted" }], [{ ...row, detail: "/home/owner" }], [{ ...row, message: "x" }],
      [{ ...row, state: "available" }], [{ operation: "git.log", revision: 0, state: "available" }], [{ operation: "../x", revision: 1, state: "available" }]])
      expect(OperationCatalogSchema.safeParse({ operations }).success).toBe(false);
    expect(UnsupportedOperationSchema.safeParse({ operation: "git.log", reason: "not-in-this-version", path: "/x" }).success).toBe(false);
  });

  it("covers the registered operations: offered before, given params here, or excluded", () => {
    const known = new Set([...REMOTE_BASE_OPERATIONS, ...REMOTE_EXCLUDED_OPERATIONS, ...Object.keys(REMOTE_GIT_CHANGE_PARAMS)]);
    expect(Object.keys(REMOTE_OPERATIONS).filter(name => !known.has(name)).sort()).toEqual([
      "AGENT_BACKGROUND_TASK_OUTPUT", "AGENT_COMPACT", "AGENT_RESUME_QUEUE", "AGENT_STEER", "AGENT_STOP_BACKGROUND_TASK", "AGENT_UNQUEUE", "agent.handover", "agent.handoverApart",
      "chats.agent", "chats.attach", "chats.attachment", "chats.attachments", "chats.createChild", "chats.detach", "chats.history", "chats.historyChanges", "chats.queue", "chats.rename", "chats.rewind", "chats.undoRewind", "git.setTarget", "git.target", "mcp.gateway.status", "mcp.resolveComposed", "previews.servers", "workspace.access", "workspace.archive", "workspace.createFromBranch",
      "workspace.reassign", "workspace.rename", "workspace.rerunSetup", "workspace.restore", "workspace.runInfo", "workspace.runLog", "workspace.setStatus", "workspace.setupInfo", "workspace.share",
      "workspace.startRun", "workspace.stopRun", "workspace.stopSetup",
    ]);
    for (const name of [...known, ...Object.keys(REMOTE_OPERATION_REVISIONS)])
      expect(Object.hasOwn(REMOTE_OPERATIONS, name) || remoteHostOperationPermission(name) !== undefined, name).toBe(true);
    expect(known.size).toBe(REMOTE_BASE_OPERATIONS.length + REMOTE_EXCLUDED_OPERATIONS.length + Object.keys(accepted).length);
  });

  it("is announced as one more session capability, within the eight an older host reads", () => {
    const names = [...RemoteSessionCapabilitySchema.options], earlier = names.slice(0, 8);
    expect(earlier).toEqual(expect.arrayContaining(["authority", "operation-catalog"]));
    expect(RemoteSessionCapabilitiesParamsSchema.safeParse({ announce: earlier }).success).toBe(true);
    // That host refuses a longer list whole, and with it everything in it.
    expect(RemoteSessionCapabilitiesParamsSchema.safeParse({ announce: names }).success).toBe(false);
  });
});

describe("destructive Git params", () => {
  it("only cleans a staged addition on its own", () => {
    const one = { ...accepted["git.clean"], staged: true };
    expect(REMOTE_GIT_CHANGE_PARAMS["git.clean"].safeParse(one).success).toBe(true);
    expect(REMOTE_GIT_CHANGE_PARAMS["git.clean"].safeParse({ ...one, paths: ["a", "b"], expectedDigests: [digest, digest] }).success).toBe(false);
  });

  it.each(Object.entries(accepted))("%s takes exactly what the person saw", (operation, params) => {
    const schema = REMOTE_GIT_CHANGE_PARAMS[operation as keyof typeof accepted];
    expect(schema.safeParse(params).success).toBe(true);
    expect(remoteOperationParamsAllowed(operation, params)).toBe(true);
    for (const name of Object.keys(params).filter(name => name !== "message" && name !== "staged"))
      expect(schema.safeParse({ ...params, [name]: undefined }).success, name).toBe(false);
    for (const extra of [{ force: true }, { workspaceId: "w" }, { confirm: true }]) expect(schema.safeParse({ ...params, ...extra }).success).toBe(false);
  });

  it.each([
    ["git.clean", { paths: [], expectedDigests: [] }], ["git.clean", { paths: ["new.txt"], expectedDigests: [null] }],
    ["git.clean", { paths: ["a", "b"], expectedDigests: [digest] }], ["git.discard", { paths: ["../a"], expectedDigests: [digest] }],
    ["git.discard", { paths: [".git/config"], expectedDigests: [digest] }], ["git.discard", { paths: ["a", "a"], expectedDigests: [digest, digest] }],
    ["git.reset", { mode: "hard" }], ["git.restore", { expectedSource: "HEAD~1" }], ["git.rebase", { expectedTarget: "main" }],
    ["git.stashDrop", { expectedStash: "stash@{0}" }], ["git.stashPop", { expectedStash: "stash@{0}" }],
    ["git.deleteBranch", { name: "-D" }], ["git.renameBranch", { to: "HEAD" }], ["git.renameBranch", { to: "a..b" }],
    ["git.stageHunk", { path: "C:\\\\a" }], ["git.stageHunk", { patch: "a\0b" }], ["git.stashSave", { message: "a\nb" }],
  ] as const)("%s refuses %o", (operation, change) => {
    expect(REMOTE_GIT_CHANGE_PARAMS[operation].safeParse({ ...accepted[operation], ...change }).success).toBe(false);
  });

  it("lets only a rebase continue or abort with no commit to name", () => {
    expect(RemoteGitInProgressParamsSchema.safeParse({ kind: "rebase", expectedTarget: null, ...index }).success).toBe(true);
    expect(RemoteGitInProgressParamsSchema.safeParse({ kind: "merge", expectedTarget: null, ...index }).success).toBe(false);
  });
});
