import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { Agents } from "../agents";
import { workspaceAgentInstructions } from "../workspace/agent-instructions";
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
  const relay = Object.assign(new FakeRelay(), {
    readyRuntime: vi.fn(async () => {}),
    driveTicket: vi.fn(async () => grant),
  });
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
    expect(relay.readyRuntime.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      relay.driveTicket.mock.invocationCallOrder[0],
    );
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

it("stays without a Drive until the server names a project", async () => {
  const { root, state, scope, git } = await repositoryFixture();
  const relay = Object.assign(new FakeRelay(), { readyRuntime: vi.fn(async () => {}), driveTicket: vi.fn() });
  const worker = new CloudWorker({
    directory: state,
    transport: relay,
    prepareCheckout: async () => {},
    workspaceServices: { watch: false },
  });
  const exclude = async () => readFileSync(join(root, await git("rev-parse", "--git-path", "info/exclude")), "utf8");
  const before = await exclude();
  try {
    worker.start();
    await relay.receive({ ...config, workspace: scope.workspace });
    await relay.receive({ ...config, loginRevision: "1", workspace: scope.workspace });
    await expect.poll(() => relay.readyRuntime.mock.calls.length).toBe(2);
    const { agents } = worker as unknown as { agents: Agents };
    const instructions = await agents.instructions!();
    expect(instructions).toBe(await workspaceAgentInstructions(scope, async () => ({ targetBranch: "main" })));
    expect(instructions).not.toMatch(/drive/i);
    expect(relay.driveTicket).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".context/drive"))).toBe(false);
    expect(existsSync(join(dirname(state), "drive"))).toBe(false);
    expect(await exclude()).toBe(before);
  } finally {
    await worker.dispose();
  }
});

it("uses only the project root in a shared multi-repository workspace", async () => {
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
    expect(issue).toHaveBeenCalledTimes(1);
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

it.each(["shared", "clock", "opening", "plan"])(
  "keeps the project available during %s",
  async (scenario) => {
    const { root, state, scope } = await repositoryFixture();
    const { start, ticket } = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
    const h = await start(),
      project = randomUUID(),
      primary = randomUUID(),
      personal = randomUUID();
    const { CloudDrive } = await import("../drive");
    const real = Date.now;
    let privateAllowed = true;
    const issue = vi.fn(async () => {
      const expires = real() + 3599000;
      const drives = [{ project, id: primary, kind: "project" }];
      if (privateAllowed) drives.push({ project, id: personal, kind: "private" });
      return {
        origin: await h.url(),
        ticket: ticket(
          drives.map((d) => d.id),
          "cloud",
          { expires, revision: 2 },
        ),
        expires,
        drives,
      };
    });
    const replica = new CloudDrive({ project, private: true }, scope, state, issue);
    const file = (name: string) => join(root, ".context/drive", name);
    try {
      if (scenario === "clock") vi.spyOn(Date, "now").mockImplementation(() => real() + 7200000);
      replica.start();
      if (scenario === "opening") {
        expect(replica.guide()).toContain("MEMORY.md if");
        expect(replica.guide()).not.toContain("Create it");
      }
      await expect.poll(() => existsSync(file(".zeros-drive")), { timeout: 4000 }).toBe(true);
      await replica.waitForOpening();
      if (scenario === "shared") {
        privateAllowed = false;
        await h.inspect(personal).revoke("cloud", 2);
        await new Promise((resolve) => setTimeout(resolve, 300));
        writeFileSync(file("note"), "still working");
        await expect.poll(async () => (await h.inspect(primary).stats()).counter, { timeout: 4000 }).toBe(1);
        expect(replica.guide()).toContain("Private Drive is available only");
        expect(issue).toHaveBeenCalledTimes(1);
        const now = performance.now.bind(performance);
        vi.spyOn(performance, "now").mockImplementation(() => now() + 31000);
        replica.start();
        await expect.poll(() => issue.mock.calls.length).toBe(2);
        await expect.poll(() => replica.available).toBe(true);
        writeFileSync(file("later"), "after the new grant");
        await expect.poll(async () => (await h.inspect(primary).stats()).counter).toBe(2);
      }
      if (scenario === "plan") {
        writeFileSync(file("note"), "read me");
        await expect.poll(async () => (await h.inspect(primary).stats()).counter).toBe(1);
        const readOnly = () => {
          throw Error("plan");
        };
        const run = (cmd: string) =>
          replica.run(["drive", cmd, "note"], "plan", new AbortController().signal, readOnly);
        await expect
          .poll(() => replica.run(["drive", "list"], "plan", new AbortController().signal, readOnly))
          .toMatchObject({ files: [{ path: "note" }] });
        await expect(run("get")).resolves.toMatchObject({ local: true });
        await expect(run("delete")).rejects.toThrow("plan");
      }
      if (scenario === "clock") {
        await new Promise((resolve) => setTimeout(resolve, 2100));
        expect(issue).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.restoreAllMocks();
      await replica.stop();
      await h.close();
    }
  },
  15000,
);

it("logs the first refusal once and backs off through a long startup", async () => {
  const { scope, state } = await repositoryFixture();
  const { CloudDrive } = await import("../drive");
  const lines: string[] = [];
  const issue = vi.fn(async () => ({ refused: 401 }));
  const d = new CloudDrive({ project: randomUUID(), private: false }, scope, state, issue, (s) => lines.push(s));
  vi.useFakeTimers();
  try {
    d.start();
    for (const [i, delay] of [2000, 5000, 15000, 60000, 600000, 600000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(issue).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(issue).toHaveBeenCalledTimes(7);
    expect(lines).toEqual(["[drive] ticket refused (401)"]);
  } finally {
    vi.useRealTimers();
    await d.stop();
  }
});

it("switches project identities without sending the old folder to the new room or asking twice in 30 seconds", async () => {
  const { root, state, scope } = await repositoryFixture();
  const { start, ticket } = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
  const h = await start(),
    project = randomUUID(),
    origin = await h.url(),
    first = randomUUID(),
    next = randomUUID();
  const { CloudDrive } = await import("../drive");
  let id = first;
  const issue = vi.fn(async () => ({
    origin,
    expires: Date.now() + 3600000,
    ticket: ticket(id),
    drives: [{ id, project, kind: "project" }],
  }));
  const d = new CloudDrive({ project, private: false }, scope, state, issue);
  const folder = join(root, ".context/drive");
  const current = () => readFileSync(join(folder, ".zeros-drive"), "utf8").trim();
  const now = performance.now.bind(performance);
  let ahead = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now() + ahead);
  try {
    d.start();
    await expect.poll(current).toBe(first);
    writeFileSync(join(folder, "old"), "old bytes");
    id = next;
    d.start();
    expect(issue).toHaveBeenCalledTimes(1);
    ahead += 31000;
    d.start();
    await expect.poll(current, { timeout: 3000 }).toBe(next);
    expect(existsSync(join(folder, "old"))).toBe(false);
    id = first;
    ahead += 31000;
    d.start();
    await expect.poll(current).toBe(first);
    expect(readFileSync(join(folder, "old"), "utf8")).toBe("old bytes");
    expect((await h.inspect(next).stats()).counter).toBe(0);
  } finally {
    vi.restoreAllMocks();
    await d.stop();
    await h.close();
  }
}, 15000);
