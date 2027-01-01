import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMessage } from "@zeros/protocol/messages";
import { runSessionId } from "@zeros/protocol/run-actions";
import { expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { commandRunner } from "../workspace/commands";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { CLIENT_A, CLIENT_B, FakeRelay, NO_PROCESS, browserFrame, config } from "./worker-fixtures";

const descriptor = vi.hoisted(() => ({ root: "" }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    realpath: (path: string, ...args: []) => fs.realpath(path.startsWith("/proc/self/fd/") ? descriptor.root : path, ...args),
  };
});

vi.mock("node-pty", () => ({
  spawn: () => {
    let exit: ((result: { exitCode: number }) => void) | undefined;
    return {
      pid: NO_PROCESS, write() {}, resize() {}, pause() {}, resume() {}, kill() { exit?.({ exitCode: 0 }); },
      onData: () => ({ dispose() {} }),
      onExit: (listener: typeof exit) => {
        exit = listener;
        return { dispose() { exit = undefined; } };
      },
    };
  },
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it.each([
  ["published checkout", true],
  ["passive client arrives", true],
  ["local command starts", false],
  ["registered Run is live", false],
  ["registered Run starts mid-read", false],
  ["terminal is live", false],
  ["terminal opens mid-read", false],
  ["checkout becomes unpublished", false],
] as const)("checks automatic archive eligibility when %s", async (change, eligible) => {
  const { git, root, scope, state } = await repositoryFixture();
  descriptor.root = root;
  const withRun = change.startsWith("registered Run");
  const withTerminal = change.startsWith("terminal ");
  const liveBeforeRead = change === "registered Run is live" || change === "terminal is live";
  const action = { id: "dev", name: "Dev", command: "exec /bin/cat" };
  if (withRun) {
    await mkdir(join(root, ".zeros"));
    await writeFile(join(root, ".zeros/settings.toml"), '[[scripts.run_actions]]\nid = "dev"\nname = "Dev"\ncommand = "exec /bin/cat"\n');
    await git("add", "-f", ".zeros/settings.toml");
    await git("commit", "-m", "Configure Run");
  }
  const runId = runSessionId(root, action.id);
  const head = await git("rev-parse", "HEAD");
  const branch = scope.workspace.branch;
  const publishedRef = `refs/remotes/origin/${branch}`;
  await git("update-ref", publishedRef, head);
  const relay = Object.assign(new FakeRelay(), { localCommandsPending: 0 });
  const started = deferred();
  const release = deferred();
  const run = commandRunner(root);
  const worker = new CloudWorker({
    directory: state, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false, run: async (program, args, options) => {
      if (program === "git" && args[0] === "rev-list" && args.includes("--remotes=origin")) {
        started.resolve();
        await release.promise;
      }
      return run(program, args, options);
    } },
  });
  const idleReports = () => relay.frames.filter(frame => frame.t === "idle");
  let request: Promise<void> | undefined;
  try {
    worker.start();
    await relay.receive({ ...config, workspace: { ...scope.workspace, behavior: { archive_on_merge: true } } });
    await relay.receive({ t: "open", clientId: CLIENT_A });
    await expect.poll(() => idleReports().at(-1)).toEqual({ t: "idle", idle: true });
    expect(worker.runtimeCensus).toMatchObject({ clients: true, tools: false });
    if (change === "registered Run is live") {
      const start = browserFrame("WORKSPACE_REQUEST", { op: "workspace.startRun", params: { workspaceId: scope.workspace.id, actionId: action.id } });
      await relay.request(CLIENT_A, start);
      expect(relay.response(start.id)).toMatchObject({ result: { hasCommand: true, alreadyRunning: false } });
      expect(worker.runtimeCensus.terminals).toBe(true);
    }
    if (change === "terminal is live") {
      await relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "terminal" }));
      expect(relay.bridge("PTY_CREATED")).toHaveLength(1);
      expect(worker.runtimeCensus.terminals).toBe(true);
    }
    const frame = browserFrame("WORKSPACE_REQUEST", { op: "workspace.get", params: {
      workspaceId: scope.workspace.id, archiveCheck: true, mergedPullRequest: { head, branch },
    } });
    request = relay.request(CLIENT_A, frame);
    if (!liveBeforeRead) {
      await Promise.race([started.promise, request.then(() => { throw new Error("Archive request finished before the checkout read."); })]);
    }
    if (change === "registered Run starts mid-read") {
      // Finish a worker-owned launch inside the read window. A second relay request waits behind the archive hold.
      await worker["terminals"]!.startRun(root, action);
      expect(worker.runtimeCensus.terminals).toBe(true);
    }
    if (change === "terminal opens mid-read") {
      await worker["terminals"]!.handle(worker["clients"].get(CLIENT_A)!, createMessage({
        type: "PTY_CREATE", source: "browser", sessionId: "terminal",
      }));
      expect(relay.bridge("PTY_CREATED")).toHaveLength(1);
      expect(worker.runtimeCensus.terminals).toBe(true);
    }

    if (change === "passive client arrives") {
      await relay.receive({ t: "open", clientId: CLIENT_B, passive: true });
      expect(relay.bridge().some(row => row.clientId === CLIENT_B)).toBe(true);
    }
    if (change === "local command starts") {
      relay.localCommandsPending = 1;
      expect(worker.runtimeCensus.tools).toBe(true);
    }
    if (change === "checkout becomes unpublished") await git("update-ref", "-d", publishedRef, head);

    release.resolve();
    await request;
    const response = relay.response(frame.id);
    expect(response).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { archiveCheck: { eligible } } });
    expect((response as { result: { archiveCheck: { reason?: string } } }).result.archiveCheck.reason)
      .toBe(!eligible && change !== "checkout becomes unpublished" ? "busy" : undefined);
    if (withRun) {
      const info = browserFrame("WORKSPACE_REQUEST", { op: "workspace.runInfo", params: { workspaceId: scope.workspace.id, sessionIds: [runId] } });
      await relay.request(CLIENT_A, info);
      expect(relay.response(info.id)).toMatchObject({ result: { actions: { dev: { live: true, state: "running" } } } });
    }
    if (withRun || withTerminal) {
      await relay.request(CLIENT_A, browserFrame("PTY_KILL", { sessionId: withRun ? runId : "terminal" }));
      await expect.poll(() => worker.runtimeCensus.terminals).toBe(false);
      const retry = browserFrame("WORKSPACE_REQUEST", { op: "workspace.get", params: { workspaceId: scope.workspace.id, archiveCheck: true, mergedPullRequest: { head, branch } } });
      await relay.request(CLIENT_A, retry);
      expect(relay.response(retry.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { archiveCheck: { eligible: true } } });
    }
    expect(idleReports()).toEqual([{ t: "idle", idle: true }]);
  } finally {
    release.resolve();
    await request;
    await worker.dispose();
  }
});
