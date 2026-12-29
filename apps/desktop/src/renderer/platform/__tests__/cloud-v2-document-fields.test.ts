import { describe, expect, it } from "vitest";
import { CloudV2WorkspaceSchema, cloudV2Document } from "../cloud-v2";
import { CloudWorkspaceDocumentSchema } from "../cloud-workspace-contract";

const reply = {
  id: "22222222-2222-4222-8222-222222222222", organizationId: "11111111-1111-4111-8111-111111111111",
  creatorUserId: "33333333-3333-4333-8333-333333333333", name: "w", repository: "Withso/zeros",
  branch: "zeros/w", baseBranch: "main", state: "running", errorCode: null, archivedAt: null,
  createdAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z", version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"] },
};

describe("a v2 reply becomes the popup's document", () => {
  it("uses generic copy for an older empty-repository failure and keeps missing-branch guidance", () => {
    const error = (errorCode: string) =>
      cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, state: "failed", errorCode })).error;
    expect(error("repository_empty")?.message).toBe("This cloud workspace is unavailable.");
    expect(error("repository_branch_not_found")?.message).toContain("Choose another branch");
  });
  it("shows a create Boat refused as failed, with its own copy and no Start", () => {
    const document = cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, state: "failed", errorCode: "cloud_create_refused" }));
    expect(document.status).toBe("failed");
    expect(document.error).toEqual({ code: "cloud_create_refused",
      message: "The workspace computer could not be created. Delete this workspace and create a new one." });
    expect(document.capabilities).toMatchObject({ canStart: false, startUnavailableReason: "This workspace failed. Create a new one." });
  });
  it("carries the top-level setup and agentCost through the mapping the app actually uses", () => {
    const setup = { state: "succeeded", startedAt: 1, finishedAt: 2, exitCode: 0 }, agentCost = { totalUsd: 1.25, estimated: true };
    const document = CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, setup, agentCost })));
    expect(document.setup).toEqual(setup);
    expect(document.agentCost).toEqual(agentCost);
  });
  it("carries lost work through the same mapping, and drops a malformed one", () => {
    const lostWork = { restored: "earlier", stoppedAt: "2026-11-20T15:04:00.000Z" };
    const parse = (value: unknown) => CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, lostWork: value })));
    expect(parse(lostWork).lostWork).toEqual(lostWork);
    expect(parse({ restored: "earlier" })).not.toHaveProperty("lostWork");
  });
  it("carries when a person last stopped it, and tells never apart from a server that doesn't say", () => {
    const parse = (extra: object) => CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, ...extra })));
    expect(parse({ personStoppedAt: "2026-12-26T01:00:00.000Z" }).personStoppedAt).toBe("2026-12-26T01:00:00.000Z");
    expect(parse({ personStoppedAt: null }).personStoppedAt).toBeNull();
    for (const unknown of [{}, { personStoppedAt: "yesterday" }]) expect(parse(unknown)).not.toHaveProperty("personStoppedAt", expect.anything());
    expect(parse({}).personStoppedAt).toBeUndefined(); expect(parse({ personStoppedAt: 5 }).personStoppedAt).toBeUndefined();
  });
  it("carries until when use wakes it, and an older server or a malformed time leaves it as it was", () => {
    const parse = (extra: object) => CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, ...extra })));
    expect(parse({ wakesOnUseUntil: "2026-12-28T10:10:00.000Z" }).wakesOnUseUntil).toBe("2026-12-28T10:10:00.000Z");
    expect(parse({ wakesOnUseUntil: null }).wakesOnUseUntil).toBeNull();
    for (const without of [{}, { wakesOnUseUntil: "soon" }, { wakesOnUseUntil: 5 }]) expect(parse(without).wakesOnUseUntil).toBeUndefined();
    // A desktop from before the field: the same document still parses, the field dropped, so it goes on as it was.
    const older = CloudWorkspaceDocumentSchema.omit({ wakesOnUseUntil: true });
    expect(older.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, wakesOnUseUntil: null })))).not.toHaveProperty("wakesOnUseUntil");
  });
  it("carries the status that waits in one of its chats, checks its words again, and leaves out everything else", () => {
    const statusNote = { text: "Which plan should I take?", waiting: true, turnId: "turn-1", at: 50, chatId: "chat" };
    const parse = (value: unknown) => CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, statusNote: value })));
    expect(parse(statusNote).statusNote).toEqual(statusNote);
    expect(parse({ ...statusNote, text: " Which\nplan? ", more: "x" }).statusNote).toEqual({ ...statusNote, text: "Which plan?" });
    for (const without of [undefined, null, { ...statusNote, waiting: false }, { ...statusNote, chatId: undefined }, { ...statusNote, chatId: "" }, { ...statusNote, text: "https://example.com" }, "plan",
      { ...statusNote, chatId: "c".repeat(201) }, { ...statusNote, chatId: "remote:host:chat" }, { ...statusNote, chatId: "chat-\ud800" }])
      expect(parse(without).statusNote).toBeUndefined();
    expect(CloudWorkspaceDocumentSchema.omit({ statusNote: true }).parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, statusNote })))).not.toHaveProperty("statusNote");
  });
  it("carries the submodules a restore could not put back, drops a malformed list, and an older desktop ignores it", () => {
    const unrestored = [{ path: "/home/user/proj/app/lib", reason: "repository_unavailable", since: "2026-11-23T08:00:00.000Z" }];
    const parse = (value: unknown) => CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, unrestoredSubmodules: value })));
    expect(parse(unrestored).unrestoredSubmodules).toEqual(unrestored);
    for (const malformed of [[], [{ ...unrestored[0], path: "/etc/passwd" }], [{ ...unrestored[0], since: "yesterday" }], "lib"])
      expect(parse(malformed)).not.toHaveProperty("unrestoredSubmodules");
    expect(CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse(reply)))).not.toHaveProperty("unrestoredSubmodules");
    // A desktop from before the field: the same document still parses, the field dropped.
    const older = CloudWorkspaceDocumentSchema.omit({ unrestoredSubmodules: true });
    expect(older.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, unrestoredSubmodules: unrestored })))).not.toHaveProperty("unrestoredSubmodules");
  });
  it("carries whether this Mac may sync each repository of a workspace of several, as other capabilities are", () => {
    const parse = (capabilities: Record<string, unknown>) => CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, capabilities: { ...reply.capabilities, ...capabilities } })));
    expect(parse({ syncRepositories: 1 }).capabilities.syncRepositories).toBe(1);
    expect(parse({ syncRepositories: 1, designPreview: 1 }).capabilities).toMatchObject({ syncRepositories: 1, designPreview: 1 });
    expect(parse({ designPreview: 1 }).capabilities).not.toHaveProperty("syncRepositories");
    expect(parse({ syncRepositories: 1 }).capabilities).not.toHaveProperty("designPreview");
    expect(parse({}).capabilities).not.toHaveProperty("syncRepositories");
    expect(CloudV2WorkspaceSchema.safeParse({ ...reply, capabilities: { ...reply.capabilities, syncRepositories: 2 } }).success).toBe(false);
  });
  it("drops a malformed field alone, and keeps absent fields absent", () => {
    const document = CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, setup: { state: "paused" }, agentCost: -1 })));
    expect(document).not.toHaveProperty("setup");
    expect(document).not.toHaveProperty("agentCost");
    expect(CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse(reply)))).not.toHaveProperty("setup");
  });
});

describe("default activation: a refused first boot", () => {
  it("says the workspace couldn't start cleanly and lets Start try again in a new boot, stopped or failed", () => {
    for (const state of ["stopped", "failed"] as const) {
      const document = cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, state, errorCode: "execution_first_boot_failed" }));
      expect(document.error).toEqual({ code: "execution_first_boot_failed",
        message: "This cloud workspace couldn't start cleanly. Start it again; if it happens again, ask an organization owner." });
      expect(document.capabilities).toMatchObject({ canStart: true, startUnavailableReason: null });
    }
  });
  it("says the same for one that went back to sleep after a failed start, and never to delete it", () => {
    const said = (state: string, errorCode: string, more: Record<string, unknown>) =>
      cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, state, errorCode, ...more })).error?.message;
    for (const code of ["worker_boot_timeout", "cloud_source_checkout_failed", "cloud_source_review_required", "cloud_environment_not_found", "mcp_limit",
      "member_access_revoked", "checkpoint_restore_failed", "unknown_code"]) {
      for (const rules of [{}, { wakesOnUseUntil: null }]) {
        const asleep = said("stopped", code, rules);
        expect(asleep).toBe(said("failed", code, { recoverable: true, ...rules }));
        expect(asleep).not.toMatch(/delete|new workspace|unavailable/i);
      }
    }
  });

  it("asks to wake it in every such sentence once the server runs the sleep rules", () => {
    const said = (errorCode: string, more: Record<string, unknown> = {}) =>
      cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, state: "failed", errorCode, recoverable: true, ...more })).error?.message;
    for (const code of ["execution_first_boot_failed", "checkpoint_restore_failed", "worker_boot_timeout", "mcp_limit", "member_access_revoked", "unknown_code"]) {
      const today = said(code)!;
      expect(today).toMatch(/\bstart it\b/i);
      expect(said(code, { wakesOnUseUntil: null })).toBe(today.replace("Start it", "Wake it").replace("start it", "wake it"));
    }
  });
  it("carries retention only from a server that runs it, each field dropped alone when malformed", () => {
    const parse = (fields: Record<string, unknown>) => CloudWorkspaceDocumentSchema.parse(cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, ...fields })));
    // An older server, or retention off: no keep, no retention at all.
    expect(parse({})).not.toHaveProperty("retention");
    expect(parse({ archiveReason: "inactive" })).not.toHaveProperty("retention");
    expect(parse({ keep: true }).retention).toEqual({ keep: true });
    const archived = { keep: false, archiveReason: "inactive", restores: "pushed", machineExpectedGoneAt: { at: "2026-12-06T00:00:00.000Z", estimate: true },
      backupRemovalAt: "2027-01-21T00:00:00.000Z" };
    expect(parse(archived).retention).toEqual(archived);
    expect(parse({ ...archived, archiveReason: "unknown_reason", restores: "some", machineExpectedGoneAt: { at: "soon" }, backupRemovalAt: 5 }).retention)
      .toEqual({ keep: false });
  });
});
