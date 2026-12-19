import type { Workspace } from "../git/types";
import { previewDesignDirectoryForEnter } from "./directory";
import {
  designDirectoryNameFor,
  primeDesignDirectoryName,
  withDesignDirectoryNameLease,
} from "./directory-registry";
import { initializeDesignDocument } from "./document";
import { recoverWorkspaceDesignMetadata } from "./metadata";
import {
  rememberRecognizedDesignDirectories,
  stickyRecognizedDesignDirectories,
} from "./recognition-store";

/** Ensure the Design foundation exists without touching Git history or index.
 * The returned paths are repository-relative files created by this call.
 * Existing authored files are never overwritten. */
export async function ensureDesignDocumentInitialized(
  workspacePath: string,
  designDir: string = designDirectoryNameFor(workspacePath),
): Promise<{ created: string[] }> {
  primeDesignDirectoryName(workspacePath, designDir);
  return initializeDesignDocument(workspacePath);
}

/** Explicit first-use action for the Design tab. The document belongs to the
 * checkout; preparing it never changes the conversation or legacy view mode. */
export async function initializeWorkspaceDesign<T>(
  workspace: Workspace,
  read: () => Promise<T>,
): Promise<T> {
  recoverWorkspaceDesignMetadata(workspace.path);
  const sticky = await stickyRecognizedDesignDirectories(workspace.path);
  const directory = await previewDesignDirectoryForEnter(workspace, {
    additionalRecognized: sticky,
  });
  return withDesignDirectoryNameLease(workspace.path, directory, async () => {
    await ensureDesignDocumentInitialized(workspace.path, directory);
    await rememberRecognizedDesignDirectories(workspace.path, [directory]);
    return read();
  });
}
