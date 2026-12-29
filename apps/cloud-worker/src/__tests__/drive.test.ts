import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { Agents } from "../agents";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { FakeRelay, config } from "./worker-fixtures";

it("sends a final agent edit after closing agents and before acknowledging stop", async () => {
  const { root, state, scope, git } = await repositoryFixture();
  const { start, ticket } = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
  const h = await start(),
    project = randomUUID(),
    drive = randomUUID(),
    privateId = randomUUID();
  const grant = {
    ticket: ticket([drive, privateId]),
    origin: await h.url(),
    expires: Date.now() + 3599000,
    drives: [
      { project, id: drive, kind: "project" },
      { project, id: privateId, kind: "private" },
    ],
  };
  const relay = Object.assign(new FakeRelay(), { driveTicket: vi.fn(async () => grant) });
  const worker = new CloudWorker({
    directory: state,
    transport: relay,
    prepareCheckout: async () => {},
    workspaceServices: { watch: false },
  });
  const folder = join(root, ".context/drive");
  try {
    worker.start();
    await relay.receive({ ...config, workspace: scope.workspace });
    expect(relay.driveTicket).not.toHaveBeenCalled();
    await relay.receive({ ...config, workspace: scope.workspace, drive: { project, private: true } });
    await expect.poll(() => existsSync(join(folder, ".zeros-drive"))).toBe(true);
    await expect.poll(() => existsSync(join(root, ".context/drive-private/.zeros-drive"))).toBe(true);
    expect(relay.driveTicket).toHaveBeenCalledTimes(1);
    expect(await git("check-ignore", ".context/drive/note", ".context/drive-private/note")).toContain("drive-private");
    const close = Agents.prototype.dispose;
    vi.spyOn(Agents.prototype, "dispose").mockImplementationOnce(async function (this: Agents) {
      await close.call(this);
      writeFileSync(join(folder, "last"), "final");
    });
    await relay.receive({ t: "stop", id: randomUUID(), archive: true });
    expect((await h.inspect(drive).stats()).counter).toBe(1);
  } finally {
    vi.restoreAllMocks();
    await worker.dispose();
    await h.close();
  }
}, 25000);

it("uses only the project root in a shared multi-repository workspace and renews one ticket", async () => {
  const { directory, root, state, scope } = await repositoryFixture();
  const { start, ticket } = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
  const h = await start(),
    project = randomUUID(),
    drive = randomUUID(),
    privateId = randomUUID();
  const origin = await h.url();
  const { CloudDrive } = await import("../drive");
  const { WorkspaceScope } = await import("../workspace/scope");
  const multi = new WorkspaceScope({
    ...scope.workspace,
    root: directory,
    repositories: [
      scope.workspace,
      { ...scope.workspace, repository: "x/second", checkoutPath: join(directory, "second") },
    ],
  });
  let count = 0;
  const issue = vi.fn(async () => ({
    ticket: ticket([drive, privateId]),
    origin,
    expires: Date.now() + (++count === 1 ? 11000 : 3600000),
    drives: [
      { project, id: drive, kind: "project" },
      { project, id: privateId, kind: "private" },
    ],
  }));
  const replica = new CloudDrive({ project, private: false }, multi, state, issue);
  try {
    replica.start();
    await expect.poll(() => existsSync(join(directory, ".context/drive/.zeros-drive"))).toBe(true);
    expect(existsSync(join(root, ".context/drive"))).toBe(false);
    expect(existsSync(join(directory, ".context/drive-private"))).toBe(false);
    await expect.poll(() => issue.mock.calls.length).toBe(2);
    expect(replica.busy).toBe(false);
    expect(replica.guide()).toContain("drive delete");
    expect(replica.guide()).toContain("Private Drive is available only");
    for (const path of ["--private", ".context/drive-private/", join(directory, ".context/drive-private")]) {
      await expect(
        replica.run(["drive", "list", path], "chat", new AbortController().signal, () => {}),
      ).rejects.toThrow("Private Drive is available only");
    }
  } finally {
    await replica.stop();
    await h.close();
  }
}, 20000);

it("keeps a refused save for restart, counts storage for one minute and logs only its count after 12 seconds", async () => {
  const { root, state, scope } = await repositoryFixture();
  const { start, ticket } = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
  const h = await start(),
    project = randomUUID(),
    drive = randomUUID(),
    origin = await h.url();
  const { CloudDrive } = await import("../drive");
  const lines: string[] = [];
  let now = 0;
  const make = (write: boolean) =>
    new CloudDrive(
      { project, private: false },
      scope,
      state,
      async () => ({
        ticket: ticket(drive, "a", { write }),
        origin,
        expires: Date.now() + 3600000,
        drives: [{ project, id: drive, kind: "project" }],
      }),
      (line) => lines.push(line),
      () => now,
    );
  const first = make(false),
    second = make(true);
  try {
    first.start();
    await expect.poll(() => existsSync(join(root, ".context/drive/.zeros-drive"))).toBe(true);
    writeFileSync(join(root, ".context/drive/sensitive-name"), "secret words");
    await expect.poll(() => first.busy).toBe(true);
    now = 60000;
    expect(first.busy).toBe(false);
    const t = performance.now();
    await first.stop(true);
    expect(performance.now() - t).toBeLessThan(13500);
    expect(lines).toEqual(["[drive] pending saves=1"]);
    second.start();
    await expect.poll(async () => (await h.inspect(drive).stats()).counter).toBe(1);
  } finally {
    await first.stop();
    await second.stop();
    await h.close();
  }
}, 30000);

it("keeps private commands in the owner's Drive and never interprets an addition as a path", async () => {
  const { root, state, scope } = await repositoryFixture();
  const { start, ticket } = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
  const h = await start(),
    project = randomUUID(),
    primary = randomUUID(),
    personal = randomUUID();
  const { CloudDrive } = await import("../drive");
  const replica = new CloudDrive({ project, private: true }, scope, state, async () => ({
    ticket: ticket([primary, personal]),
    origin: await h.url(),
    expires: Date.now() + 3600000,
    drives: [
      { project, id: primary, kind: "project" },
      { project, id: personal, kind: "private" },
    ],
  }));
  const run = (...args: string[]) => replica.run(["drive", ...args], "chat", new AbortController().signal, () => {});
  try {
    replica.start();
    await expect.poll(() => existsSync(join(root, ".context/drive-private/.zeros-drive"))).toBe(true);
    await replica.waitForOpening();
    await run("--private", "add", "mine", "text");
    await run("add", "shared", ".context/drive-private/");
    await expect.poll(() => run("list", ".context/drive-private")).toMatchObject({ files: [{ path: "mine" }] });
    await expect.poll(() => run("list")).toMatchObject({ files: [{ path: "shared" }] });
  } finally {
    await replica.stop();
    await h.close();
  }
});
