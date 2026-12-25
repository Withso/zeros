import path from "node:path";

import {
  DesignApi,
  type DesignDocumentRepository,
  type DesignWebDocumentInput,
  type DesignWebDocumentState,
} from "@zeros/design-web";

import {
  commitDesignWebDocumentState,
  designWebDocumentId,
  readDesignWebDocumentState,
} from "./document";
import { designDirectoryNameFor, withDesignDirectoryNameLease } from "./directory-registry";
import { withDesignWorkspaceMutation } from "./document-write-lock";
import { designPagesMigrationGeneration } from "./pages-migration";
import type { DesignDirectoryRename } from "./workspace-history";
import { currentDesignMovementGuard } from "./movement-guard";

const MAX_WORKSPACE_DESIGN_APIS = 8;
const workspaceApis = new Map<string, DesignApi>();
const apiLayouts = new WeakMap<DesignApi, { directory: string; generation: string | null }>();

function frameFromDocumentId(documentId: string): string {
  if (!documentId.startsWith("frame:")) {
    throw new Error(`Invalid web design document id: ${documentId}`);
  }
  const frame = documentId.slice("frame:".length);
  // document.ts owns the portable frame validator.
  if (designWebDocumentId(frame) !== documentId) {
    throw new Error(`Invalid web design document id: ${documentId}`);
  }
  return frame;
}

/** Engine-owned semantic repository backed by the workspace checkout. Drafts
 * are ordinary uncommitted Design files, written through the transaction
 * journal/CAS implementation in document.ts.
 * Optional agent helpers and visual edits use this store. In Design mode,
 * native provider tools also author the same checkout files directly. */
export class DesignDraftStore implements DesignDocumentRepository {
  constructor(
    private readonly workspacePath: string,
    private readonly options: {
      directory?: string;
      assertAuthorized?: () => void;
    } = {},
  ) {}

  private async withAuthority<T>(
    run: (root: string) => Promise<T>,
  ): Promise<T> {
    this.options.assertAuthorized?.();
    const invoke = (root: string) => this.options.directory
      ? withDesignDirectoryNameLease(root, this.options.directory, () => run(root))
      : run(root);
    const result = await invoke(this.workspacePath);
    this.options.assertAuthorized?.();
    return result;
  }

  exclusively<T>(run: () => Promise<T>): Promise<T> {
    return withDesignWorkspaceMutation(this.workspacePath, run);
  }

  async read(documentId: string): Promise<DesignWebDocumentInput> {
    const state = await this.withAuthority((root) =>
      readDesignWebDocumentState(root, frameFromDocumentId(documentId)),
    );
    return {
      documentId: state.documentId,
      entryFile: state.entryFile,
      files: state.files,
      manifest: state.manifest,
      frames: state.frames,
    };
  }

  async commit(input: {
    documentId: string;
    expectedRevision: string;
    state: DesignWebDocumentState;
  }): Promise<void> {
    await this.withAuthority((root) =>
      commitDesignWebDocumentState(
        root,
        frameFromDocumentId(input.documentId),
        input.expectedRevision,
        input.state,
        {
          assertAuthorized: this.options.assertAuthorized,
          movementGuard: currentDesignMovementGuard(
            root,
            frameFromDocumentId(input.documentId),
          ),
        },
      ),
    );
  }
}

export function getWorkspaceDesignApi(workspacePath: string): DesignApi {
  const key = path.resolve(workspacePath);
  const directory = designDirectoryNameFor(workspacePath);
  const generation = designPagesMigrationGeneration(key, directory);
  const retained = workspaceApis.get(key);
  const layout = retained && apiLayouts.get(retained);
  if (retained && layout?.directory === directory && layout.generation === generation) {
    workspaceApis.delete(key);
    workspaceApis.set(key, retained);
    return retained;
  }
  const api = new DesignApi(new DesignDraftStore(key), {
    // This instance is retained exclusively behind WorkspaceService's local,
    // workspace-id-resolved human Design surface. Scoped agent/transport
    // callers use their own fail-closed, capability-authorized API.
    authorization: { kind: "trusted-in-process" },
    maxSessions: 16,
    maxSessionBytes: 32 * 1024 * 1024,
  });
  apiLayouts.set(api, { directory, generation });
  workspaceApis.set(key, api);
  while (workspaceApis.size > MAX_WORKSPACE_DESIGN_APIS) {
    const oldest = workspaceApis.keys().next().value as string | undefined;
    if (!oldest) break;
    workspaceApis.delete(oldest);
  }
  return api;
}

export function designDocumentIdForFrame(frame: string): string {
  return designWebDocumentId(frame);
}

/** The held document sessions of a folder that got another name go on: they name frames, not the folder. */
export function renameWorkspaceDesignApi(workspacePath: string, rename: DesignDirectoryRename): void {
  const key = path.resolve(workspacePath);
  const api = workspaceApis.get(key);
  const layout = api && apiLayouts.get(api);
  if (layout?.directory === rename.from && layout.generation === rename.generation)
    apiLayouts.set(api!, { directory: rename.to, generation: designPagesMigrationGeneration(key, rename.to) });
}

export function forgetWorkspaceDesignApi(workspacePath: string): void {
  workspaceApis.delete(path.resolve(workspacePath));
}

export function forgetWorkspaceDesignApiFrames(
  workspacePath: string,
  frames: readonly string[],
  folder?: string,
): void {
  const api = workspaceApis.get(path.resolve(workspacePath));
  if (
    api &&
    apiLayouts.get(api)?.directory === designDirectoryNameFor(workspacePath)
  ) {
    api.forgetLocalSessions(
      frames.map(designDocumentIdForFrame),
      folder ? { prefix: `frame:${folder}/` } : undefined,
    );
  }
}

export function resetWorkspaceDesignApisForTests(): void {
  workspaceApis.clear();
}
