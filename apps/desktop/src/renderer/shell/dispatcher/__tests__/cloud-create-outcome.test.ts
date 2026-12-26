import { beforeEach, expect, it, vi } from "vitest";
import * as outcome from "../cloud-create-outcome";
import type { DispatcherCreatePayload } from "../dispatcher-composer";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { ControlPlaneError } from "../../../features/team/control-plane";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloudWorkspaceKey(target);
const chatId = cloudScopedId(target, "chat");

const mocks = vi.hoisted(() => ({
  getDraft: vi.fn(),
  setDraft: vi.fn(),
  flush: vi.fn(),
  release: vi.fn(),
  readDocument: vi.fn(),
  manage: vi.fn(async () => undefined),
  dispatch: vi.fn(),
  removeSession: vi.fn(),
  toast: vi.fn(),
  getLiveDraft: vi.fn(),
  setLiveDraft: vi.fn(),
  parkedTurns: {} as Record<string, Array<{ id: string; text: string; attachments: never[]; json?: object | null }>>,
  generation: vi.fn(),
  page: vi.fn(),
  activeFolder: vi.fn(),
  success: vi.fn(),
  subscribe: vi.fn(),
  section: vi.fn(),
  restoreSection: vi.fn(),
  forget: vi.fn(),
}));

vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: mocks.toast, success: mocks.success } }));
vi.mock("../../../features/agent/attachment-source-retention", () => ({ registerAttachmentSourceOwner: () => mocks.release }));
vi.mock("../../../features/agent/composer-live-drafts", () => ({ getLiveChatDraft: mocks.getLiveDraft, setLiveChatDraft: mocks.setLiveDraft }));
vi.mock("../../../features/agent/sessions-store", () => ({ useSessionsStore: { getState: () => ({ removeSession: mocks.removeSession }) } }));
vi.mock("../../../features/team/team-store", () => ({ getActiveCloudOrganizationIdSnapshot: () => target.organizationId, getOrganizationStoreGeneration: mocks.generation }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  cloudCatalogGeneration: () => 1,
  cloudWorkspaceDocument: mocks.readDocument,
  manageCloudWorkspace: mocks.manage,
  subscribeCloudWorkspaces: mocks.subscribe,
}));
vi.mock("../../../state/create-composer-drafts", () => ({
  createComposerDrafts: { subscribe: () => () => {}, get: mocks.getDraft, set: mocks.setDraft, flush: mocks.flush },
  pendingCreateComposerDraftKey: () => null,
}));
vi.mock("../../../state/pending-workspaces", () => ({ clearWorkspaceSettling: vi.fn() }));
vi.mock("../../../state/workspace-store", () => ({
  selectActiveFolder: mocks.activeFolder,
  useWorkspaceStore: { getState: () => ({
    activePage: mocks.page(),
    navigationVersion: mocks.page() === "create" ? 1 : 0,
    chats: [{ id: chatId, folder }],
    chatComposerDrafts: {},
    parkedTurns: mocks.parkedTurns,
    dispatch: mocks.dispatch,
  }) },
}));
vi.mock("../../../state/sidebar-sections", () => ({ forgetSectionWorkspaces: mocks.forget }));
vi.mock("../create-placement", () => ({ rememberCreatePlacement: vi.fn() }));
vi.mock("../create-section", () => ({ openCreateSection: mocks.section, restoreCreateSection: mocks.restoreSection }));

const original = { text: "Original prompt", attachments: [] };
const originalRecord = { revision: 1, draft: original };
const payload: DispatcherCreatePayload = {
  draft: { key: "exact-create-key", revision: 1 },
  selection: { agentId: "claude", agentName: "Claude Code", model: "claude-haiku-4-5" },
  effort: "low",
  fast: false,
  permissionMode: "auto",
  lastModeId: null,
  additionalDirectories: [],
  serialized: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  for (const key of Object.keys(mocks.parkedTurns)) delete mocks.parkedTurns[key];
  mocks.generation.mockReturnValue(1);
  mocks.page.mockReturnValue("workspace");
  mocks.activeFolder.mockReturnValue(folder);
  mocks.subscribe.mockReturnValue(() => {});
  mocks.readDocument.mockReturnValue({ status: "failed", error: { code: "repository_branch_not_found" } });
  mocks.getDraft.mockReturnValueOnce(originalRecord);
  mocks.setDraft.mockReturnValue({ revision: 2, draft: original });
  mocks.flush.mockReturnValue(true);
});

async function failCreate() {
  outcome.watchCloudCreateOutcome({ target, repository: "example/repository", chatId, payload });
  await Promise.resolve();
}

const acknowledge = () => {
  mocks.page.mockReturnValue("create");
  mocks.getDraft.mockReturnValue({ revision: 2, draft: original });
  const recovered = outcome.getCloudCreateRecovery(payload.draft!.key);
  expect(recovered?.revision).toBe(2);
  recovered?.confirmVisible();
};

it("restores and then clears live chat edits when the initial receipt has already failed", async () => {
  const edits = { ...original, text: "Edited while the workspace started" };
  mocks.getLiveDraft.mockReturnValue(edits);
  await failCreate();
  expect(mocks.setDraft).toHaveBeenCalledWith(payload.draft?.key, edits);
  expect(mocks.manage).not.toHaveBeenCalled();
  acknowledge();
  expect(mocks.manage).toHaveBeenCalledWith(target, "delete");
  expect(mocks.setLiveDraft).toHaveBeenCalledWith(chatId, null);
});

it("restores the parked rows in order, then what was typed after them, when the workspace fails", async () => {
  const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  mocks.parkedTurns[chatId] = [
    { id: "a", text: "Original prompt", attachments: [], json: { type: "doc", content: [paragraph("Original prompt")] } },
    { id: "b", text: "Second message", attachments: [], json: { type: "doc", content: [paragraph("Second message")] } },
  ];
  mocks.getLiveDraft.mockReturnValue({ text: "Also check the retry path", attachments: [], json: { type: "doc", content: [paragraph("Also check the retry path")] } });
  await failCreate();
  expect(mocks.setDraft).toHaveBeenCalledWith(payload.draft?.key, {
    text: "Original prompt\n\nSecond message\n\nAlso check the retry path",
    attachments: [],
    json: { type: "doc", content: [paragraph("Original prompt"), { type: "paragraph" }, paragraph("Second message"), { type: "paragraph" },
      paragraph("Also check the retry path")] },
  });
});

it("restores the draft typed in a prepared default chat after a prompt-free Create", async () => {
  const edits = { ...original, text: "Typed in the prepared chat" };
  const key = "empty-create";
  mocks.getDraft.mockReset();
  mocks.getLiveDraft.mockReturnValue(edits);
  outcome.watchCloudCreateOutcome({ target, repository: "example/repository", chatId, emptyDraftKey: key });
  await Promise.resolve();
  expect(mocks.setDraft).toHaveBeenCalledWith(key, edits);
  expect(mocks.manage).not.toHaveBeenCalled();
  mocks.page.mockReturnValue("create");
  mocks.getDraft.mockReturnValue({ revision: 2, draft: edits });
  outcome.getCloudCreateRecovery(key)?.confirmVisible();
  expect(mocks.manage).toHaveBeenCalledWith(target, "delete");
});

it("opens Create again with the section it was given", async () => {
  outcome.watchCloudCreateOutcome({ target, repository: "example/repository", chatId, payload, sectionId: "own-week" });
  await Promise.resolve();
  expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "OPEN_CREATE_PAGE" }));
  // The section comes with the prompt.
  expect(mocks.restoreSection).toHaveBeenCalledExactlyOnceWith(payload.draft?.key, "own-week");
  expect(mocks.section).toHaveBeenCalledExactlyOnceWith();
  // Without a prompt the page opens with it, and the workspace leaves its section.
  mocks.section.mockClear();
  mocks.forget.mockClear();
  outcome.watchCloudCreateOutcome({ target, repository: "example/repository", sectionId: "own-week" });
  await Promise.resolve();
  expect(mocks.section).toHaveBeenCalledExactlyOnceWith("own-week");
  expect(mocks.forget).toHaveBeenCalledExactlyOnceWith([folder]);
});

it("gives the section back with the prompt to a Create that is on screen already", async () => {
  mocks.page.mockReturnValue("create");
  outcome.watchCloudCreateOutcome({ target, repository: "example/repository", chatId, payload, sectionId: "own-week" });
  await Promise.resolve();
  expect(mocks.restoreSection).toHaveBeenCalledExactlyOnceWith(payload.draft?.key, "own-week");
  expect(mocks.section).not.toHaveBeenCalled();
});

it("saves the original project's draft and removes only its failed workspace while a different project is showing", async () => {
  mocks.page.mockReturnValue("create");
  const unregister = outcome.registerVisibleCreateDraft("different-project-key");
  try {
    await failCreate();
  } finally {
    unregister();
  }
  expect(mocks.setDraft).toHaveBeenCalledWith(payload.draft?.key, original);
  expect(mocks.flush).toHaveBeenCalledOnce();
  expect(mocks.manage).toHaveBeenCalledWith(target, "delete");
  expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "PRUNE_CLOUD_WORKSPACES", folders: [folder] });
});

it("points to the prepared chat if an empty-prompt Create cannot restore its edits", async () => {
  const edits = { ...original, text: "Typed in the prepared chat" };
  mocks.getLiveDraft.mockReturnValue(edits);
  mocks.getDraft.mockReturnValue({ revision: 2, draft: original });
  outcome.watchCloudCreateOutcome({ target, repository: "example/repository", chatId, emptyDraftKey: "empty-create" });
  await Promise.resolve();
  expect(mocks.manage).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    description: "Your edits are still in the failed chat.",
    action: expect.objectContaining({ label: "Open failed chat" }),
  }));
});

it("lets an already mounted Create composer reload the recovered revision before removing the workspace", async () => {
  mocks.page.mockReturnValue("create");
  const restored = vi.fn();
  const unsubscribe = outcome.subscribeCloudCreateRecovery(restored);
  try {
    await failCreate();
    expect(restored).toHaveBeenCalledOnce();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.manage).not.toHaveBeenCalled();
    acknowledge();
    expect(mocks.manage).toHaveBeenCalledWith(target, "delete");
  } finally { unsubscribe(); }
});

it("keeps the second failed chat when overlapping creates restore to the same key", async () => {
  mocks.page.mockReturnValue("create");
  const firstDraft = { revision: 3, draft: original };
  const secondTarget = { ...target, workspaceId: "33333333-3333-4333-8333-333333333333" };
  const secondId = cloudScopedId(secondTarget, "chat");
  mocks.getDraft.mockReset()
    .mockReturnValueOnce(originalRecord)
    .mockReturnValueOnce({ revision: 2, draft: { ...original, text: "Second prompt" } });
  mocks.setDraft.mockImplementation(() => {
    mocks.getDraft.mockReturnValue(firstDraft);
    return firstDraft;
  });
  mocks.readDocument.mockReturnValue({ status: "failed" });
  const request = { repository: "example/repository", payload };
  outcome.watchCloudCreateOutcome({ ...request, target, chatId });
  outcome.watchCloudCreateOutcome({ ...request, target: secondTarget, chatId: secondId,
    payload: { ...payload, draft: { key: payload.draft!.key, revision: 2 } } });
  await Promise.resolve();
  expect(mocks.setDraft).toHaveBeenCalledOnce();
  expect(mocks.manage).not.toHaveBeenCalled();
  outcome.getCloudCreateRecovery(payload.draft!.key)?.confirmVisible();
  expect(mocks.manage).toHaveBeenCalledExactlyOnceWith(target, "delete");
  expect(mocks.toast).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    action: expect.objectContaining({ label: "Open failed chat" }),
  }));
});

it("does not restore or delete after the account generation changes", async () => {
  mocks.generation.mockReturnValueOnce(1).mockReturnValue(2);
  await failCreate();
  expect(mocks.setDraft).not.toHaveBeenCalled();
  expect(mocks.manage).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledOnce();
});

it("keeps the chat if the draft revision changes before Create acknowledges it", async () => {
  mocks.page.mockReturnValue("create");
  await failCreate();
  mocks.getDraft.mockReturnValue({ revision: 2, draft: original });
  const recovery = outcome.getCloudCreateRecovery(payload.draft!.key);
  expect(recovery).toBeDefined();
  mocks.getDraft.mockReturnValue({ revision: 3, draft: { ...original, text: "Newer edits" } });
  recovery?.confirmVisible();
  expect(mocks.manage).not.toHaveBeenCalled();
});

it.each([
  [409, "repository_empty", true],
  [404, "repository_branch_not_found", true],
  [409, "idempotency_conflict", false],
  [429, "rate_limited", false],
  [503, "repository_empty", false],
])("rotates retry keys only for rejected input (%s %s)", (status, code, rotates) => {
  expect(outcome.rejectedCloudCreateInput(new ControlPlaneError(status, code, ""))).toBe(rotates);
});

it("keeps monitoring a provisioning receipt and releases its snapshot on success", async () => {
  mocks.readDocument.mockReturnValue({ status: "provisioning" });
  outcome.watchCloudCreateOutcome({ target, repository: "example/repository", backgroundOrganization: "Fixture Org" });
  await Promise.resolve();
  expect(mocks.release).not.toHaveBeenCalled();
  expect(mocks.success).not.toHaveBeenCalled();
  mocks.readDocument.mockReturnValue({ status: "ready" });
  const [onCatalogChange] = mocks.subscribe.mock.calls[0];
  onCatalogChange();
  expect(mocks.success).toHaveBeenCalledWith("Cloud workspace created in Fixture Org", expect.anything());
  expect(mocks.release).toHaveBeenCalledOnce();
  mocks.readDocument.mockReturnValue({ status: "failed" });
  onCatalogChange();
  expect(mocks.setDraft).not.toHaveBeenCalled();
  expect(mocks.manage).not.toHaveBeenCalled();
});

it("keeps the old chat and the newer Create draft when both contain different work", async () => {
  mocks.getDraft.mockReturnValue({ revision: 2, draft: { ...original, text: "Another prompt" } });
  await failCreate();
  expect(mocks.setDraft).not.toHaveBeenCalled();
  expect(mocks.removeSession).not.toHaveBeenCalled();
  expect(mocks.manage).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledOnce();
});

it("keeps the chat when the recovered draft cannot be saved", async () => {
  mocks.flush.mockReturnValue(false);
  await failCreate();
  expect(mocks.removeSession).not.toHaveBeenCalled();
  expect(mocks.manage).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledOnce();
});

it("leaves a restartable workspace and its chat available after a missed ready state", async () => {
  mocks.readDocument.mockReturnValue({ status: "failed", error: { code: "worker_boot_timeout" },
    capabilities: { canStart: true, recoverable: true } });
  await failCreate();
  expect(mocks.setDraft).not.toHaveBeenCalled();
  expect(mocks.removeSession).not.toHaveBeenCalled();
  expect(mocks.manage).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledOnce();
});
