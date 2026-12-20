import { randomUUID } from "node:crypto";
import * as path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { listWorkspaceLifecycles } from "../../git/state";
import { hostProfileLayout } from "../profile";
import { hostServeSteps, serveHost } from "../serve";
import {
  branches, cleanUpHostProcesses, connectController, createRequest, gitWorktrees, provisioned, spawnHostProcess, stopAfterTest,
  type ProvisionedHost,
} from "./host-process-fixtures";
import { describeDirectHost } from "./profile-fixtures";

const CHILD = path.join(__dirname, "fixtures", "host-crash-child.ts");

afterEach(cleanUpHostProcesses);

/** The real host process, killing itself at `point`; resolves once it admits controllers. */
async function spawnHost(profile: string, point: string) {
  let socketPath = "";
  const host = await spawnHostProcess([process.execPath, "--import", "tsx", CHILD, profile, point], line => {
    if (!line.startsWith("{")) return false;
    socketPath = (JSON.parse(line) as { socketPath: string }).socketPath;
    return true;
  });
  return { ...host, socketPath };
}

/** Each point, with what the dead process left on disk: the journal phase, Git's worktrees and branches, the binding and the receipt. */
const CRASH_POINTS = [
  { point: "prepared", converges: "rolled-back", left: { phase: "prepared", worktrees: 0, branches: 2, bound: false } },
  { point: "branch-created", converges: "rolled-back", left: { phase: "branch-created", worktrees: 1, branches: 2, bound: false } },
  { point: "worktree-created", converges: "rolled-back", left: { phase: "worktree-created", worktrees: 1, branches: 2, bound: false } },
  { point: "work-applied", converges: "bound", left: { phase: "work-applied", worktrees: 1, branches: 2, bound: false } },
  { point: "published", converges: "bound", left: { phase: null, worktrees: 1, branches: 2, bound: false } },
  { point: "bound", converges: "bound", left: { phase: null, worktrees: 1, branches: 2, bound: true } },
] as const;

/** Read-only look at what the killed process committed, before anything restarts. */
function leftBehind(world: ProvisionedHost, operationId: string) {
  const layout = hostProfileLayout(world.profile);
  const engine = new Database(path.join(layout.dataDir, "zeros.db"), { readonly: true });
  const host = new Database(path.join(layout.dataDir, "host.db"), { readonly: true });
  try {
    const journal = engine.prepare("SELECT phase FROM workspace_lifecycle_journal").all() as Array<{ phase: string }>;
    const receipt = host.prepare("SELECT state FROM remote_receipts WHERE operation_id = ?").get(operationId) as { state: string };
    const bound = (host.prepare("SELECT COUNT(*) AS n FROM remote_workspace_bindings").get() as { n: number }).n > 0;
    return {
      phase: journal.length ? journal.map(row => row.phase).join(",") : null,
      worktrees: gitWorktrees(world.repo).length,
      branches: branches(world.repo).length,
      bound,
      receipt: receipt.state,
    };
  } finally {
    engine.close();
    host.close();
  }
}

describeDirectHost("a host killed during a workspace create", () => {
  for (const { point, converges, left } of CRASH_POINTS) {
    it(`converges after SIGKILL at ${point}: Git and the database agree, and the receipt reports outcome unknown`, async () => {
      const world = provisioned();
      const host = await spawnHost(world.profile, point);
      const { client, principal } = await connectController(host.socketPath, world.identity, world.issued);
      const operationId = randomUUID();
      const request = createRequest(principal, operationId);
      client.send({ type: "operate", id: "create", ...request });
      expect(await host.exited).toBe("SIGKILL");
      await client.done;
      expect(client.frames.find(frame => frame.type === "result")).toBeUndefined();
      expect(leftBehind(world, operationId)).toEqual({ ...left, receipt: "accepted" });

      await expectConverged(world, principal, operationId, request, converges, "unknown");
    }, 60_000);
  }

  it("replays the stored outcome when killed after the create settled", async () => {
    const world = provisioned();
    const host = await spawnHost(world.profile, "settled");
    const { client, principal } = await connectController(host.socketPath, world.identity, world.issued);
    const operationId = randomUUID();
    const request = createRequest(principal, operationId);
    const created = await client.call("operate", request);
    expect(created).toMatchObject({ ok: true });
    host.child.kill("SIGKILL");
    expect(await host.exited).toBe("SIGKILL");

    await expectConverged(world, principal, operationId, request, "bound", "succeeded", created.result);
  }, 60_000);
});

/**
 * Restarts the profile in this process and checks it converged: no journal
 * left, Git's worktrees and branches match the database's workspaces, the
 * reservation is bound or abandoned, the receipt is settled as expected, the
 * same operation id replays and a changed payload under it is refused.
 */
async function expectConverged(
  world: ProvisionedHost,
  crashed: RemotePrincipal,
  operationId: string,
  request: ReturnType<typeof createRequest>,
  converges: "rolled-back" | "bound",
  receiptState: "unknown" | "succeeded",
  storedResult?: unknown,
) {
  const running = await serveHost(hostServeSteps({ root: world.profile }));
  stopAfterTest(() => running.stop());
  const { db, hostDb } = running.profile;
  expect(running.profile.identity).toEqual(world.identity);

  expect(listWorkspaceLifecycles()).toEqual([]);
  const rows = db.prepare("SELECT id, path, branch FROM workspaces WHERE repo_root = ? AND archived_at IS NULL ORDER BY path")
    .all(world.repo) as Array<{ id: string; path: string; branch: string }>;
  expect(gitWorktrees(world.repo)).toEqual(rows.map(row => row.path));
  expect(branches(world.repo)).toEqual(["main", ...rows.map(row => row.branch)].sort());

  const reservation = hostDb.prepare("SELECT workspace_id, native_workspace_id, abandoned_at FROM remote_workspace_reservations WHERE operation_id = ?")
    .get(operationId) as { workspace_id: string; native_workspace_id: string; abandoned_at: number | null };
  const bindings = hostDb.prepare("SELECT workspace_id, native_workspace_id FROM remote_workspace_bindings").all();
  if (converges === "bound") {
    expect(rows.map(row => row.id)).toEqual([reservation.native_workspace_id]);
    expect(reservation.abandoned_at).toBeNull();
    expect(bindings).toEqual([{ workspace_id: reservation.workspace_id, native_workspace_id: reservation.native_workspace_id }]);
  } else {
    expect(rows).toEqual([]);
    expect(reservation.abandoned_at).not.toBeNull();
    expect(bindings).toEqual([]);
  }
  const receipt = hostDb.prepare("SELECT state FROM remote_receipts WHERE operation_id = ?").get(operationId) as { state: string };
  expect(receipt.state).toBe(receiptState);

  // The same controller, on its unchanged grant, retries over the restarted host.
  const { client, principal } = await connectController(running.services.transport.socketPath!, world.identity, world.issued);
  expect(principal).toEqual(crashed);
  const replay = await client.call("operate", request);
  if (receiptState === "unknown") expect(replay).toEqual({ ok: false, reason: "outcome-unknown" });
  else expect(replay).toEqual({ ok: true, result: storedResult, replayed: true });
  expect(await client.call("operate", createRequest(principal, operationId, { prompt: "something else" })))
    .toEqual({ ok: false, reason: "payload-changed" });
  // Nothing ran again: still at most the one workspace.
  expect(gitWorktrees(world.repo)).toEqual(rows.map(row => row.path));
  await client.close();
}
