import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { HostExecutionBoundary } from "../host-boundary";
import { createRepoTaskBoundaryFactory } from "../repo-task-boundary";
import type { TerritoryGeneration } from "../types";
import { UtilityBoundaryPool } from "../utility-boundary-pool";
import type { AgentFilesystemTerritory } from "../../types";

const territory: AgentFilesystemTerritory = {
  agentRole: "code",
  workspaceRoot: "/work/repo",
  designDirectory: "/work/repo/Zeros Design",
  protectedDesignDirectories: ["/work/repo/Zeros Design"],
  designRecognitionPaths: [],
  writeCapabilities: {
    workspace: "write",
    deniedPaths: ["/work/repo/Zeros Design"],
  },
};

describe("host execution boundary", () => {
  it("resolves its helper from the installed module, never the opened project", async () => {
    const boundary = new HostExecutionBoundary({ projectRoot: "/untrusted/project" });
    const { script } = await (boundary as unknown as { resolvedSupervisor(): Promise<{ script: string }> }).resolvedSupervisor();
    expect(script).not.toContain("/untrusted/project");
    expect(script).toMatch(/host-process-supervisor\.mjs$/);
  });
  it("proves only a known rejected no-process preparation and refuses unknown or active execution", async () => {
    const boundary = new HostExecutionBoundary() as HostExecutionBoundary & {
      proveFailedPreparationStopped(executionId: string): Promise<void>;
    };
    await expect(boundary.proveFailedPreparationStopped("unknown-preparation")).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    const admission = { executionId: "cancelled-host-preparation", actor: "agent-code" as const, cwd: process.cwd(), workspaceRoot: process.cwd() };
    await expect(boundary.prepare(admission, { signal: controller.signal, retainFailedPreparationProof: true })).rejects.toThrow();
    await expect(boundary.proveFailedPreparationStopped(admission.executionId)).resolves.toBeUndefined();

    const active = await boundary.prepare({ ...admission, executionId: "active-host-preparation" });
    try {
      await expect(boundary.proveFailedPreparationStopped("active-host-preparation")).rejects.toThrow();
      expect(active.wrapSpawn({ command: process.execPath, args: [], cwd: process.cwd(), env: {} }).command).toBe(process.execPath);
    } finally {
      await active.stopAndProve();
    }
  });

  it.each(["utility", "repo-task"] as const)(
    "does not retain failed %s preparation bookkeeping without an opt-in",
    async (operation) => {
      const root = await mkdtemp(path.join(tmpdir(), "zeros-host-admission-"));
      try {
        const boundary = new HostExecutionBoundary({
          projectRoot: root,
          supervisorScript: path.join(root, "missing-supervisor.mjs"),
        });
        const internals = boundary as unknown as {
          preparationOwnership: Map<TerritoryGeneration, unknown>;
        };
        const admission = {
          executionId: `ordinary-host-${operation}`,
          actor: "agent-code" as const,
          cwd: root,
          workspaceRoot: root,
        };
        const pool = new UtilityBoundaryPool({
          prepare: (request) => boundary.prepare(request),
          retire: (_executionId, prepared) => prepared.stopAndProve(),
        });
        const factory = createRepoTaskBoundaryFactory(boundary);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const pending = operation === "utility"
            ? pool.acquire(admission)
            : factory({ ...admission, repoRoot: root });
          await expect(pending).rejects.toMatchObject({ code: "ENOENT" });
          expect(internals.preparationOwnership.size).toBe(0);
          await expect(boundary.proveFailedPreparationStopped(admission.executionId)).rejects.toThrow();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("reports ordinary code-only work as unrestricted and not requiring containment", async () => {
    const boundary = new HostExecutionBoundary();
    const prepared = await boundary.prepare({
      executionId: "code-only",
      actor: "agent-code",
      cwd: "/work/repo",
      workspaceRoot: "/work/repo",
      containerWorkflowExpected: true,
    });

    expect(prepared.status).toMatchObject({
      state: "not-required",
      backend: "none",
      designProtection: {
        required: false,
        enforced: false,
        protectedDirectoryCount: 0,
      },
      parity: { level: "full", restrictions: [] },
      git: { state: "native" },
    });
    const launch = prepared.wrapSpawn({
      command: "/bin/sh",
      args: ["-lc", "true"],
      cwd: "/work/repo",
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(launch).toMatchObject({
      command: process.execPath,
      cwd: "/work/repo",
      stdio: "pipe",
    });
    expect(launch.args.slice(-4)).toEqual(["--", "/bin/sh", "-lc", "true"]);
    expect(launch.env.PATH).toBe("/usr/bin:/bin");
    await prepared.stopAndProve();
  });

  it("does not claim a kernel deny for a legacy territory-bearing request", async () => {
    const prepared = await new HostExecutionBoundary().prepare({
      executionId: "sparse-design",
      actor: "agent-code",
      cwd: "/work/repo",
      workspaceRoot: "/work/repo",
      territory,
    });

    expect(prepared.status).toMatchObject({
      state: "ready",
      backend: "none",
      designProtection: {
        required: true,
        enforced: false,
        protectedDirectoryCount: 1,
      },
      parity: { level: "full", restrictions: [] },
    });
    await prepared.stopAndProve();
  });

  it("tracks and proves shutdown of a host process group", async () => {
    if (process.platform === "win32") return;
    const prepared = await new HostExecutionBoundary().prepare({
      executionId: "host-process",
      actor: "agent-code",
      cwd: process.cwd(),
      workspaceRoot: process.cwd(),
    });
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        detached: true,
        stdio: "ignore",
      },
    );
    expect(child.pid).toBeTypeOf("number");
    prepared.trackProcess(child);

    await prepared.stopAndProve();
    expect(() => process.kill(-(child.pid as number), 0)).toThrow();
  });

  it("durably adopts PTY-style process groups before returning authority", async () => {
    if (process.platform === "win32") return;
    const dataRoot = await mkdtemp(path.join(tmpdir(), "zeros-host-adoption-"));
    const previousDataRoot = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = dataRoot;
    let prepared: Awaited<ReturnType<HostExecutionBoundary["prepare"]>> | null =
      null;
    try {
      prepared = await new HostExecutionBoundary().prepare({
        executionId: "pty-host-process",
        actor: "repo-code-task",
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
      });
      const launch = prepared.wrapSpawn({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        stdio: "inherit",
      });
      const child = spawn(launch.command, [...launch.args], {
        cwd: launch.cwd,
        env: { ...launch.env },
        detached: true,
        stdio: "ignore",
      });
      expect(child.pid).toBeTypeOf("number");
      prepared.trackProcessGroup(child.pid as number);

      const launches = await readdir(
        path.join(
          dataRoot,
          "sessions",
          "pty-host-process",
          "boundary",
          prepared.generation,
          "launches",
        ),
      );
      expect(launches).toHaveLength(1);
      expect(
        JSON.parse(
          await readFile(
            path.join(
              dataRoot,
              "sessions",
              "pty-host-process",
              "boundary",
              prepared.generation,
              "launches",
              launches[0]!,
            ),
            "utf8",
          ),
        ),
      ).toMatchObject({ pid: child.pid });
    } finally {
      await prepared?.stopAndProve().catch(() => undefined);
      if (previousDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataRoot;
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it("launches when a trusted PTY host is the supervisor's immediate parent", async () => {
    if (process.platform === "win32") return;
    const dataRoot = await mkdtemp(path.join(tmpdir(), "zeros-host-pty-parent-"));
    const previousDataRoot = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = dataRoot;
    let prepared: Awaited<ReturnType<HostExecutionBoundary["prepare"]>> | null =
      null;
    let relay: ReturnType<typeof spawn> | null = null;
    try {
      prepared = await new HostExecutionBoundary().prepare({
        executionId: "pty-intermediate-parent",
        actor: "repo-code-task",
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
      });
      const launch = prepared.wrapSpawn({
        command: process.execPath,
        args: ["-e", "process.stdout.write('target-ready\\n')"],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        stdio: "inherit",
      });
      expect(launch.immediateParentPidArgIndex).toBeTypeOf("number");
      const relaySource = [
        'const { spawn } = require("node:child_process");',
        "const command = process.argv[1];",
        "const args = JSON.parse(process.argv[2]);",
        "const parentPidArgIndex = Number(process.argv[3]);",
        "args[parentPidArgIndex] = String(process.pid);",
        "const child = spawn(command, args, {",
        "  cwd: process.cwd(),",
        "  env: process.env,",
        "  detached: true,",
        '  stdio: ["ignore", "pipe", "pipe"],',
        "});",
        'process.stdout.write(`supervisor:${child.pid}\\n`);',
        "child.stdout.pipe(process.stdout);",
        "child.stderr.pipe(process.stderr);",
        "child.once(\"exit\", (code) => process.exit(code ?? 125));",
      ].join("\n");
      relay = spawn(
        process.execPath,
        [
          "-e",
          relaySource,
          launch.command,
          JSON.stringify(launch.args),
          String(launch.immediateParentPidArgIndex),
        ],
        {
          cwd: launch.cwd,
          env: { ...launch.env },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      relay.stdout?.setEncoding("utf8");
      relay.stderr?.setEncoding("utf8");
      relay.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      relay.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exit = await new Promise<number | null>((resolve) => {
        relay!.once("exit", resolve);
      });

      expect({ exit, stdout, stderr }).toMatchObject({
        exit: 0,
        stdout: expect.stringContaining("target-ready"),
        stderr: "",
      });
    } finally {
      if (relay?.pid) relay.kill("SIGKILL");
      await prepared?.stopAndProve().catch(() => undefined);
      if (previousDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataRoot;
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it("discards a launch descriptor when the supervisor cannot receive a pid", async () => {
    const dataRoot = await mkdtemp(path.join(tmpdir(), "zeros-host-no-pid-"));
    const supervisorRuntime = path.join(dataRoot, "ephemeral-runtime");
    await writeFile(supervisorRuntime, "ephemeral");
    const previousDataRoot = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = dataRoot;
    let prepared: Awaited<ReturnType<HostExecutionBoundary["prepare"]>> | null =
      null;
    try {
      prepared = await new HostExecutionBoundary({ supervisorRuntime }).prepare({
        executionId: "host-no-pid",
        actor: "agent-code",
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
      });
      // The runtime was valid at admission but disappeared before spawn (for
      // example, an app update replaced its resource tree).
      await rm(supervisorRuntime);

      await expect(
        prepared.spawn({
          command: process.execPath,
          args: [],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH ?? "" },
        }),
      ).rejects.toThrow(/did not receive a process id/i);

      await expect(
        readdir(
          path.join(
            dataRoot,
            "sessions",
            "host-no-pid",
            "boundary",
            prepared.generation,
            "commands",
          ),
        ),
      ).resolves.toEqual([]);
    } finally {
      await prepared?.stopAndProve().catch(() => undefined);
      if (previousDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataRoot;
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it("launches through a physical lifecycle tree reached by a canonicalizing parent symlink", async () => {
    if (process.platform === "win32") return;
    const fixtureRoot = await mkdtemp(
      path.join(tmpdir(), "zeros-host-canonical-parent-"),
    );
    const physicalDataRoot = path.join(fixtureRoot, "physical-data");
    const aliasDataRoot = path.join(fixtureRoot, "data-alias");
    const previousDataRoot = process.env.ZEROS_DATA_DIR;
    await mkdir(physicalDataRoot);
    await symlink(physicalDataRoot, aliasDataRoot, "dir");
    process.env.ZEROS_DATA_DIR = aliasDataRoot;
    let prepared: Awaited<ReturnType<HostExecutionBoundary["prepare"]>> | null =
      null;
    try {
      prepared = await new HostExecutionBoundary().prepare({
        executionId: "canonical-parent",
        actor: "agent-code",
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
      });
      const tracked = await prepared.spawn({
        command: process.execPath,
        args: ["-e", "process.stdout.write('ready\\n')"],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        stdio: "pipe",
      });
      const output = await new Promise<string>((resolve, reject) => {
        let value = "";
        tracked.stdout?.on("data", (chunk: Buffer | string) => {
          value += chunk.toString();
        });
        tracked.wait().then(
          () => resolve(value),
          (error) => reject(error),
        );
      });
      expect(output).toBe("ready\n");
    } finally {
      await prepared?.stopAndProve().catch(() => undefined);
      if (previousDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataRoot;
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("runs a local agent host and its descendants below normal CPU priority on request", async () => {
    if (process.platform === "win32") return;
    const prepared = await new HostExecutionBoundary().prepare({
      executionId: "below-normal-priority",
      actor: "agent-code",
      cwd: process.cwd(),
      workspaceRoot: process.cwd(),
    });
    const readPriority = async (
      args: string[],
      cpuPriority?: "below-normal",
    ): Promise<number> => {
      const tracked = await prepared.spawn({
        command: process.execPath,
        args,
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        stdio: "pipe",
        ...(cpuPriority ? { cpuPriority } : {}),
      });
      return await new Promise<number>((resolve, reject) => {
        let value = "";
        tracked.stdout?.on("data", (chunk: Buffer | string) => {
          value += chunk.toString();
        });
        tracked.wait().then(
          () => {
            const priority = value.trim();
            if (/^-?\d+$/.test(priority)) resolve(Number(priority));
            else reject(new Error("no priority reported: " + JSON.stringify(value)));
          },
          (error) => reject(error),
        );
      });
    };
    // A grandchild reports its niceness: tool commands an agent runs inherit
    // the host's priority.
    const grandchild = [
      "-e",
      "const {execFileSync}=require('node:child_process');process.stdout.write(execFileSync(process.execPath,['-e','process.stdout.write(String(require(\\'node:os\\').getPriority()))']).toString())",
    ];
    try {
      const own = (await import("node:os")).getPriority();
      expect(await readPriority(grandchild, "below-normal")).toBeGreaterThanOrEqual(
        Math.max(own, 10),
      );
      // Without the request (and with a target argument that merely looks
      // like the supervisor flag) priority is inherited unchanged.
      // Node reads options after `-e` as its own, so `--` hands the look-alike to the script.
      expect(
        await readPriority([...grandchild, "--", "--priority", "below-normal"]),
      ).toBe(own);
    } finally {
      await prepared.stopAndProve().catch(() => undefined);
    }
  });

  it("durably recovers a native process group after its owning engine crashes", async () => {
    if (process.platform === "win32") return;
    const dataRoot = await mkdtemp(path.join(tmpdir(), "zeros-host-recovery-"));
    const previousDataRoot = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = dataRoot;
    const deadOwnerPid = 2_147_483_647;
    let prepared: Awaited<ReturnType<HostExecutionBoundary["prepare"]>> | null =
      null;
    try {
      const boundary = new HostExecutionBoundary({
        projectRoot: process.cwd(),
        ownerProcessId: deadOwnerPid,
      });
      prepared = await boundary.prepare({
        executionId: "crashed-host-process",
        actor: "agent-code",
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
      });
      const tracked = await prepared.spawn({
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write(JSON.stringify([process.env.ZEROS_HOST_SUPERVISOR_FIXTURE, process.env.ELECTRON_RUN_AS_NODE]) + '\\n'); setInterval(() => {}, 1000)",
        ],
        cwd: process.cwd(),
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] =>
                typeof entry[1] === "string",
            ),
          ),
          ZEROS_HOST_SUPERVISOR_FIXTURE: "preserved",
          ELECTRON_RUN_AS_NODE: "target-value",
        },
        stdio: "pipe",
      });
      const firstLine = await new Promise<string>((resolve, reject) => {
        let output = "";
        const timer = setTimeout(
          () => reject(new Error("native target did not become ready")),
          2_000,
        );
        tracked.stdout?.on("data", (chunk: Buffer | string) => {
          output += chunk.toString();
          const newline = output.indexOf("\n");
          if (newline < 0) return;
          clearTimeout(timer);
          resolve(output.slice(0, newline));
        });
      });
      expect(JSON.parse(firstLine)).toEqual(["preserved", "target-value"]);

      const recovery = await new HostExecutionBoundary({
        projectRoot: process.cwd(),
      }).recoverStaleProcesses();

      expect(recovery).toEqual({
        discovered: 1,
        recovered: 1,
        active: 0,
        preserved: 0,
      });
      expect(() => process.kill(-tracked.pid, 0)).toThrow();
    } finally {
      await prepared?.stopAndProve().catch(() => undefined);
      if (previousDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataRoot;
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it("does not mistake a reused live pid for the generation's original engine", async () => {
    if (process.platform === "win32") return;
    const dataRoot = await mkdtemp(
      path.join(tmpdir(), "zeros-host-pid-reuse-"),
    );
    const previousDataRoot = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = dataRoot;
    let prepared: Awaited<ReturnType<HostExecutionBoundary["prepare"]>> | null =
      null;
    try {
      prepared = await new HostExecutionBoundary({
        projectRoot: process.cwd(),
      }).prepare({
        executionId: "reused-owner",
        actor: "agent-code",
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
      });
      const descriptor = path.join(
        dataRoot,
        "sessions",
        "reused-owner",
        "boundary",
        prepared.generation,
        "host-boundary.json",
      );
      const record = JSON.parse(await readFile(descriptor, "utf8")) as {
        ownerStartToken: string | null;
      };
      record.ownerStartToken = "different-boot:different-process";
      await writeFile(descriptor, JSON.stringify(record), { mode: 0o600 });

      await expect(
        new HostExecutionBoundary({
          projectRoot: process.cwd(),
        }).recoverStaleProcesses(),
      ).resolves.toEqual({
        discovered: 1,
        recovered: 1,
        active: 0,
        preserved: 0,
      });
    } finally {
      await prepared?.stopAndProve().catch(() => undefined);
      if (previousDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataRoot;
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it("preserves malformed native recovery evidence without blocking app startup", async () => {
    const dataRoot = await mkdtemp(
      path.join(tmpdir(), "zeros-host-malformed-"),
    );
    const previousDataRoot = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = dataRoot;
    try {
      const generation = path.join(
        dataRoot,
        "sessions",
        "malformed-host",
        "boundary",
        "host-malformed",
      );
      await mkdir(generation, { recursive: true });
      await writeFile(path.join(generation, "host-boundary.json"), "{}", {
        mode: 0o600,
      });

      await expect(
        new HostExecutionBoundary({
          projectRoot: process.cwd(),
        }).recoverStaleProcesses(),
      ).resolves.toEqual({
        discovered: 1,
        recovered: 0,
        active: 0,
        preserved: 1,
      });
      await expect(
        readFile(path.join(generation, "host-boundary.json"), "utf8"),
      ).resolves.toBe("{}");
    } finally {
      if (previousDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataRoot;
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
});
