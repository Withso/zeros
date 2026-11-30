import { beforeEach, expect, it, vi } from "vitest";
import { watchCloudCreateOutcome } from "../cloud-create-outcome";
import type { DispatcherCreatePayload } from "../dispatcher-composer";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";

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
}));

vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: mocks.toast } }));
vi.mock("../../../features/agent/attachment-source-retention", () => ({ registerAttachmentSourceOwner: () => mocks.release }));
vi.mock("../../../features/agent/composer-live-drafts", () => ({ getLiveChatDraft: mocks.getLiveDraft }));
vi.mock("../../../features/agent/sessions-store", () => ({ useSessionsStore: { getState: () => ({ removeSession: mocks.removeSession }) } }));
vi.mock("../../../features/team/team-store", () => ({ getActiveCloudOrganizationIdSnapshot: () => target.organizationId, getOrganizationStoreGeneration: () => 1 }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  cloudCatalogGeneration: () => 1,
  cloudWorkspaceDocument: mocks.readDocument,
  manageCloudWorkspace: mocks.manage,
  subscribeCloudWorkspaces: () => () => {},
}));
vi.mock("../../../state/create-composer-drafts", () => ({
  createComposerDrafts: { subscribe: () => () => {}, get: mocks.getDraft, set: mocks.setDraft, flush: mocks.flush },
}));
vi.mock("../../../state/pending-workspaces", () => ({ clearWorkspaceSettling: vi.fn() }));
vi.mock("../../../state/workspace-store", () => ({
  selectActiveFolder: () => folder,
  useWorkspaceStore: { getState: () => ({
    activePage: "workspace",
    chats: [{ id: chatId, folder }],
    chatComposerDrafts: {},
    dispatch: mocks.dispatch,
  }) },
}));
vi.mock("../create-placement", () => ({ rememberCreatePlacement: vi.fn() }));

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
  mocks.readDocument.mockReturnValue({ status: "failed", error: { code: "repository_branch_not_found" } });
  mocks.getDraft.mockReturnValueOnce(originalRecord);
  mocks.setDraft.mockReturnValue({ revision: 2, draft: original });
  mocks.flush.mockReturnValue(true);
});

async function failCreate() {
  watchCloudCreateOutcome({ target, repository: "example/repository", chatId, payload });
  await Promise.resolve();
}

it("restores the latest chat edits before discarding the failed workspace", async () => {
  const edits = { ...original, text: "Edited while the workspace started" };
  mocks.getLiveDraft.mockReturnValue(edits);
  await failCreate();
  expect(mocks.setDraft).toHaveBeenCalledWith(payload.draft?.key, edits);
  expect(mocks.manage).toHaveBeenCalledWith(target, "delete");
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
