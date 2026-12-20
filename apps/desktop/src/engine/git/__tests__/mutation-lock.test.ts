import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { withWorkspaceGitMutation, withWorkspaceMutation } from "../mutation-lock";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("workspace Git mutation lane", () => {
  it("rejects an already cancelled admission without running its mutation", async () => {
    const controller = new AbortController();
    controller.abort();
    const mutation = vi.fn(async () => undefined);
    await expect(withWorkspaceMutation("/workspace/cancelled", mutation, {
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(mutation).not.toHaveBeenCalled();
  });

  it("cancels a queued admission while preserving the active owner's lane", async () => {
    const entered = deferred();
    const release = deferred();
    const first = withWorkspaceGitMutation("/workspace/cancel-queued", async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const controller = new AbortController();
    const observed = vi.spyOn(controller.signal, "addEventListener");
    const cancelledMutation = vi.fn(async () => undefined);
    let cancelled = false;
    const waiting = withWorkspaceMutation("/workspace/cancel-queued", cancelledMutation, {
      signal: controller.signal,
    }).then(() => undefined, (error: unknown) => { cancelled = true; return error; });
    let successor: Promise<unknown> | undefined;
    try {
      // Admission must actually be queued before cancellation, rather than
      // merely cancelled during path resolution.
      await vi.waitFor(() => expect(observed).toHaveBeenCalled());
      controller.abort();
      await vi.waitFor(() => expect(cancelled).toBe(true));
      expect(await waiting).toMatchObject({ name: "AbortError" });
      expect(cancelledMutation).not.toHaveBeenCalled();

      const successorController = new AbortController();
      const successorObserved = vi.spyOn(successorController.signal, "addEventListener");
      const successorMutation = vi.fn(async () => undefined);
      successor = withWorkspaceMutation("/workspace/cancel-queued", successorMutation, {
        signal: successorController.signal,
      });
      await vi.waitFor(() => expect(successorObserved).toHaveBeenCalled());
      expect(successorMutation).not.toHaveBeenCalled();
      release.resolve();
      await Promise.all([first, successor]);
      expect(successorMutation).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await Promise.all([first, waiting, successor]);
      observed.mockRestore();
    }
    expect(cancelledMutation).not.toHaveBeenCalled();
  });

  it("joins an admitted mutation after its admission signal is cancelled", async () => {
    const entered = deferred();
    const release = deferred();
    const controller = new AbortController();
    const mutation = withWorkspaceMutation("/workspace/cancel-active", async () => {
      entered.resolve();
      await release.promise;
      return "completed";
    }, { signal: controller.signal });
    await entered.promise;
    controller.abort();
    release.resolve();
    await expect(mutation).resolves.toBe("completed");
  });

  it("never enters a mutation with an aborted signal at the admission handoff", async () => {
    const controller = new AbortController();
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    const handoff = vi.spyOn(controller.signal, "removeEventListener").mockImplementation((...args) => {
      remove(...args);
      controller.abort();
    });
    try {
      const outcome = await withWorkspaceMutation("/workspace/cancel-handoff", async () =>
        controller.signal.aborted ? "entered-aborted" : "entered-active",
      { signal: controller.signal }).catch((error: unknown) => {
        expect(error).toMatchObject({ name: "AbortError" });
        return "cancelled";
      });
      expect(controller.signal.aborted).toBe(true);
      expect(["entered-active", "cancelled"]).toContain(outcome);
    } finally {
      handoff.mockRestore();
    }
  });

  it("runs same-worktree index and history mutations in submission order", async () => {
    const firstEntered = deferred();
    const releaseFirst = deferred();
    const second = vi.fn(async () => "second");

    const firstResult = withWorkspaceGitMutation("/workspace/a", async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
      return "first";
    });
    await firstEntered.promise;
    const secondResult = withWorkspaceGitMutation("/workspace/a", second);
    await Promise.resolve();
    expect(second).not.toHaveBeenCalled();

    releaseFirst.resolve();
    await expect(firstResult).resolves.toBe("first");
    await expect(secondResult).resolves.toBe("second");
  });

  it("does not serialize independent worktrees", async () => {
    const releaseFirst = deferred();
    const second = vi.fn(async () => "second");
    const firstResult = withWorkspaceGitMutation("/workspace/a", async () => {
      await releaseFirst.promise;
      return "first";
    });
    const secondResult = withWorkspaceGitMutation("/workspace/b", second);

    await expect(secondResult).resolves.toBe("second");
    expect(second).toHaveBeenCalledOnce();
    releaseFirst.resolve();
    await expect(firstResult).resolves.toBe("first");
  });

  it("releases the lane after a failed mutation", async () => {
    await expect(
      withWorkspaceGitMutation("/workspace/a", async () => {
        throw new Error("failed mutation");
      }),
    ).rejects.toThrow("failed mutation");
    await expect(
      withWorkspaceGitMutation("/workspace/a", async () => "recovered"),
    ).resolves.toBe("recovered");
  });

  it("allows an admitted mutation to re-enter the same worktree lane", async () => {
    const nested = vi.fn(async () => "nested");

    await expect(
      withWorkspaceGitMutation("/workspace/reentrant", () =>
        withWorkspaceGitMutation("/workspace/reentrant", nested),
      ),
    ).resolves.toBe("nested");
    expect(nested).toHaveBeenCalledOnce();
  });

  it("serializes Git ref mutations across linked worktrees of one repository", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "zeros-repo-mutation-lane-"));
    const commonGitDir = path.join(root, "repo", ".git");
    const firstWorktree = path.join(root, "first");
    const secondWorktree = path.join(root, "second");
    const firstGitDir = path.join(commonGitDir, "worktrees", "first");
    const secondGitDir = path.join(commonGitDir, "worktrees", "second");
    await Promise.all([
      mkdir(firstGitDir, { recursive: true }),
      mkdir(secondGitDir, { recursive: true }),
      mkdir(firstWorktree, { recursive: true }),
      mkdir(secondWorktree, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(firstWorktree, ".git"), `gitdir: ${firstGitDir}\n`),
      writeFile(
        path.join(secondWorktree, ".git"),
        `gitdir: ${secondGitDir}\n`,
      ),
      writeFile(path.join(firstGitDir, "commondir"), "../..\n"),
      writeFile(path.join(secondGitDir, "commondir"), "../..\n"),
    ]);

    const entered = deferred();
    const release = deferred();
    const first = withWorkspaceGitMutation(firstWorktree, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const secondMutation = vi.fn(async () => undefined);
    const second = withWorkspaceGitMutation(secondWorktree, secondMutation);

    try {
      const state = await Promise.race([
        second.then(() => "ran" as const),
        new Promise<"blocked">((resolve) =>
          setTimeout(() => resolve("blocked"), 25),
        ),
      ]);
      expect(state).toBe("blocked");
      expect(secondMutation).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([first, second]);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets worktree-scoped mutations in a linked worktree skip the repository lane", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "zeros-repo-worktree-scope-"));
    const commonGitDir = path.join(root, "repo", ".git");
    const firstWorktree = path.join(root, "first");
    const secondWorktree = path.join(root, "second");
    const firstGitDir = path.join(commonGitDir, "worktrees", "first");
    const secondGitDir = path.join(commonGitDir, "worktrees", "second");
    await Promise.all([
      mkdir(firstGitDir, { recursive: true }),
      mkdir(secondGitDir, { recursive: true }),
      mkdir(firstWorktree, { recursive: true }),
      mkdir(secondWorktree, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(firstWorktree, ".git"), `gitdir: ${firstGitDir}\n`),
      writeFile(path.join(secondWorktree, ".git"), `gitdir: ${secondGitDir}\n`),
      writeFile(path.join(firstGitDir, "commondir"), "../..\n"),
      writeFile(path.join(secondGitDir, "commondir"), "../..\n"),
    ]);

    const entered = deferred();
    const release = deferred();
    const push = withWorkspaceGitMutation(firstWorktree, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const stageMutation = vi.fn(async () => "staged");
    const commitMutation = vi.fn(async () => undefined);
    const stage = withWorkspaceGitMutation(secondWorktree, stageMutation, {
      scope: "worktree",
    });

    try {
      const staged = await Promise.race([
        stage,
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
      ]);
      expect(staged).toBe("staged");
      const commit = withWorkspaceGitMutation(secondWorktree, commitMutation);
      const state = await Promise.race([
        commit.then(() => "ran" as const),
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 25)),
      ]);
      expect(state).toBe("blocked");
      expect(commitMutation).not.toHaveBeenCalled();
      release.resolve();
      await commit;
      expect(commitMutation).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await Promise.allSettled([push, stage]);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects cross-worktree nested mutation instead of deadlocking behind repository ownership", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "zeros-repo-nested-lane-"));
    const commonGitDir = path.join(root, "repo", ".git");
    const firstWorktree = path.join(root, "first");
    const secondWorktree = path.join(root, "second");
    const firstGitDir = path.join(commonGitDir, "worktrees", "first");
    const secondGitDir = path.join(commonGitDir, "worktrees", "second");
    await Promise.all([
      mkdir(firstGitDir, { recursive: true }),
      mkdir(secondGitDir, { recursive: true }),
      mkdir(firstWorktree, { recursive: true }),
      mkdir(secondWorktree, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(firstWorktree, ".git"), `gitdir: ${firstGitDir}\n`),
      writeFile(path.join(secondWorktree, ".git"), `gitdir: ${secondGitDir}\n`),
      writeFile(path.join(firstGitDir, "commondir"), "../..\n"),
      writeFile(path.join(secondGitDir, "commondir"), "../..\n"),
    ]);

    const firstEntered = deferred();
    const attemptNested = deferred();
    const first = withWorkspaceGitMutation(firstWorktree, async () => {
      firstEntered.resolve();
      await attemptNested.promise;
      return withWorkspaceGitMutation(secondWorktree, async () => undefined);
    });
    await firstEntered.promise;
    const second = withWorkspaceGitMutation(
      secondWorktree,
      async () => undefined,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    attemptNested.resolve();

    try {
      // Resolving both worktree identities performs filesystem I/O. Assert the
      // rejection itself; Vitest's timeout still detects an actual deadlock.
      await expect(first).rejects.toThrow(/nested.*different worktree/i);
      await second;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
