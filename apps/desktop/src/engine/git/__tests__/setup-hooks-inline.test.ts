import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import type {
  BoundaryProcess,
  BoundarySpawnRequest,
  PreparedBoundary,
  RepoTaskBoundaryFactory,
} from "../../agents/containment/types";
import { runContainedInlineScript } from "../setup-hooks";

describe("contained inline repository scripts", () => {
  it("turns output overflow into an immediate fail-closed teardown", async () => {
    const stdout = new PassThrough();
    const processHandle = {
      stdout,
      wait: () => new Promise<never>(() => {}),
      stopAndProve: async () => {
        throw new Error("child stop proof failed");
      },
    } as unknown as BoundaryProcess;
    const boundary = {
      spawn: async () => processHandle,
      stopAndProve: async () => {
        throw new Error("boundary stop proof failed");
      },
    } as unknown as PreparedBoundary;
    const boundaryFactory: RepoTaskBoundaryFactory = async () => boundary;

    const running = runContainedInlineScript(
      {
        kind: "archive",
        command: "ignored",
        workspaceId: "ws_inline1-elm",
        worktreePath: "/tmp",
        repoRoot: "/tmp",
        baseBranch: "main",
        boundaryFactory,
      },
      "/bin/sh",
      "-c",
      "ignored",
      {},
      { maxOutputBytes: 1, timeoutMs: 5_000 },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    stdout.write("overflow");

    await expect(running).rejects.toThrow(
      /repository task containment teardown was not proven/i,
    );
  });
});

describe("stopping a contained repository script", () => {
  it("stops the child and proves the boundary stopped when its signal aborts", async () => {
    let stopped = 0;
    let proved = 0;
    const processHandle = {
      stdout: new PassThrough(),
      wait: () => new Promise<never>(() => {}),
      stopAndProve: async () => {
        stopped += 1;
      },
    } as unknown as BoundaryProcess;
    const boundary = {
      spawn: async () => processHandle,
      stopAndProve: async () => {
        proved += 1;
      },
    } as unknown as PreparedBoundary;
    const controller = new AbortController();
    const running = runContainedInlineScript(
      {
        kind: "design-build",
        command: "ignored",
        workspaceId: "",
        worktreePath: "/tmp",
        repoRoot: "/tmp",
        baseBranch: "",
        boundaryFactory: async () => boundary,
      },
      "/bin/sh",
      "-c",
      "ignored",
      {},
      { timeoutMs: 60_000, signal: controller.signal },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(running).rejects.toThrow(/repository script was stopped/);
    expect(stopped).toBe(1);
    expect(proved).toBe(1);
  });
});

describe("repository script input", () => {
  it("gives an archive script end-of-file, so a prompt ends at once", async () => {
    let child: ChildProcess | null = null;
    const boundary = {
      spawn: async (request: BoundarySpawnRequest) => {
        const spawned = spawn(request.command, [...request.args], {
          cwd: request.cwd,
          env: { ...process.env, ...request.env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        child = spawned;
        const exited = new Promise<{ code: number | null; signal: string | null }>(
          (resolve) => spawned.once("close", (code, signal) => resolve({ code, signal })),
        );
        return {
          pid: spawned.pid!,
          stdin: spawned.stdin,
          stdout: spawned.stdout,
          stderr: spawned.stderr,
          wait: () => exited,
          stopAndProve: async () => {
            spawned.kill();
          },
        } as unknown as BoundaryProcess;
      },
      stopAndProve: async () => {
        child?.kill();
      },
    } as unknown as PreparedBoundary;
    let output = "";
    await runContainedInlineScript(
      {
        kind: "archive",
        command: "ignored",
        workspaceId: "ws_inline2-elm",
        worktreePath: "/tmp",
        repoRoot: "/tmp",
        baseBranch: "main",
        boundaryFactory: async () => boundary,
      },
      "/bin/sh",
      "-c",
      'printf "Continue? [y/N] "; if read answer; then echo "got:$answer"; else echo done; fi',
      {},
      { timeoutMs: 2_000, onOutput: (text) => (output += text) },
    );
    expect(output).toBe("Continue? [y/N] done\n");
  });
});
