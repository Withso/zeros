import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZerosEngine } from "../zeros-engine";
import { closeZerosDb, setZerosDbPathForTesting } from "../db";
import { upsertChat, type ChatRow } from "../db/chats";
import * as turnsGit from "../git/turns-git";

interface Internals {
  registerAgentExecutionRoute(input: { executionId: string; agentId: string; ownerId: string; chatId?: string }): void;
  snapshotWarmQueue: Promise<void>;
  snapshotWarmStopped: boolean;
  workspaceAllowsProcessStart(workspaceId: string): boolean;
}

let root: string;
let repo: string;
let engine: Internals;

function chat(id: string, folder: string): ChatRow {
  return { id, folder, agentId: "codex", agentName: "Codex", model: null, effort: "", permissionMode: "auto",
    lastModeId: null, prePlanModeId: null, fast: false, additionalDirectories: [], title: id, createdAt: 1,
    updatedAt: 1, sessionId: null, providerBinding: null, pinned: false, archived: false, sourceChatId: null, kind: "chat" } as ChatRow;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-snapshot-warm-")));
  repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(path.join(repo, "src", "a.ts"), "export {};\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "seed"], { cwd: repo });
  setZerosDbPathForTesting(path.join(root, "zeros.db"));
  engine = new ZerosEngine({ root, port: 29918 }) as unknown as Internals;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeZerosDb();
  rmSync(root, { recursive: true, force: true });
});

describe("warming the turn snapshot cache", () => {
  it("warms a chat's checkout once, at its top, when its agent session is registered", async () => {
    const warm = vi.spyOn(turnsGit, "warmSnapshotIndex").mockResolvedValue(true);
    upsertChat(chat("a", path.join(repo, "src")));
    upsertChat(chat("b", path.join(repo, "src")));
    engine.registerAgentExecutionRoute({ executionId: "x1", agentId: "codex", ownerId: "desktop", chatId: "a" });
    engine.registerAgentExecutionRoute({ executionId: "x2", agentId: "codex", ownerId: "desktop", chatId: "b" });
    await engine.snapshotWarmQueue;
    expect(warm).toHaveBeenCalledTimes(1);
    expect(warm).toHaveBeenCalledWith(repo, expect.any(AbortSignal));
  });

  it("warms a repository once even when chats sit in different folders of it", async () => {
    const warm = vi.spyOn(turnsGit, "warmSnapshotIndex").mockResolvedValue(true);
    upsertChat(chat("top", repo));
    upsertChat(chat("sub", path.join(repo, "src")));
    engine.registerAgentExecutionRoute({ executionId: "x5", agentId: "codex", ownerId: "desktop", chatId: "top" });
    engine.registerAgentExecutionRoute({ executionId: "x6", agentId: "codex", ownerId: "desktop", chatId: "sub" });
    await engine.snapshotWarmQueue;
    expect(warm).toHaveBeenCalledTimes(1);
  });

  it("abandons a running warm when its workspace starts blocking process starts", async () => {
    let signal: AbortSignal | undefined;
    vi.spyOn(turnsGit, "warmSnapshotIndex").mockImplementation((_root, abort) => {
      signal = abort;
      return new Promise((resolve) => abort?.addEventListener("abort", () => resolve(false)));
    });
    upsertChat({ ...chat("w", repo), workspaceId: "ws-1" } as ChatRow);
    let allowed = true;
    vi.spyOn(engine, "workspaceAllowsProcessStart").mockImplementation(() => allowed);
    engine.registerAgentExecutionRoute({ executionId: "x8", agentId: "codex", ownerId: "desktop", chatId: "w" });
    await vi.waitFor(() => expect(signal).toBeDefined());
    allowed = false;
    await engine.snapshotWarmQueue;
    expect(signal!.aborted).toBe(true);
  });

  it("starts no warm after the engine stops", async () => {
    const warm = vi.spyOn(turnsGit, "warmSnapshotIndex").mockResolvedValue(true);
    upsertChat(chat("late", repo));
    engine.snapshotWarmStopped = true;
    engine.registerAgentExecutionRoute({ executionId: "x7", agentId: "codex", ownerId: "desktop", chatId: "late" });
    await engine.snapshotWarmQueue;
    expect(warm).not.toHaveBeenCalled();
  });

  it("skips folders that are not Git checkouts and never throws", async () => {
    const warm = vi.spyOn(turnsGit, "warmSnapshotIndex").mockRejectedValue(new Error("boom"));
    const plain = path.join(root, "plain");
    mkdirSync(plain);
    upsertChat(chat("p", plain));
    upsertChat(chat("r", repo));
    engine.registerAgentExecutionRoute({ executionId: "x3", agentId: "codex", ownerId: "desktop", chatId: "p" });
    engine.registerAgentExecutionRoute({ executionId: "x4", agentId: "codex", ownerId: "desktop", chatId: "r" });
    await expect(engine.snapshotWarmQueue).resolves.toBeUndefined();
    expect(warm).toHaveBeenCalledTimes(1);
  });
});
