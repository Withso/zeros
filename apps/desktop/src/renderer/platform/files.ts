import { isNativeRuntime, nativeInvoke } from "./runtime";
import { fileMediaRangeSchema, type FileMediaDescriptor, type FileMediaRange, type FileMediaRangeResult } from "@zeros/protocol/file-media";
import { WorkspaceRuntimeClient } from "./bridge/workspace-runtime-client";
import { runtimeExecutionKey } from "./bridge/ws-client";
import { getActiveBridge } from "./bridge/active-bridge";
import {
  bridgeEncodedFileWrite,
  bridgeFileBlobRead,
  bridgeFileRead,
  bridgeFileWrite,
  bridgeLfsFileState,
  workspaceOp,
} from "./bridge/workspace-bridge";
import { resolveBridgeWorkspaceIdForCwd, resolveExactBridgeWorkspaceIdForCwd } from "./bridge/workspace-id-resolver";
import type { EncodedSave } from "@zeros/protocol/text-encoding";
import { isKnownProjectRoot } from "../state/projects-store";
import { isCloudWorkspace } from "./bridge/cloud-workspace-key";
import { refuseRemoteFile, refuseRemoteValues, routesToRemote } from "./bridge/cloud-runtime-wire";

export type ReadFileKind = "text" | "image" | "video" | "binary" | "too-large" | "error";

export interface ReadFileResult {
  kind: ReadFileKind;
  path: string;
  bytes: number;
  content?: string;
  /** Absent for UTF-8 text. `utf-8` when a UTF-8 file really holds a �, `unknown` when the content shows �
   * for what couldn't be read: such a file must not be saved. */
  encoding?: string;
  /** Present for image/video previews (bounded base64 data URL). */
  dataUrl?: string;
  /** Pending selected file only; never transported or persisted. */
  blob?: Blob;
  /** Source metadata for native range playback; the cache holds no media bytes. */
  media?: FileMediaDescriptor;
  error?: string;
  code?: "WORKSPACE_ROOT_UNAVAILABLE";
  /** The blob a read by blob id returned; an older runtime ignores the id and omits it. */
  blobId?: string;
  /** Prefer a read-only view for tagged Design files; older transports may omit the tag, but the backend still refuses the save. */
  designPath?: boolean;
}

export interface ReadImageThumbnailResult {
  kind: "image" | "too-large" | "error";
  path: string;
  /** Source bytes, not the size of the bounded preview. */
  bytes: number;
  width?: number;
  height?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  orientation?: number;
  /** True when this is already the original bounded source, not a preview. */
  fullResolution?: boolean;
  dataUrl?: string;
  error?: string;
}

export type WriteFileKind = "success" | "too-large" | "error";

export interface WriteFileResult {
  kind: WriteFileKind;
  path: string;
  /** Bytes written (0 on error). */
  bytes: number;
  error?: string;
  /** The first character the encoding of the file doesn't have. Nothing was written. */
  missingCharacter?: string;
}

function requireBridge(action: string) {
  const bridge = getActiveBridge();
  if (!bridge) {
    throw new Error(
      `Can't ${action}: not connected to the Zeros engine yet — try again in a moment.`,
    );
  }
  return bridge;
}

async function resolveBridgeFileTarget(
  cwd: string,
  action: string,
): Promise<{ bridge: ReturnType<typeof requireBridge>; workspaceId: string }> {
  const bridge = requireBridge(action);
  let workspaceId = cwd;
  try {
    workspaceId = (await resolveBridgeWorkspaceIdForCwd(bridge, cwd)) ?? cwd;
  } catch {
    // The engine can validate a registered primary checkout without a workspace row.
  }
  return { bridge, workspaceId };
}

/** Reject missing transport so callers retain their exact confirmed snapshot. */
export async function readWorkspaceFile(
  cwd: string,
  relPath: string,
  options?: { includeVideo?: boolean; streamMedia?: boolean; encoding?: string },
): Promise<ReadFileResult | null> {
  if (!cwd || !relPath) return null;
  const remote = routesToRemote(cwd, relPath);
  const encoding = remote ? undefined : options?.encoding;
  const readOverBridge = (bridge: ReturnType<typeof requireBridge>, workspaceId: string) =>
    encoding
      ? bridgeFileRead(bridge, workspaceId, relPath, options?.includeVideo, options?.streamMedia, encoding)
      : options?.streamMedia
      ? bridgeFileRead(bridge, workspaceId, relPath, options.includeVideo, true)
      : options?.includeVideo
      ? bridgeFileRead(bridge, workspaceId, relPath, true)
      : bridgeFileRead(bridge, workspaceId, relPath);
  const fromBridge = async (action: string) => {
    const { bridge, workspaceId } = await resolveBridgeFileTarget(cwd, action);
    const result = await readOverBridge(bridge, workspaceId);
    // An older worker shows � for a letter it couldn't read and doesn't say so.
    return isCloudWorkspace(cwd) && result?.kind === "text" && result.encoding === undefined && result.content?.includes("\ufffd")
      ? { ...result, encoding: "unknown" } : result;
  };
  // Registered primary checkouts use the engine's trusted-root path, not Electron's worktree allowlist.
  if (remote || isCloudWorkspace(cwd) || isKnownProjectRoot(cwd)) {
    return fromBridge("read the repository file");
  }
  if (!isNativeRuntime()) {
    return fromBridge("read the workspace file");
  }
  let native: ReadFileResult;
  try {
    native = await nativeInvoke<ReadFileResult>("read_file", {
      cwd,
      path: relPath,
      ...(options?.includeVideo ? { includeVideo: true } : {}),
      ...(options?.streamMedia ? { streamMedia: true } : {}),
      ...(encoding ? { encoding } : {}),
    });
  } catch {
    return fromBridge("read the workspace file");
  }
  if (native.kind !== "error" || native.code !== "WORKSPACE_ROOT_UNAVAILABLE") return native;
  // An adopted checkout can be registered with the engine outside Electron's roots.
  // Match the exact checkout so the relative path cannot be read under a different root.
  const bridge = getActiveBridge();
  if (!bridge || bridge.executionIdentity?.kind === "cloud") return native;
  const workspaceId = await resolveExactBridgeWorkspaceIdForCwd(bridge, cwd).catch(() => null);
  return workspaceId && getActiveBridge() === bridge ? readOverBridge(bridge, workspaceId) : native;
}

/** What a picture that can't be shown waits for. Asking once starts its download. Null in the cloud and on a connected
 * computer, where Zeros doesn't fetch Git LFS files. */
export async function workspaceLfsFileState(cwd: string, relPath: string, retry: boolean) {
  if (isCloudWorkspace(cwd) || routesToRemote(cwd, relPath)) return null;
  const bridge = requireBridge("get the file");
  const workspaceId = await resolveExactBridgeWorkspaceIdForCwd(bridge, cwd).catch(() => null);
  return bridgeLfsFileState(bridge, workspaceId ?? cwd, relPath, retry);
}

/** An image as Git stored it, by blob id. Always the workspace runtime (Local
 * engine or cloud worker): only it can read the repository's objects. */
export async function readWorkspaceBlobImage(cwd: string, relPath: string, blob: string): Promise<ReadFileResult> {
  refuseRemoteFile(cwd, relPath);
  const { bridge, workspaceId } = await resolveBridgeFileTarget(cwd, "read an image from Git");
  return bridgeFileBlobRead(bridge, workspaceId, relPath, blob);
}

/** Fence a media stream by its captured owner and runtime through every range read. */
export function createWorkspaceMediaReader(cwd: string): (input: FileMediaRange) => Promise<FileMediaRangeResult> {
  refuseRemoteValues(cwd);
  const bridge = getActiveBridge();
  const executionKey = () => bridge instanceof WorkspaceRuntimeClient
    ? bridge.workspaceExecutionKey(cwd) : bridge ? runtimeExecutionKey(bridge.executionIdentity) : "native";
  const captured = executionKey();
  const assertCurrent = () => {
    if (getActiveBridge() !== bridge || executionKey() !== captured) throw new Error("The preview workspace changed. Reopen this file.");
  };
  let workspace: Promise<string> | undefined;
  return async input => {
    const range = fileMediaRangeSchema.parse(input);
    refuseRemoteFile(cwd, range.path);
    assertCurrent();
    let result: FileMediaRangeResult;
    if (isNativeRuntime() && !isCloudWorkspace(cwd) && !isKnownProjectRoot(cwd)) {
      result = await nativeInvoke<FileMediaRangeResult>("read_file_range", { cwd, ...range });
    } else {
      if (!bridge) throw new Error("The workspace reader is unavailable");
      workspace ??= resolveBridgeWorkspaceIdForCwd(bridge, cwd).then(value => value ?? cwd);
      const workspaceId = await workspace;
      assertCurrent();
      result = await workspaceOp(bridge, "file.readRange", { workspaceId, ...range }, 25_000) as FileMediaRangeResult;
    }
    assertCurrent();
    return result;
  };
}

function fileReadAsThumbnail(
  result: ReadFileResult | null,
): ReadImageThumbnailResult | null {
  if (!result) return null;
  if (result.kind === "image") {
    return {
      kind: "image",
      path: result.path,
      bytes: result.bytes,
      dataUrl: result.dataUrl,
      fullResolution: true,
    };
  }
  if (result.kind === "too-large") {
    return {
      kind: "too-large",
      path: result.path,
      bytes: result.bytes,
      error: result.error ?? "image is too large to preview",
    };
  }
  return {
    kind: "error",
    path: result.path,
    bytes: result.bytes,
    error: result.error ?? "file could not be rendered as an image",
  };
}

/** Cloud and the rowless Local project root use the engine read's full-file cap; neither is in the native thumbnail allowlist. */
export async function readWorkspaceImageThumbnail(
  cwd: string,
  relPath: string,
  maxDimension: 64 | 128 | 256 | 512 | 1024 | 1536 = 256,
): Promise<ReadImageThumbnailResult | null> {
  if (!cwd || !relPath) return null;
  const remote = routesToRemote(cwd, relPath);
  if (remote || isCloudWorkspace(cwd) || isKnownProjectRoot(cwd)) {
    return fileReadAsThumbnail(await readWorkspaceFile(cwd, relPath));
  }
  if (!isNativeRuntime()) return null;
  let nativeResult: ReadImageThumbnailResult | null = null;
  let nativeError: unknown;
  try {
    nativeResult = await nativeInvoke<ReadImageThumbnailResult>(
      "read_image_thumbnail",
      {
        cwd,
        path: relPath,
        maxDimension,
      },
    );
    // Do not bypass a native size refusal by asking the engine for the whole image.
    if (nativeResult.kind === "image" || nativeResult.kind === "too-large") {
      return nativeResult;
    }
  } catch (error) {
    nativeError = error;
  }

  // If native cannot read a valid bridge-owned path, fall back to the graph's workspace authority and bounded file read.
  try {
    const { bridge, workspaceId } = await resolveBridgeFileTarget(
      cwd,
      "read the context image",
    );
    const bridged = fileReadAsThumbnail(
      await bridgeFileRead(bridge, workspaceId, relPath),
    );
    return bridged?.kind === "image" || bridged?.kind === "too-large"
      ? bridged
      : (nativeResult ?? bridged);
  } catch {
    if (nativeError) throw nativeError;
    return nativeResult;
  }
}

async function writeEncodedFile(cwd: string, relPath: string, save: EncodedSave): Promise<WriteFileResult | null> {
  const overBridge = async () => {
    const action = "write the workspace file";
    // As for any save, the bridge resolves a cloud folder once it has the repository list.
    const { bridge, workspaceId } = isCloudWorkspace(cwd) ? { bridge: requireBridge(action), workspaceId: cwd } : await resolveBridgeFileTarget(cwd, action);
    return bridgeEncodedFileWrite(bridge, workspaceId, relPath, save).catch((error: unknown): WriteFileResult => {
      // An older worker refuses such a save. That is an answer, so it isn't tried again and again.
      if ((error as { code?: unknown } | null)?.code === "VALIDATION_FAILED") return { kind: "error", path: relPath, bytes: 0 };
      throw error;
    });
  };
  if (isCloudWorkspace(cwd) || isKnownProjectRoot(cwd) || !isNativeRuntime()) return overBridge();
  try { return await nativeInvoke<WriteFileResult>("write_file", { cwd, path: relPath, ...save }); }
  catch { return overBridge(); }
}

/** Reject missing transport; a reached backend can return a structured refusal. */
export async function writeWorkspaceFile(
  cwd: string,
  relPath: string,
  content: string,
  options?: {
    /** The backend replaces the file only if it still holds this exact text; a changed file returns an error result. */
    expectedContent?: string;
    /** The encoding of the file, when it isn't UTF-8. It is saved in that encoding, over exactly `expectedContent`. */
    encoding?: string;
    /** Make a file in another encoding UTF-8. */
    convert?: boolean;
  },
): Promise<WriteFileResult | null> {
  if (!cwd || !relPath) return null;
  const expectedContent = options?.expectedContent;
  if (options?.encoding !== undefined && expectedContent !== undefined) {
    refuseRemoteFile(cwd, relPath);
    return writeEncodedFile(cwd, relPath, { encodedText: content, encoding: options.encoding, expectedContent, ...(options.convert ? { convert: true } : {}) });
  }
  if (expectedContent !== undefined && routesToRemote(cwd, relPath)) {
    return bridgeFileWrite(requireBridge("save the file"), cwd, relPath, content, expectedContent)
      .catch((error: unknown) => ({ kind: "error" as const, path: relPath, bytes: 0,
        error: error instanceof Error ? error.message : "The other computer didn’t confirm the save." }));
  }
  refuseRemoteFile(cwd, relPath);
  // Keep the original folder until the bridge has the repository list to resolve it.
  if (isCloudWorkspace(cwd)) return bridgeFileWrite(requireBridge("write the repository file"), cwd, relPath, content, expectedContent);
  if (isKnownProjectRoot(cwd)) {
    const { bridge, workspaceId } = await resolveBridgeFileTarget(
      cwd,
      "write the repository file",
    );
    return bridgeFileWrite(bridge, workspaceId, relPath, content, expectedContent);
  }
  if (!isNativeRuntime()) {
    const { bridge, workspaceId } = await resolveBridgeFileTarget(
      cwd,
      "write the workspace file",
    );
    return bridgeFileWrite(bridge, workspaceId, relPath, content, expectedContent);
  }
  try {
    return await nativeInvoke<WriteFileResult>("write_file", {
      cwd,
      path: relPath,
      content,
      ...(expectedContent !== undefined ? { expectedContent } : {}),
    });
  } catch {
    const { bridge, workspaceId } = await resolveBridgeFileTarget(
      cwd,
      "write the workspace file",
    );
    return bridgeFileWrite(bridge, workspaceId, relPath, content, expectedContent);
  }
}
