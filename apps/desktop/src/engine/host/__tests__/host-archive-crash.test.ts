import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { getWorkspaceById, getWorkspaceLifecycle, getWorkspaceMeta, listWorkspaceLifecycles } from "../../git/state";
import { hostServeSteps, serveHost } from "../serve";
import {
  cleanUpHostProcesses, connectController, createRequest, git, gitWorktrees, KILLED, provisioned, remoteRequest, spawnHostProcess, stopAfterTest,
} from "./host-process-fixtures";

const CHILD = path.join(__dirname, "fixtures", "host-crash-child.ts");

afterEach(cleanUpHostProcesses);

/** What the process left on disk, and that the next start always goes forward from it. */
const POINTS = [
  { point: "archive-noted", folder: true }, { point: "archive-prepared", folder: true }, { point: "archive-moved", folder: false },
  { point: "archive-removed", folder: false }, { point: "last-note", folder: false },
  { point: "restore-noted", folder: false }, { point: "restore-before-add", folder: false }, { point: "restore-prepared", folder: true }, { point: "restore-worktree-created", folder: true },
  { point: "restore-work-applied", folder: true }, { point: "last-note", folder: true, restores: true },
];

describe("a host killed while it archives a workspace or brings it back", () => {
  for (const { point, folder, restores = point.startsWith("restore") } of POINTS) it(`finishes a ${restores ? "restore" : "archive"} after SIGKILL at ${point}`, async () => {
    const world = provisioned({ capabilities: ["read", "create-workspace", "edit"] });
    const start = async () => {
      const running = await serveHost(hostServeSteps({ root: world.profile }));
      let stopped = false;
      const stop = async () => { if (!stopped) { stopped = true; await running.stop(); } };
      stopAfterTest(stop);
      const { client, principal } = await connectController(running.services.transport.socketPath!, world.identity, world.issued);
      return { running, client, principal, stop };
    };
    const at = (principal: RemotePrincipal, operation: string, params = {}) => remoteRequest(principal, operation, { kind: "workspace", hostId: principal.hostId, workspaceId }, params);
    let workspaceId = "";

    const before = await start();
    const created = await before.client.call("operate", createRequest(before.principal, crypto.randomUUID()));
    ({ workspaceId } = created.result as { workspaceId: string });
    const native = before.running.profile.hostDb.prepare("SELECT native_workspace_id FROM remote_workspace_bindings").pluck().get() as string;
    const checkout = getWorkspaceById(native)!.path;
    fs.writeFileSync(path.join(checkout, "done.txt"), "committed\n");
    fs.writeFileSync(path.join(checkout, ".gitignore"), ".context/\n");
    git(checkout, "add", "."); git(checkout, "commit", "-q", "-m", "work");
    fs.writeFileSync(path.join(checkout, "new.txt"), "never added\n");
    fs.mkdirSync(path.join(checkout, ".context"), { recursive: true });
    fs.writeFileSync(path.join(checkout, ".context", "plan.md"), "ignored\n", { mode: 0o600 });
    if (restores) expect(await before.client.call("operate", at(before.principal, "workspace.archive"))).toMatchObject({ ok: true });
    await before.client.close();
    await before.stop();

    let socketPath = "";
    const host = await spawnHostProcess([process.execPath, "--import", "tsx", CHILD, world.profile, point], line => {
      if (!line.startsWith("{")) return false;
      ({ socketPath } = JSON.parse(line) as { socketPath: string });
      return true;
    });
    const { client, principal } = await connectController(socketPath, world.identity, world.issued);
    const request = at(principal, restores ? "workspace.restore" : "workspace.archive");
    client.send({ type: "operate", id: "it", ...request });
    expect(await host.exited).toBe(KILLED);
    await client.done;
    expect(client.frames.find(frame => frame.type === "result")).toBeUndefined();
    expect(fs.existsSync(checkout)).toBe(folder);
    // As if it had ended between Git's own step and the lock behind it.
    const locked = () => path.join(git(checkout, "rev-parse", "--absolute-git-dir"), "locked");
    if (restores && folder) fs.rmSync(locked());

    const after = await start();
    const list = async () => (await after.client.call("read", { request: { principal: after.principal, operation: "workspace.list", params: { archived: true } } })).result as
      { workspaces: { workspaceId: string }[]; archived: { workspaceId: string }[] };
    const shown = (rows: { workspaceId: string }[]) => rows.map(row => row.workspaceId);
    expect([listWorkspaceLifecycles(), getWorkspaceMeta(native, "host.archive.v1")]).toEqual([[], ""]);
    let { workspaces, archived } = await list();
    expect([shown(workspaces), shown(archived), fs.existsSync(checkout)]).toEqual(restores ? [[workspaceId], [], true] : [[], [workspaceId], false]);
    expect(await after.client.call("operate", request)).toEqual({ ok: false, reason: "outcome-unknown" });
    if (restores) expect(fs.readFileSync(locked(), "utf8")).toBe("Zeros workspace\n");
    // What it had moved aside goes as well.
    await vi.waitFor(() => expect(fs.readdirSync(path.dirname(checkout))).toEqual(restores ? [path.basename(checkout)] : []), { timeout: 5_000 });
    if (!restores) {
      expect(await after.client.call("operate", at(after.principal, "workspace.restore"))).toMatchObject({ ok: true, result: { conflicts: 0 } });
      ({ workspaces, archived } = await list());
      expect([shown(workspaces), shown(archived)]).toEqual([[workspaceId], []]);
    }
    expect(gitWorktrees(world.repo)).toEqual([checkout]);
    expect(["done.txt", "new.txt", ".context/plan.md"].map(name => fs.readFileSync(path.join(checkout, name), "utf8"))).toEqual(["committed\n", "never added\n", "ignored\n"]);
    expect(await after.client.call("read", { request: { principal: after.principal, operation: "git.status", destination: { kind: "workspace", hostId: principal.hostId, workspaceId } } })).toMatchObject({ ok: true });
    expect(getWorkspaceLifecycle(native)).toBeNull();
    expect(getWorkspaceMeta(native, "setup.restore.v1")).toEqual(expect.any(String));
    await after.client.close();
  }, 60_000);
});
