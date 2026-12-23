import { afterEach, describe, expect, it, vi } from "vitest";
import type {PreparedBoundary} from "../../../containment/types";

import {
  spawnContainedClaudeProcess,
  terminateContainedClaudeProcess,
  type ContainedClaudeProcess,
} from "../contained-process";

const trackedProcesses: ContainedClaudeProcess[] = [];

afterEach(async () => {
  await Promise.allSettled(
    trackedProcesses.splice(0).map((tracked) =>
      terminateContainedClaudeProcess(tracked, { graceMs: 0 }),
    ),
  );
});

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "Claude territory process supervision",
  () => {
    it("routes SDK kill escalation through the cloud lifetime owner",async()=>{
      let release!:()=>void;
      const held=new Promise<void>(resolve=>{release=resolve;});
      let tracked!:ContainedClaudeProcess;
      const stop=vi.fn(async()=>{await held;tracked.child.kill("SIGKILL");await tracked.exited;});
      const boundary={wrapSpawn:(request:unknown)=>request,trackProcess:()=>({requiresOwnedSignals:true,stopAndProve:stop})} as unknown as PreparedBoundary;
      const sdk=spawnContainedClaudeProcess({command:process.execPath,args:["-e","setInterval(()=>{},1000)"],env:process.env,signal:new AbortController().signal},
        {onSpawn:value=>{tracked=value;trackedProcesses.push(value);},onStderr:()=>{}},boundary);
      const rawKill=vi.spyOn(tracked.child,"kill");
      try{sdk.kill("SIGTERM");sdk.kill("SIGKILL");expect(stop).toHaveBeenCalledOnce();expect(rawKill).not.toHaveBeenCalled();}
      finally{release();await terminateContainedClaudeProcess(tracked,{graceMs:0});}
    });
    it("starts Claude on Windows inside a host's boundary, which then ends it whole, and never without one", async () => {
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      let tracked!: ContainedClaudeProcess;
      const stop = vi.fn(async () => { tracked.child.kill("SIGKILL"); await tracked.exited; });
      const boundary = { wrapSpawn: (request: unknown) => request, trackProcess: () => ({ stopAndProve: stop }) } as unknown as PreparedBoundary;
      const start = (within?: PreparedBoundary) => spawnContainedClaudeProcess(
        { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: process.env, signal: new AbortController().signal },
        { onSpawn: value => { tracked = value; trackedProcesses.push(value); }, onStderr: () => {} }, within);
      try {
        expect(() => start()).toThrow("unsupported on win32");
        const sdk = start(boundary), kill = vi.spyOn(tracked.child, "kill");
        // The SDK gives up on it by itself.
        sdk.kill("SIGKILL");
        expect([stop.mock.calls.length, kill.mock.calls]).toEqual([1, [["SIGKILL"]]]);
        await terminateContainedClaudeProcess(tracked);
        expect(tracked.child.signalCode).toBe("SIGKILL");
      } finally { platform.mockRestore(); }
    });
    it("kills and verifies a query process group with a live descendant", async () => {
      const abort = new AbortController();
      let tracked: ContainedClaudeProcess | undefined;
      let output = "";
      const child = spawnContainedClaudeProcess(
        {
          command: process.execPath,
          args: [
            "-e",
            `const { spawn } = require("node:child_process");
             const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
             process.stdout.write(String(child.pid) + "\\n");
             setInterval(() => {}, 1000);`,
          ],
          env: process.env,
          signal: abort.signal,
        },
        {
          onSpawn: (value) => {
            tracked = value;
            trackedProcesses.push(value);
          },
          onStderr: () => undefined,
        },
      );
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (data: string) => {
        output += data;
      });
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("descendant pid was not reported")),
          2_000,
        );
        const poll = () => {
          if (/^\d+\n/.test(output)) {
            clearTimeout(deadline);
            resolve();
          } else {
            setTimeout(poll, 10);
          }
        };
        poll();
      });

      const descendantPid = Number.parseInt(output, 10);
      expect(tracked).toBeDefined();
      await terminateContainedClaudeProcess(tracked!, { graceMs: 0 });
      expect(() => process.kill(descendantPid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
    });

    it("honors the SDK's forwarded abort signal", async () => {
      const abort = new AbortController();
      let tracked: ContainedClaudeProcess | undefined;
      spawnContainedClaudeProcess(
        {
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
          env: process.env,
          signal: abort.signal,
        },
        {
          onSpawn: (value) => {
            tracked = value;
            trackedProcesses.push(value);
          },
          onStderr: () => undefined,
        },
      );
      abort.abort();
      await tracked!.termination;
      expect(tracked!.child.exitCode ?? tracked!.child.signalCode).not.toBeNull();
    });
  },
);
