// A person's file links: Zeros copies files between two of their own Cloud workspaces while both run.
import { FILE_LINK_STATUS_FEATURE, FileLinkStatusListSchema, FileLinkStatusSchema, type FileLinkRepository, type FileLinkStatus } from "@zeros/protocol/cloud-v2-file-links";
import { z } from "zod";
import { ControlPlaneError } from "../features/team/control-plane";
import { cloudAccountRequest } from "./cloud-workspaces";

export type { FileLinkStatus };
export interface FileLinkEnd { workspaceId: string; repository?: FileLinkRepository }
export interface FileLinkContents { paths?: string[]; folders?: string[] }

const ROOT = "/v1/cloud-v2/file-links", options = { clientFeatures: [FILE_LINK_STATUS_FEATURE] };
const at = (id: string, action = "") => `${ROOT}/${z.uuid().parse(id)}${action}`;
const send = (path: string, body: unknown) => cloudAccountRequest(path, FileLinkStatusSchema, { body, idempotencyKey: crypto.randomUUID() }, options);

/** Null: Zeros has no file links here. */
export const listFileLinks = (): Promise<readonly FileLinkStatus[] | null> => cloudAccountRequest(ROOT, FileLinkStatusListSchema, undefined, options)
  .then(reply => reply.links, error => { if (error instanceof ControlPlaneError && error.status === 404) return null; throw error; });
export const createFileLink = (source: FileLinkEnd, destination: FileLinkEnd, { paths = [], folders = [] }: FileLinkContents) =>
  send(ROOT, { source, destination, ...(paths.length ? { paths } : {}), ...(folders.length ? { folders } : {}) });
export const addToFileLink = (id: string, { paths = [], folders = [] }: FileLinkContents) =>
  send(at(id, "/paths"), { ...(paths.length ? { add: paths } : {}), ...(folders.length ? { addFolders: folders } : {}) });
export const takeFromFileLink = (id: string, { paths = [], folders = [] }: FileLinkContents) =>
  send(at(id, "/paths"), { ...(paths.length ? { remove: paths } : {}), ...(folders.length ? { removeFolders: folders } : {}) });
export const pauseFileLink = (id: string) => send(at(id, "/pause"), {});
export const resumeFileLink = (id: string) => send(at(id, "/resume"), {});
/** The files stay. */
export async function removeFileLink(id: string): Promise<void> {
  await cloudAccountRequest(at(id), z.unknown(), { body: {}, idempotencyKey: crypto.randomUUID(), method: "DELETE" })
    .catch(error => { if (!(error instanceof ControlPlaneError && error.status === 404)) throw error; });
}
