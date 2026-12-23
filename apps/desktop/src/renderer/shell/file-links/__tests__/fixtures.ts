import type { FileLinkStatus } from "../../../platform/file-links";
import { CloudWorkspaceDocumentSchema, type CloudWorkspaceDocument } from "../../../platform/cloud-workspace-contract";

export const me = "11111111-1111-4111-8111-111111111111", organization = "22222222-2222-4222-8222-222222222222";
export const id = (number: number) => `33333333-3333-4333-8333-${String(number).padStart(12, "0")}`;
export const workspace = (number: number, title: string | null, change: Partial<Record<keyof CloudWorkspaceDocument, unknown>> = {}): CloudWorkspaceDocument => CloudWorkspaceDocumentSchema.parse({
  id: id(number), organizationId: organization, teamId: organization, name: `w-${number}`, number, title, createdBy: me, ownerUserId: me, placement: "cloud", status: "ready",
  version: number, error: null, deletedAt: null, createdAt: "2026-12-20T10:00:00.000Z", updatedAt: "2026-12-20T10:00:00.000Z",
  capabilities: { fileLinks: 1, canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
  repository: { forge: "github.com", owner: "example", name: "app", revision: "main" },
  generation: { number: 1, architecture: "linux/amd64", resources: { cpuMillicores: 4000, memoryMiB: 8192, storageMiB: 32768 }, observedState: "running", lastObservedAt: null }, ...change });
export const fileLink = (number: number, from: number, to: number, change: Partial<FileLinkStatus> = {}): FileLinkStatus => ({
  id: `44444444-4444-4444-8444-${String(number).padStart(12, "0")}`, state: "active", waiting: null, waitingEnd: null, stop: null,
  source: { workspaceId: id(from), repository: null }, destination: { workspaceId: id(to), repository: null },
  files: [], folders: [{ path: "src/api", files: 3, pending: 0, reason: null }], skipped: [], lastPassAt: "2026-12-20T10:00:00.000Z", createdAt: "2026-12-20T09:00:00.000Z", ...change });
