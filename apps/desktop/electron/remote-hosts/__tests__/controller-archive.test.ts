import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it } from "vitest";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import type { RemoteHostSession } from "../controller";
import { openSshCarrier } from "../ssh-carrier";
import { SSH, SSH_PIN, testController } from "./controller-fixtures";
import { relayingSsh } from "./fake-ssh";
import { reviewOnHost, startServedHost, waitConfirmed } from "./journey";

const ends: Array<() => unknown> = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
  await cleanUpHostProcesses();
});

it("archives a workspace on a served host, finds it among the archived ones, and brings it back", async () => {
  const flag = process.env.ZEROS_HOST_DEVICE_ADMISSION;
  process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
  ends.push(() => { if (flag === undefined) delete process.env.ZEROS_HOST_DEVICE_ADMISSION; else process.env.ZEROS_HOST_DEVICE_ADMISSION = flag; });
  const host = provisioned(), served = await startServedHost(host.profile), { hostId } = host.identity;
  ends.push(served.end);
  const dir = tempDir("zca-"), relay = relayingSsh(dir, host.profile, { askedProfile: path.join(dir, "asked") });
  fs.mkdirSync(path.join(dir, "controller"), { mode: 0o700 });
  let sshRuns = "";
  const start = (sealing?: typeof c.sealing) => testController(target => openSshCarrier(target, { sshPath: relay.path, agentSocket: null, sessionDirectory: sshRuns }), { dir: path.join(dir, "controller"), timeoutMs: 20_000, ...(sealing && { sealing }) });
  const c: Awaited<ReturnType<typeof testController>> = await start();
  sshRuns = c.profile.sshRuns;
  let code = "";
  const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async view => { code = view.code; return true; }, onWaiting: () => {} });
  await waitConfirmed(host.profile);
  expect(await reviewOnHost(host.profile, [code, "read create-workspace run-agent edit", "yes"])).toBe(0);
  expect(await pairing).toMatchObject({ ok: true });
  const connect = async ({ controller } = c): Promise<RemoteHostSession> => {
    const outcome = await controller.connect(hostId, { onEvent: () => {} });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.reading));
    ends.push(() => outcome.session.close());
    return outcome.session;
  };
  const session = await connect();
  const created = await session.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
  const { workspaceId } = created.result as { workspaceId: string }, there = { kind: "workspace" as const, hostId, workspaceId };
  const list = async (from: RemoteHostSession) => await from.read("workspace.list", undefined, { archived: true });

  expect(await session.read("workspace.list")).toEqual({ ok: true, result: { workspaces: [expect.not.objectContaining({ mayArchive: true })] } });
  expect(await list(session)).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId, mayArchive: true }], archived: [] } });
  expect(await session.operate("workspace.restore", { ...there, workspaceId: "00000000-0000-4000-8000-000000000000" }, {})).toMatchObject({ ok: false, reason: "unknown-workspace" });
  expect(await session.operate("workspace.archive", there, { confirmed: ["not a digest"] })).toMatchObject({ ok: false, reason: "invalid-params" });
  expect(await session.operate("workspace.archive", there, {})).toMatchObject({ ok: true, result: { workspaceId, archivedAt: expect.any(Number) } });

  // Read by the list and nowhere else, and "Undo" doesn't wait for that list.
  expect(await session.operate("workspace.restore", there, {})).toMatchObject({ ok: true, result: { workspaceId, conflicts: 0 } });
  expect(await session.read("workspace.get", there)).toMatchObject({ ok: true, result: { workspaceId } });
  expect(await session.operate("workspace.archive", there, {})).toMatchObject({ ok: true });
  expect(await list(session)).toMatchObject({ ok: true, result: { workspaces: [], archived: [{ workspaceId, mayRestore: true }] } });
  expect(await session.read("workspace.get", there)).toMatchObject({ ok: false, reason: "unknown-workspace" });
  session.close();

  // Another start of the app only knows it from the list.
  const later = await connect(await start(c.sealing));
  expect(await later.operate("workspace.restore", there, {})).toMatchObject({ ok: false, reason: "unknown-workspace" });
  expect(await list(later)).toMatchObject({ ok: true, result: { archived: [{ workspaceId }] } });
  expect(await later.operate("workspace.restore", there, {})).toMatchObject({ ok: true, result: { workspaceId } });
}, 90_000);
