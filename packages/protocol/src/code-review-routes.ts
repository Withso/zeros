import {
  codeReviewCreateInputSchema, codeReviewListInputSchema,
  codeReviewReplyInputSchema, codeReviewSetResolvedInputSchema, codeReviewDeleteCommentInputSchema,
  type CodeReviewActor, type CodeReviewOperation, type CodeReviewThread,
} from "./code-review-contract";
import type { CodeReviewStoreCore } from "./code-review-store";
import { CodeReviewError, parseCodeReviewInput } from "./code-review-errors";
import type { CodeReviewPathPolicy } from "./code-review-paths";

export interface CodeReviewRouteHost {
  resolveReadCwd(workspaceId: string, remote: boolean): string;
  ownerRoots(): readonly string[];
}
export interface CodeReviewCoreRouteOptions extends CodeReviewPathPolicy {
  author(): CodeReviewActor;
  viewer: boolean;
  localViewer?(): CodeReviewActor | undefined;
  assertPath(root: string, relative: string, policy: CodeReviewPathPolicy, creating?: boolean): void;
}

export function handleCodeReviewRouteCore(
  host: CodeReviewRouteHost, operation: CodeReviewOperation, payload: unknown,
  options: CodeReviewCoreRouteOptions, store: CodeReviewStoreCore,
): unknown {
  // Snapshot the owner roots at most once so filtering threads never queries the registry per path.
  let ownerRoots: readonly string[] | undefined;
  const pathPolicy = { ...options, ownerRoots: () => ownerRoots ??= host.ownerRoots() };
  const rootFor = (workspaceId: string) => host.resolveReadCwd(workspaceId, options.remote === true);
  const author = options.author;
  const assertCodeReviewPath = options.assertPath;
  // Shipped clients validate responses strictly. Only clients that request
  // the deletion-aware shape receive the new pagination and viewer fields.
  const { deletionAware, ...params } = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown> : {};
  const raw = deletionAware === true ? params : payload;
  const present = (thread: CodeReviewThread): CodeReviewThread => {
    if (deletionAware === true || thread.deletionVersion === undefined) return thread;
    const { deletionVersion: _deletionVersion, ...legacy } = thread;
    return { ...legacy, comments: thread.comments.map(({ position: _position, ...comment }) => comment) };
  };
  switch (operation) {
    case "codeReview.list": {
      const input = parseCodeReviewInput(codeReviewListInputSchema, raw);
      const root = rootFor(input.workspaceId);
      if (input.path) assertCodeReviewPath(root, input.path, pathPolicy);
      const result = store.list(input);
      const readablePaths = new Map<string, boolean>();
      const viewer = options.viewer ? author() : undefined;
      const localViewer = deletionAware === true ? options.localViewer?.() : undefined;
      return { ...result, ...(viewer ? { viewerActorId: viewer.id } : {}),
        ...(localViewer ? { localViewerActorId: localViewer.id } : {}), threads: result.threads.filter((thread) => {
        const known = readablePaths.get(thread.anchor.path);
        if (known !== undefined) return known;
        try { assertCodeReviewPath(root, thread.anchor.path, pathPolicy); readablePaths.set(thread.anchor.path, true); return true; }
        catch (error) {
          if (error instanceof CodeReviewError && error.code === "CODE_REVIEW_PATH_DENIED") { readablePaths.set(thread.anchor.path, false); return false; }
          throw error;
        }
      }).map(present) };
    }
    case "codeReview.create": {
      const input = parseCodeReviewInput(codeReviewCreateInputSchema, raw);
      assertCodeReviewPath(rootFor(input.workspaceId), input.anchor.path, pathPolicy, true);
      return present(store.create(input, author()));
    }
    case "codeReview.reply": {
      const input = parseCodeReviewInput(codeReviewReplyInputSchema, raw);
      const root = rootFor(input.workspaceId);
      const thread = store.get(input.workspaceId, input.threadId);
      assertCodeReviewPath(root, thread.anchor.path, pathPolicy);
      return present(store.reply(input, author()));
    }
    case "codeReview.setResolved": {
      const input = parseCodeReviewInput(codeReviewSetResolvedInputSchema, raw);
      const root = rootFor(input.workspaceId);
      const thread = store.get(input.workspaceId, input.threadId);
      assertCodeReviewPath(root, thread.anchor.path, pathPolicy);
      return present(store.setResolved(input, author()));
    }
    case "codeReview.deleteComment": {
      const input = parseCodeReviewInput(codeReviewDeleteCommentInputSchema, raw);
      const root = rootFor(input.workspaceId);
      const path = store.getPath(input.workspaceId, input.threadId);
      assertCodeReviewPath(root, path, pathPolicy);
      return store.deleteComment(input, author(), options.localViewer?.());
    }
  }
}
