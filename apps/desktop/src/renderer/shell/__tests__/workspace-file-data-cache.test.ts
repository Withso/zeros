import { beforeEach, describe, expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";

import { createWorkspaceMediaReader, readWorkspaceFile } from "@/renderer/platform/files";
import { gitBlame, gitDiff } from "@/renderer/platform/git";
import { turnDiff } from "@/renderer/platform/turns";
import { readSkillSource } from "@/renderer/platform/skill-source";
import {
  invalidateWorkspaceFileData,
  loadWorkspaceFileBlame,
  loadWorkspaceFileDiff,
  loadWorkspaceFileRead,
  peekWorkspaceFileBlame,
  peekWorkspaceFileDiff,
  peekWorkspaceFileRead,
  primeWorkspaceFileDiff,
  primeWorkspaceFileRead,
  prefetchWorkspaceFileDiff,
  resetWorkspaceFileDataCacheForTests,
} from "../workspace-file-data-cache";

vi.mock("@/renderer/platform/files", () => ({ readWorkspaceFile: vi.fn(), createWorkspaceMediaReader: vi.fn() }));
vi.mock("@/renderer/platform/git", () => ({ gitBlame: vi.fn(), gitDiff: vi.fn() }));
vi.mock("@/renderer/platform/turns", () => ({ turnDiff: vi.fn() }));
vi.mock("@/renderer/platform/skill-source", () => ({ readSkillSource: vi.fn() }));

const readFile = vi.mocked(readWorkspaceFile);
const diffFile = vi.mocked(gitDiff);
const blameFile = vi.mocked(gitBlame);
const diffTurn = vi.mocked(turnDiff);

function textResult(path: string, content: string) {
  return { kind: "text" as const, path, bytes: content.length, content };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("workspace file data cache", () => {
  it.each(["/personal", "/organization", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])("shares exact-key video reads without extra source copies in %s", async cwd => {
    const query = { cwd, path: "clip.mp4" };
    const value = { kind: "video" as const, path: query.path, bytes: 3, dataUrl: "data:video/mp4;base64,AAEC" };
    readFile.mockResolvedValue(value);
    const [first, second] = await Promise.all([loadWorkspaceFileRead(query), loadWorkspaceFileRead(query)]);
    expect(first).toBe(value); expect(second).toBe(value);
    expect(readFile).toHaveBeenCalledExactlyOnceWith(cwd, "clip.mp4", { includeVideo: true });
    expect(peekWorkspaceFileRead({ ...query, cwd: "/another-owner" })).toBeUndefined();
  });
  it("isolates library source reads from normal files, other providers and other workspaces", async () => {
    const source = { agentId: "claude" as const, path: "/library/review/SKILL.md", name: "review" };
    const query = { cwd: "/repo", path: source.path, skillSource: source };
    vi.mocked(readSkillSource).mockResolvedValueOnce(textResult(source.path, "source"));
    await loadWorkspaceFileRead(query);
    expect(readSkillSource).toHaveBeenCalledWith(query.cwd, source);
    expect(readFile).not.toHaveBeenCalled();
    expect(peekWorkspaceFileRead(query)?.content).toBe("source");
    expect(peekWorkspaceFileRead({ cwd: query.cwd, path: query.path })).toBeUndefined();
    expect(peekWorkspaceFileRead({ ...query, cwd: "/other" })).toBeUndefined();
    expect(peekWorkspaceFileRead({ ...query, skillSource: { ...source, agentId: "codex" } })).toBeUndefined();
  });
  it("keeps one oversized Local patch warm without evicting ordinary primed patches", async () => {
    const query = { workspaceId: "workspace", path: "generated.txt", fullContext: true };
    const small = { ...query, path: "normal.txt" };
    primeWorkspaceFileDiff(small, "small patch");
    const patch = "x".repeat(40_000_000);
    primeWorkspaceFileDiff(query, patch);
    expect(peekWorkspaceFileDiff(query) === patch).toBe(true);
    expect(await loadWorkspaceFileDiff(query, { maxAgeMs: 60_000 }) === patch).toBe(true);
    expect(diffFile).not.toHaveBeenCalled();
    expect(peekWorkspaceFileDiff(small)).toBe("small patch");
    primeWorkspaceFileDiff({ ...query, path: "newer.txt" }, "y".repeat(40_000_000));
    expect(peekWorkspaceFileDiff(query) === undefined).toBe(true);
    expect(peekWorkspaceFileDiff(small)).toBe("small patch");
  });

  it("bounds inactive Local text payloads while keeping recent files immediately available", async () => {
    const queries = Array.from({ length: 96 }, (_, index) => ({ cwd: "/repo", path: `file-${index}.txt` }));
    for (const [index, query] of queries.entries()) {
      primeWorkspaceFileRead(query, textResult(query.path, `${index}:` + "x".repeat(2_000_000 - 3)));
    }
    expect(peekWorkspaceFileRead(queries[0]!) === undefined).toBe(true);
    const recent = queries.at(-1)!;
    const cached = peekWorkspaceFileRead(recent);
    expect(cached?.content?.length).toBeGreaterThan(1_999_990);
    await expect(loadWorkspaceFileRead(recent, { maxAgeMs: 60_000 })).resolves.toBe(cached);
    expect(readFile).not.toHaveBeenCalled();
    const retained = queries.reduce((sum, query) => sum + (peekWorkspaceFileRead(query)?.content?.length ?? 0) * 2, 0);
    expect(retained).toBeLessThanOrEqual(128 * 1024 * 1024);
  });

  it.each([
    ["/repo", "image"],
    ["/repo", "video"],
    ["cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", "image"],
    ["cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", "video"],
  ] as const)("bounds retained %s %s payloads by encoded bytes rather than file count", (cwd, kind) => {
    const queries = Array.from({ length: 40 }, (_, index) => ({ cwd, path: `media-${index}.${kind === "image" ? "png" : "mp4"}` }));
    for (const query of queries) primeWorkspaceFileRead(query, {
      kind, path: query.path, bytes: 3_000_000,
      dataUrl: `data:${kind}/${kind === "image" ? "png" : "mp4"};base64,` + "x".repeat(4_000_000),
    });
    expect(peekWorkspaceFileRead(queries[0]!) === undefined).toBe(true);
    expect(peekWorkspaceFileRead(queries.at(-1)!)?.kind).toBe(kind);
    const retained = queries.reduce((sum, query) => sum + (peekWorkspaceFileRead(query)?.dataUrl?.length ?? 0) * 2, 0);
    expect(retained).toBeLessThanOrEqual(128 * 1024 * 1024);
  });

  it("bounds inactive Local patches without repeating a recent primed Git read", async () => {
    const queries = Array.from({ length: 80 }, (_, index) => ({ workspaceId: "workspace", path: `file-${index}.txt` }));
    for (const [index, query] of queries.entries()) primeWorkspaceFileDiff(query, `${index}:` + "x".repeat(1_000_000));
    expect(peekWorkspaceFileDiff(queries[0]!) === undefined).toBe(true);
    const recent = queries.at(-1)!;
    const cached = peekWorkspaceFileDiff(recent);
    await expect(loadWorkspaceFileDiff(recent, { maxAgeMs: 60_000 })).resolves.toBe(cached);
    expect(diffFile).not.toHaveBeenCalled();
    const retained = queries.reduce((sum, query) => sum + (peekWorkspaceFileDiff(query)?.length ?? 0) * 2, 0);
    expect(retained).toBeLessThanOrEqual(64 * 1024 * 1024);
  });

  it("preserves the entry limits and warm hits for ordinary small Local files", async () => {
    for (let index = 0; index < 96; index++) primeWorkspaceFileRead(
      { cwd: "/repo", path: `${index}.txt` }, textResult(`${index}.txt`, "small file"),
    );
    for (let index = 0; index < 160; index++) primeWorkspaceFileDiff(
      { workspaceId: "workspace", path: `${index}.txt` }, "small patch",
    );
    expect(peekWorkspaceFileRead({ cwd: "/repo", path: "0.txt" })?.content).toBe("small file");
    expect(peekWorkspaceFileDiff({ workspaceId: "workspace", path: "0.txt" })).toBe("small patch");
    expect(readFile).not.toHaveBeenCalled();
    expect(diffFile).not.toHaveBeenCalled();
  });

  it("keeps the existing Cloud cache policy independent of Local byte pressure", () => {
    const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const read = { cwd: cloud, path: "cloud.txt" };
    const diff = { workspaceId: cloud, path: "cloud.txt" };
    primeWorkspaceFileRead(read, textResult(read.path, "cloud contents"));
    primeWorkspaceFileDiff(diff, "cloud patch");
    for (let index = 0; index < 90; index++) {
      primeWorkspaceFileRead({ cwd: "/repo", path: `${index}.txt` }, textResult(`${index}.txt`, "x".repeat(2_000_000)));
      primeWorkspaceFileDiff({ workspaceId: "workspace", path: `${index}.txt` }, "x".repeat(1_000_000));
    }
    expect(peekWorkspaceFileRead(read)?.content).toBe("cloud contents");
    expect(peekWorkspaceFileDiff(diff)).toBe("cloud patch");
  });

  it("keeps rename context requests distinct and passes their original path to Git", async () => {
    const query = {
      workspaceId: "workspace",
      path: "new[x].txt",
      diffScope: "all" as const,
      fullContext: true,
    };
    primeWorkspaceFileDiff(query, "addition without rename source");
    const renamed = { ...query, oldPath: "old[x].txt" };
    expect(peekWorkspaceFileDiff(renamed)).toBeUndefined();
    diffFile.mockResolvedValue({ hunks: [], patch: "rename comparison" });
    await expect(loadWorkspaceFileDiff(renamed)).resolves.toBe(
      "rename comparison",
    );
    expect(diffFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: "new[x].txt",
        oldFilePath: "old[x].txt",
        fullContext: true,
      }),
    );
    expect(peekWorkspaceFileDiff(query)).toBe("addition without rename source");
  });

  it("isolates a file's branch comparison when the PR base changes", async () => {
    const query = {
      workspaceId: "workspace",
      path: "a.txt",
      diffScope: "all" as const,
      baseBranch: "main",
    };
    primeWorkspaceFileDiff(query, "main comparison");
    expect(
      peekWorkspaceFileDiff({ ...query, baseBranch: "release" }),
    ).toBeUndefined();
    diffFile.mockResolvedValue({ hunks: [], patch: "release comparison" });
    await loadWorkspaceFileDiff({ ...query, baseBranch: "release" });
    expect(diffFile).toHaveBeenCalledWith(
      expect.objectContaining({ base: "release" }),
    );
    expect(peekWorkspaceFileDiff(query)).toBe("main comparison");
  });
  beforeEach(() => {
    resetWorkspaceFileDataCacheForTests();
    readFile.mockReset();
    diffFile.mockReset();
    blameFile.mockReset();
    diffTurn.mockReset();
  });

  it("retains confirmed content when the reader returns a transient failure", async () => {
    const query = { cwd: "/repo", path: "src/a.ts" };
    const confirmed = textResult(query.path, "confirmed");
    primeWorkspaceFileRead(query, confirmed);
    readFile.mockResolvedValueOnce({
      kind: "error",
      bytes: 0,
      path: query.path,
      error: "Request timeout: engine disconnected",
    });

    await expect(loadWorkspaceFileRead(query, { force: true })).rejects.toThrow(
      "engine disconnected",
    );
    expect(peekWorkspaceFileRead(query)).toBe(confirmed);
    expect(peekWorkspaceFileRead({ ...query, cwd: "/other" })).toBeUndefined();

    readFile.mockResolvedValueOnce(textResult(query.path, "recovered"));
    await loadWorkspaceFileRead(query, { force: true });
    expect(peekWorkspaceFileRead(query)).toEqual(
      textResult(query.path, "recovered"),
    );
  });

  it("publishes an authoritative missing-file result instead of retaining deleted content", async () => {
    const query = { cwd: "/repo", path: "deleted.ts" };
    primeWorkspaceFileRead(query, textResult(query.path, "deleted"));
    const missing = {
      kind: "error" as const,
      bytes: 0,
      path: query.path,
      error: "file no longer exists on disk",
    };
    readFile.mockResolvedValueOnce(missing);
    await expect(loadWorkspaceFileRead(query, { force: true })).resolves.toBe(
      missing,
    );
    expect(peekWorkspaceFileRead(query)).toBe(missing);
  });

  it("deduplicates exact file reads and keeps other paths isolated", async () => {
    const pending = deferred<ReturnType<typeof textResult>>();
    readFile.mockReturnValueOnce(pending.promise);
    const query = { cwd: "/repo", path: "src/a.ts", contentRevision: 0 };

    const first = loadWorkspaceFileRead(query);
    const second = loadWorkspaceFileRead(query);
    await Promise.resolve();
    expect(readFile).toHaveBeenCalledTimes(1);

    const result = textResult("src/a.ts", "export {};");
    pending.resolve(result);
    await expect(Promise.all([first, second])).resolves.toEqual([
      result,
      result,
    ]);
    expect(peekWorkspaceFileRead(query)).toBe(result);
    expect(
      peekWorkspaceFileRead({ ...query, path: "src/b.ts" }),
    ).toBeUndefined();
  });

  it("isolates commit and turn range endpoints, shares reads, and retains the latest exact range", async () => {
    const a = {
      workspaceId: "workspace",
      path: "a.ts",
      diffScope: "history" as const,
      diffHistory: {
        kind: "commit-range" as const,
        from: "aaaaaaa",
        to: "bbbbbbb",
      },
    };
    const b = { ...a, diffHistory: { ...a.diffHistory, to: "ccccccc" } };
    primeWorkspaceFileDiff(a, "confirmed a");
    const pending = deferred<{ hunks: []; patch: string }>();
    diffFile.mockReturnValueOnce(pending.promise);
    const first = loadWorkspaceFileDiff(b);
    const duplicate = loadWorkspaceFileDiff(b);
    await Promise.resolve();
    expect(diffFile).toHaveBeenCalledTimes(1);
    expect(diffFile).toHaveBeenCalledWith({
      workspaceId: "workspace",
      filePath: "a.ts",
      history: b.diffHistory,
      rawPatch: true,
    });
    expect(peekWorkspaceFileDiff(a)).toBe("confirmed a");
    expect(peekWorkspaceFileDiff(b)).toBeUndefined();
    primeWorkspaceFileDiff(b, "newer b");
    pending.resolve({ hunks: [], patch: "stale b" });
    await Promise.all([first, duplicate]);
    expect(peekWorkspaceFileDiff(b)).toBe("newer b");
    const turn = {
      ...a,
      diffHistory: {
        kind: "turn-range" as const,
        from: { chatId: "chat-a", turnId: "one" },
        to: { chatId: "chat-b", turnId: "two" },
      },
    };
    primeWorkspaceFileDiff(turn, "turn range");
    expect(
      peekWorkspaceFileDiff({
        ...turn,
        diffHistory: {
          ...turn.diffHistory,
          to: { chatId: "chat-c", turnId: "two" },
        },
      }),
    ).toBeUndefined();
    expect(
      peekWorkspaceFileDiff({ ...turn, workspaceId: "another" }),
    ).toBeUndefined();
  });

  it("loads restored single-commit tabs through the root-safe inclusive history comparison", async () => {
    diffFile.mockResolvedValue({ hunks: [], patch: "root commit patch" });
    const sha = "a".repeat(40);
    await expect(
      loadWorkspaceFileDiff({
        workspaceId: "workspace",
        path: "a.txt",
        diffScope: "commit",
        diffSha: sha,
      }),
    ).resolves.toBe("root commit patch");
    expect(diffFile).toHaveBeenCalledWith({
      workspaceId: "workspace",
      filePath: "a.txt",
      history: { kind: "commit-range", from: sha, to: sha },
      rawPatch: true,
    });
  });

  it("retains confirmed content while a stale cwd revalidates", async () => {
    const query = { cwd: "/repo", path: "README.md", contentRevision: 0 };
    const cached = textResult("README.md", "old");
    primeWorkspaceFileRead(query, cached);
    invalidateWorkspaceFileData("/repo");

    const pending = deferred<ReturnType<typeof textResult>>();
    readFile.mockReturnValueOnce(pending.promise);
    const refresh = loadWorkspaceFileRead(query, { maxAgeMs: 60_000 });
    expect(peekWorkspaceFileRead(query)).toBe(cached);

    const fresh = textResult("README.md", "new");
    pending.resolve(fresh);
    await expect(refresh).resolves.toBe(fresh);
    expect(peekWorkspaceFileRead(query)).toBe(fresh);
  });

  it("never publishes a file read that an external invalidation superseded", async () => {
    const query = { cwd: "/repo", path: "new.md", contentRevision: 0 };
    const confirmed = textResult("new.md", "first version");
    primeWorkspaceFileRead(query, confirmed);

    const staleRead = deferred<ReturnType<typeof textResult>>();
    const freshRead = deferred<ReturnType<typeof textResult>>();
    readFile
      .mockReturnValueOnce(staleRead.promise)
      .mockReturnValueOnce(freshRead.promise);

    const first = loadWorkspaceFileRead(query, { force: true });
    await Promise.resolve();
    invalidateWorkspaceFileData("/repo");
    const replacement = loadWorkspaceFileRead(query);

    const superseded = textResult("new.md", "agent's first write");
    staleRead.resolve(superseded);
    await expect(first).resolves.toBe(superseded);
    expect(peekWorkspaceFileRead(query)).toBe(confirmed);

    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    const latest = textResult("new.md", "agent's latest write");
    freshRead.resolve(latest);
    await expect(replacement).resolves.toBe(latest);
    expect(peekWorkspaceFileRead(query)).toBe(latest);
  });

  it("serves aggregate and turn patches without repeating their source work", async () => {
    const ordinary = {
      workspaceId: "workspace-1",
      path: "src/a.ts",
      diffScope: "uncommitted" as const,
    };
    primeWorkspaceFileDiff(ordinary, "primed patch");
    await expect(
      loadWorkspaceFileDiff(ordinary, { maxAgeMs: 60_000 }),
    ).resolves.toBe("primed patch");
    expect(diffFile).not.toHaveBeenCalled();

    diffTurn.mockResolvedValueOnce("turn patch");
    const turn = {
      workspaceId: "workspace-1",
      path: "src/b.ts",
      diffScope: "turn" as const,
      turnChatId: "chat-1",
      turnId: "turn-1",
    };
    await expect(loadWorkspaceFileDiff(turn)).resolves.toBe("turn patch");
    expect(diffTurn).toHaveBeenCalledWith({
      chatId: "chat-1",
      turnId: "turn-1",
      path: "src/b.ts",
    });
    expect(peekWorkspaceFileDiff(turn)).toBe("turn patch");
  });

  it("isolates complete-context snapshots and routes a legacy turn through the exact history comparison", async () => {
    const turn = {
      workspaceId: "workspace-1",
      path: "src/b.ts",
      diffScope: "turn" as const,
      turnChatId: "chat-1",
      turnId: "turn-1",
    };
    primeWorkspaceFileDiff(turn, "short patch");
    diffFile.mockResolvedValueOnce({ hunks: [], patch: "complete patch" });

    await expect(
      loadWorkspaceFileDiff({ ...turn, fullContext: true }),
    ).resolves.toBe("complete patch");
    expect(peekWorkspaceFileDiff(turn)).toBe("short patch");
    expect(diffTurn).not.toHaveBeenCalled();
    expect(diffFile).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      filePath: "src/b.ts",
      history: {
        kind: "turn-range",
        from: { chatId: "chat-1", turnId: "turn-1" },
        to: { chatId: "chat-1", turnId: "turn-1" },
      },
      rawPatch: true,
      fullContext: true,
    });
  });

  it("deduplicates hover/viewer reads while isolating the same path across turns", async () => {
    const firstPending = deferred<string>();
    diffTurn
      .mockReturnValueOnce(firstPending.promise)
      .mockResolvedValueOnce("second turn patch");
    const first = {
      workspaceId: "workspace-1",
      path: "src/shared.ts",
      diffScope: "turn" as const,
      turnChatId: "chat-1",
      turnId: "turn-1",
    };
    const second = { ...first, turnId: "turn-2" };

    prefetchWorkspaceFileDiff(first);
    const viewerRead = loadWorkspaceFileDiff(first);
    await Promise.resolve();
    expect(diffTurn).toHaveBeenCalledTimes(1);

    await expect(loadWorkspaceFileDiff(second)).resolves.toBe(
      "second turn patch",
    );
    firstPending.resolve("first turn patch");
    await expect(viewerRead).resolves.toBe("first turn patch");

    expect(peekWorkspaceFileDiff(first)).toBe("first turn patch");
    expect(peekWorkspaceFileDiff(second)).toBe("second turn patch");
    expect(diffTurn).toHaveBeenNthCalledWith(1, {
      chatId: "chat-1",
      turnId: "turn-1",
      path: "src/shared.ts",
    });
    expect(diffTurn).toHaveBeenNthCalledWith(2, {
      chatId: "chat-1",
      turnId: "turn-2",
      path: "src/shared.ts",
    });
  });

  it("bounds slow diff previews across a large dependency cleanup and warms only the latest waiting intent", async () => {
    const pending = deferred<Awaited<ReturnType<typeof gitDiff>>>();
    diffFile.mockReturnValue(pending.promise);
    const queries = Array.from({ length: 2_309 }, (_, index) => ({
      workspaceId: "workspace-cleanup",
      path: `node_modules/package-${index}/index.js`,
      diffScope: "staged" as const,
    }));

    for (const query of queries) prefetchWorkspaceFileDiff(query);
    await Promise.resolve();
    // Pointer travel must not turn every crossed row into a live Git process.
    expect(diffFile).toHaveBeenCalledTimes(2);

    pending.resolve({ patch: "deleted dependency" } as never);
    await vi.waitFor(() => expect(diffFile).toHaveBeenCalledTimes(3));
    expect(diffFile).toHaveBeenLastCalledWith({
      workspaceId: "workspace-cleanup",
      filePath: queries.at(-1)!.path,
      mode: "index-vs-head",
      rawPatch: true,
    });
    await vi.waitFor(() =>
      expect(peekWorkspaceFileDiff(queries.at(-1)!)).toBe("deleted dependency"),
    );
    expect(peekWorkspaceFileDiff(queries[2])).toBeUndefined();
  });

  it("opens a selected file immediately even when preview slots are occupied", async () => {
    const pending = deferred<Awaited<ReturnType<typeof gitDiff>>>();
    diffFile.mockReturnValue(pending.promise);
    const query = { workspaceId: "workspace-a", path: "a.ts" };
    prefetchWorkspaceFileDiff(query);
    prefetchWorkspaceFileDiff({ ...query, path: "b.ts" });
    const selected = { ...query, path: "selected.ts" };
    prefetchWorkspaceFileDiff(selected);
    await Promise.resolve();
    expect(diffFile).toHaveBeenCalledTimes(2);

    diffFile.mockResolvedValueOnce({ patch: "selected patch" } as never);
    await expect(loadWorkspaceFileDiff(selected)).resolves.toBe(
      "selected patch",
    );
    expect(diffFile).toHaveBeenCalledTimes(3);
    pending.resolve({ patch: "preview patch" } as never);
    await vi.waitFor(() =>
      expect(peekWorkspaceFileDiff(query)).toBe("preview patch"),
    );
    // Selection consumed the queued intent; settling the previews cannot retry it.
    expect(diffFile).toHaveBeenCalledTimes(3);
    expect(peekWorkspaceFileDiff(selected)).toBe("selected patch");
  });

  it("uses a newer aggregate snapshot for a queued intent without mixing owners or scopes", async () => {
    const pending = deferred<Awaited<ReturnType<typeof gitDiff>>>();
    diffFile.mockReturnValue(pending.promise);
    prefetchWorkspaceFileDiff({ workspaceId: "workspace-a", path: "a.ts" });
    prefetchWorkspaceFileDiff({ workspaceId: "workspace-a", path: "b.ts" });
    const queryA = {
      workspaceId: "workspace-a",
      path: "shared.ts",
      diffScope: "staged" as const,
    };
    const queryB = { ...queryA, workspaceId: "workspace-b" };
    prefetchWorkspaceFileDiff(queryA);
    prefetchWorkspaceFileDiff({ ...queryA, diffScope: "unstaged" });
    prefetchWorkspaceFileDiff(queryB);
    primeWorkspaceFileDiff(queryB, "aggregate b");
    await Promise.resolve();
    pending.resolve({ patch: "preview a" } as never);
    await vi.waitFor(() =>
      expect(
        peekWorkspaceFileDiff({ workspaceId: "workspace-a", path: "b.ts" }),
      ).toBe("preview a"),
    );

    expect(diffFile).toHaveBeenCalledTimes(2);
    expect(peekWorkspaceFileDiff(queryA)).toBeUndefined();
    expect(peekWorkspaceFileDiff(queryB)).toBe("aggregate b");
    invalidateWorkspaceFileData("/workspace-b", "workspace-b");
    diffFile.mockResolvedValueOnce({ patch: "updated b" } as never);
    prefetchWorkspaceFileDiff(queryB);
    expect(peekWorkspaceFileDiff(queryB)).toBe("aggregate b");
    await vi.waitFor(() =>
      expect(peekWorkspaceFileDiff(queryB)).toBe("updated b"),
    );
    expect(diffFile).toHaveBeenCalledTimes(3);
  });

  it("drops obsolete waiting previews when intent returns to an in-flight file", async () => {
    const pending = deferred<Awaited<ReturnType<typeof gitDiff>>>();
    diffFile.mockReturnValue(pending.promise);
    const query = { workspaceId: "workspace-a", path: "a.ts" };
    prefetchWorkspaceFileDiff(query);
    prefetchWorkspaceFileDiff({ ...query, path: "b.ts" });
    prefetchWorkspaceFileDiff({ ...query, path: "no-longer-hovered.ts" });
    prefetchWorkspaceFileDiff(query);
    await Promise.resolve();
    pending.resolve({ patch: "preview patch" } as never);
    await vi.waitFor(() =>
      expect(peekWorkspaceFileDiff(query)).toBe("preview patch"),
    );
    expect(diffFile).toHaveBeenCalledTimes(2);
  });

  it("releases failed preview slots so the latest intent can still load", async () => {
    const pending = deferred<void>();
    diffFile.mockImplementation(() =>
      pending.promise.then(() => {
        throw new Error("engine disconnected");
      }),
    );
    prefetchWorkspaceFileDiff({ workspaceId: "workspace-a", path: "a.ts" });
    prefetchWorkspaceFileDiff({ workspaceId: "workspace-a", path: "b.ts" });
    const latest = { workspaceId: "workspace-b", path: "latest.ts" };
    prefetchWorkspaceFileDiff(latest);
    await Promise.resolve();
    diffFile.mockResolvedValueOnce({ patch: "reconnected patch" } as never);
    pending.resolve();
    await vi.waitFor(() =>
      expect(peekWorkspaceFileDiff(latest)).toBe("reconnected patch"),
    );
    expect(diffFile).toHaveBeenCalledTimes(3);
  });

  it("invalidates only one workspace's diff snapshots for an exact event", async () => {
    const queryA = {
      workspaceId: "workspace-a",
      path: "src/a.ts",
      diffScope: "uncommitted" as const,
    };
    const queryB = {
      workspaceId: "workspace-b",
      path: "src/b.ts",
      diffScope: "uncommitted" as const,
    };
    primeWorkspaceFileDiff(queryA, "old a");
    primeWorkspaceFileDiff(queryB, "stable b");

    invalidateWorkspaceFileData("/repo/a", "workspace-a");
    diffFile.mockResolvedValueOnce({ patch: "fresh a" } as never);

    await expect(
      loadWorkspaceFileDiff(queryB, { maxAgeMs: 60_000 }),
    ).resolves.toBe("stable b");
    await expect(
      loadWorkspaceFileDiff(queryA, { maxAgeMs: 60_000 }),
    ).resolves.toBe("fresh a");
    expect(diffFile).toHaveBeenCalledOnce();
  });

  it.each([
    ["a Personal Local", "/personal/project", "/personal/other"],
    ["a historical organization Local", "/organization/project", "/organization/other"],
    [
      "an organization Cloud",
      "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333",
    ],
  ])("shares one blame read per file in %s workspace and refreshes only its owner", async (_label, workspaceId, other) => {
    const blame = (author: string) => ({
      commits: { abc: { author, authorTime: 1, summary: "First" } },
      ranges: [{ sha: "abc", start: 1, count: 2 }],
      lines: 2,
    });
    const query = { workspaceId, path: "src/a.ts" };
    const pending = deferred<ReturnType<typeof blame>>();
    blameFile.mockReturnValueOnce(pending.promise);
    const reads = [loadWorkspaceFileBlame(query), loadWorkspaceFileBlame(query)];
    pending.resolve(blame("Ada"));
    expect(await Promise.all(reads)).toEqual([blame("Ada"), blame("Ada")]);
    expect(blameFile).toHaveBeenCalledExactlyOnceWith({ workspaceId, filePath: "src/a.ts" });
    expect(peekWorkspaceFileBlame({ workspaceId: other, path: "src/a.ts" })).toBeUndefined();
    expect(peekWorkspaceFileBlame({ workspaceId, path: "src/b.ts" })).toBeUndefined();

    blameFile.mockResolvedValueOnce(blame("Other"));
    await loadWorkspaceFileBlame({ workspaceId: other, path: "src/a.ts" });
    invalidateWorkspaceFileData(undefined, other);
    await expect(loadWorkspaceFileBlame(query, { maxAgeMs: 60_000 })).resolves.toEqual(blame("Ada"));
    expect(blameFile).toHaveBeenCalledTimes(2);

    invalidateWorkspaceFileData(undefined, workspaceId);
    blameFile.mockRejectedValueOnce(new Error("engine disconnected"));
    await expect(loadWorkspaceFileBlame(query, { maxAgeMs: 60_000 })).rejects.toThrow("engine disconnected");
    expect(peekWorkspaceFileBlame(query)).toEqual(blame("Ada"));
    blameFile.mockResolvedValueOnce(blame("Grace"));
    await expect(loadWorkspaceFileBlame(query, { force: true })).resolves.toEqual(blame("Grace"));
  });

  it.each([
    ["Local", "workspace-a"],
    ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("retains a confirmed diff when revalidation loses the transport, and reads it again next time in %s", async (_label, workspaceId) => {
    const query = {
      workspaceId,
      path: "src/a.ts",
      diffScope: "all" as const,
    };
    primeWorkspaceFileDiff(query, "confirmed patch");
    invalidateWorkspaceFileData("/repo/a", workspaceId);
    diffFile.mockRejectedValueOnce(new Error("engine disconnected"));

    await expect(loadWorkspaceFileDiff(query)).rejects.toThrow(
      "engine disconnected",
    );
    expect(peekWorkspaceFileDiff(query)).toBe("confirmed patch");

    // The old patch is recent, but the change that made it old was never read.
    diffFile.mockResolvedValueOnce({ patch: "changed patch" } as never);
    await expect(loadWorkspaceFileDiff(query, { maxAgeMs: 15_000 })).resolves.toBe("changed patch");
  });

  it("maps staged and unstaged viewer keys to the two sides of the index", async () => {
    diffFile
      .mockResolvedValueOnce({ patch: "staged patch" } as never)
      .mockResolvedValueOnce({ patch: "unstaged patch" } as never);

    await expect(
      loadWorkspaceFileDiff({
        workspaceId: "workspace-scopes",
        path: "test.md",
        diffScope: "staged",
      }),
    ).resolves.toBe("staged patch");
    await expect(
      loadWorkspaceFileDiff({
        workspaceId: "workspace-scopes",
        path: "test.md",
        diffScope: "unstaged",
      }),
    ).resolves.toBe("unstaged patch");

    expect(diffFile).toHaveBeenNthCalledWith(1, {
      workspaceId: "workspace-scopes",
      filePath: "test.md",
      mode: "index-vs-head",
      rawPatch: true,
    });
    expect(diffFile).toHaveBeenNthCalledWith(2, {
      workspaceId: "workspace-scopes",
      filePath: "test.md",
      mode: "worktree-vs-index",
      rawPatch: true,
    });
  });

  it.each(["/personal", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])("reads an SVG's source text under its own key in %s", async cwd => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    readFile.mockResolvedValue({ kind: "image", path: "logo.svg", bytes: svg.length, dataUrl: `data:image/svg+xml;base64,${btoa(svg)}` });
    const image = await loadWorkspaceFileRead({ cwd, path: "logo.svg" });
    const source = await loadWorkspaceFileRead({ cwd, path: "logo.svg", source: true });
    expect(image.kind).toBe("image");
    expect(source).toEqual({ kind: "text", path: "logo.svg", bytes: svg.length, content: svg });
    expect(peekWorkspaceFileRead({ cwd, path: "logo.svg" })).toBe(image);
  });

  it("asks for the encoding the file was shown in, and never of another computer", async () => {
    const shown = { ...textResult("a.txt", "café"), encoding: "windows-1252" };
    for (const [cwd, options] of [["/repo", [{ encoding: "windows-1252" }]], [remoteWorkspaceKey({ hostId: "33333333-3333-4333-8333-333333333333", workspaceId: "44444444-4444-4444-8444-444444444444" }), []]] as const) {
      readFile.mockClear(); readFile.mockResolvedValue(shown);
      await loadWorkspaceFileRead({ cwd, path: "a.txt" });
      expect(readFile).toHaveBeenLastCalledWith(cwd, "a.txt");
      await loadWorkspaceFileRead({ cwd, path: "a.txt" }, { force: true });
      expect(readFile).toHaveBeenLastCalledWith(cwd, "a.txt", ...options);
    }
    readFile.mockResolvedValue({ ...textResult("b.txt", "x\ufffd"), encoding: "unknown" });
    await loadWorkspaceFileRead({ cwd: "/repo", path: "b.txt" });
    await loadWorkspaceFileRead({ cwd: "/repo", path: "b.txt" }, { force: true });
    expect(readFile).toHaveBeenLastCalledWith("/repo", "b.txt");
  });

  it("reads an SVG's code in its own encoding and keeps its byte order mark", async () => {
    const read = async (path: string, bytes: number[]) => {
      readFile.mockResolvedValue({ kind: "image", path, bytes: bytes.length, dataUrl: `data:image/svg+xml;base64,${btoa(String.fromCharCode(...bytes))}` });
      return loadWorkspaceFileRead({ cwd: "/repo", path, source: true });
    };
    const latin = [..."<svg><text>café</text></svg>"].map(character => character.charCodeAt(0));
    expect(await read("latin.svg", latin)).toMatchObject({ kind: "text", content: "<svg><text>café</text></svg>", encoding: "windows-1252" });
    expect(await read("mark.svg", [0xef, 0xbb, 0xbf, 0x3c, 0x73])).toEqual({ kind: "text", path: "mark.svg", bytes: 5, content: "\ufeff<s" });
    expect(await read("damaged.svg", [0xe2, 0x86, 0x92, 0xe9])).toMatchObject({ content: "→\ufffd", encoding: "unknown" });
  });

  it("reads a streamed SVG's source in ranges and refuses one over the text limit", async () => {
    const svg = "<svg>é</svg>";
    const bytes = new TextEncoder().encode(svg);
    const range = vi.fn(async ({ offset, length }: { offset: number; length: number }) => ({
      base64: btoa(String.fromCharCode(...bytes.subarray(offset, offset + length))), bytes: length,
    }));
    vi.mocked(createWorkspaceMediaReader).mockReturnValue(range);
    readFile.mockResolvedValueOnce({ kind: "image", path: "a.svg", bytes: bytes.length, media: { mimeType: "image/svg+xml", version: "1:2:3:4:5" } });
    expect(await loadWorkspaceFileRead({ cwd: "/personal", path: "a.svg", source: true }))
      .toMatchObject({ kind: "text", content: svg });
    expect(range).toHaveBeenCalledWith({ path: "a.svg", version: "1:2:3:4:5", offset: 0, length: bytes.length });
    readFile.mockResolvedValueOnce({ kind: "image", path: "big.svg", bytes: 3_000_000, media: { mimeType: "image/svg+xml", version: "1" } });
    expect(await loadWorkspaceFileRead({ cwd: "/personal", path: "big.svg", source: true }))
      .toEqual({ kind: "too-large", path: "big.svg", bytes: 3_000_000 });
  });
});
