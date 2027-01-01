import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FakeBoat } from "./__fixtures__/boat-fake.js";
import { diskSettled, homeDiskCommand, stopKeepingWrites } from "./boat-disk.js";

/** A running machine on the fake, and the sleeps a helper asked for, in order. */
async function running() {
  const boat = new FakeBoat(() => 1_000), sleeps: number[] = [];
  const { sandboxId } = await boat.create({ kind: "base-build", key: "k", name: "m", env: {} });
  return { boat, sandboxId, wait: { sleep: async (ms: number) => { sleeps.push(ms); } }, sleeps };
}

describe("stopping a machine so its archive holds its writes", () => {
  it("holds when nothing was in progress and the stop's own attempt completed", async () => {
    const { boat, sandboxId, wait } = await running();
    expect(await stopKeepingWrites(boat, sandboxId, wait)).toMatchObject({ holds: true, failed: false, status: "completed" });
  });

  it("does not hold when a failed attempt is reported for one read right after the stop: it reads at once", async () => {
    const { boat, sandboxId, wait, sleeps } = await running();
    boat.attemptAtStop = { inProgressReads: 0, failedReads: 1 };
    const inspects = () => boat.calls.filter(call => call.op === "inspect").length;
    expect(await stopKeepingWrites(boat, sandboxId, wait)).toMatchObject({ holds: false, failed: true });
    // The read before the stop, then the first read after it with no sleep between.
    expect(inspects()).toBeGreaterThanOrEqual(2);
    expect(sleeps[0] ?? 0).toBeLessThanOrEqual(300);
  });

  it("does not hold when an attempt began between the last read and the stop, though none is reported failed", async () => {
    const { boat, sandboxId, wait } = await running();
    boat.attemptAtStop = { inProgressReads: 1, failedReads: 0 };
    expect(await stopKeepingWrites(boat, sandboxId, wait)).toMatchObject({ holds: false, failed: false });
  });

  it("counts the stop as failed when the wait before it gives up on an attempt in progress, or on a machine never hydrated", async () => {
    const attempt = await running();
    attempt.boat.beginSnapshotAttempt(attempt.sandboxId);
    expect(await stopKeepingWrites(attempt.boat, attempt.sandboxId, { ...attempt.wait, reads: 3 })).toMatchObject({ holds: false, failed: true });
    const restoring = await running();
    restoring.boat.machine(restoring.sandboxId)!.hydrateReads = 100;
    expect(await stopKeepingWrites(restoring.boat, restoring.sandboxId, { ...restoring.wait, reads: 3 })).toMatchObject({ holds: false, failed: true });
  });

  it("waits out an attempt in progress and a restore before the stop, then holds", async () => {
    const { boat, sandboxId, wait, sleeps } = await running();
    boat.machine(sandboxId)!.hydrateReads = 2;
    boat.beginSnapshotAttempt(sandboxId, 3);
    expect(await stopKeepingWrites(boat, sandboxId, wait)).toMatchObject({ holds: true, failed: false });
    expect(sleeps.length).toBeGreaterThan(0);
    expect(await diskSettled(boat, (await boat.create({ kind: "base-build", key: "k2", name: "m2", env: {} })).sandboxId, wait)).toBe("settled");
  });

  describe("with patience (a build: nobody waits on it)", () => {
    const MINUTE = 60_000, total = (sleeps: number[]) => sleeps.reduce((sum, ms) => sum + ms, 0);

    it("waits on while an attempt is really in progress for minutes, and stops once it completed", async () => {
      const { boat, sandboxId, wait, sleeps } = await running();
      boat.beginSnapshotAttempt(sandboxId, 70);
      expect(await diskSettled(boat, sandboxId, { ...wait, patience: { leftMs: 15 * MINUTE } })).toBe("settled");
      expect(total(sleeps)).toBeGreaterThan(3 * MINUTE);
      boat.beginSnapshotAttempt(sandboxId, 70);
      expect(await stopKeepingWrites(boat, sandboxId, { ...wait, patience: { leftMs: 15 * MINUTE } })).toMatchObject({ holds: true, failed: false });
    });

    it("waits for a machine that is hydrated minutes later", async () => {
      const { boat, sandboxId, wait, sleeps } = await running();
      boat.machine(sandboxId)!.hydrateReads = 60;
      expect(await diskSettled(boat, sandboxId, { ...wait, patience: { leftMs: 15 * MINUTE } })).toBe("settled");
      expect(total(sleeps)).toBeGreaterThan(2 * MINUTE);
    });

    it("waits while the machine is archiving for minutes, and while it is archived before its attempt completed", async () => {
      const { boat, sandboxId, wait } = await running();
      boat.archivingReads = 90;
      expect(await stopKeepingWrites(boat, sandboxId, { ...wait, patience: { leftMs: 15 * MINUTE } })).toMatchObject({ holds: true, newAttempts: 1 });
      const at = (ms: number) => new Date(ms), reads = [{ state: "running", at: 1, status: "completed" }, { state: "archived", at: 2, status: "in_progress" },
        { state: "archived", at: 2, status: "completed" }];
      const inspect = async () => { const read = reads.shift()!; return { name: null, state: read.state, hydrated: true, snapshotAttemptAt: at(read.at), snapshotStatus: read.status }; };
      expect(await stopKeepingWrites({ inspect, stop: async () => {} }, "m", { ...wait, patience: { leftMs: MINUTE } })).toMatchObject({ holds: true, status: "completed" });
    });

    it("gives up at its limit, which every wait of one save shares", async () => {
      const { boat, sandboxId, wait, sleeps } = await running(), patience = { leftMs: 2 * MINUTE };
      boat.beginSnapshotAttempt(sandboxId);
      expect(await diskSettled(boat, sandboxId, { ...wait, patience })).toBe("timeout");
      expect(patience.leftMs).toBe(0);
      expect(total(sleeps)).toBeLessThanOrEqual(2 * MINUTE + 30_000);
      const spent = sleeps.length;
      expect(await stopKeepingWrites(boat, sandboxId, { ...wait, patience })).toMatchObject({ holds: false, failed: true });
      expect(total(sleeps.slice(spent))).toBeLessThanOrEqual(33_000);
    });

    it("counts an attempt that is only queued as one under way", async () => {
      const { wait } = await running(), statuses = ["queued", "in_progress", "completed"];
      const inspect = async () => ({ name: null, state: "running", hydrated: true, snapshotAttemptAt: new Date(1), snapshotStatus: statuses.shift()! });
      expect(await diskSettled({ inspect }, "m", { ...wait, patience: { leftMs: MINUTE } })).toBe("settled");
      expect(statuses).toEqual([]);
    });

    it("waits while Boat refuses the stop and tries its save again, and never calls such a stop good", async () => {
      const { boat, sandboxId, wait } = await running();
      boat.refuseNextStop = { reads: 60, then: "stops" };
      expect(await stopKeepingWrites(boat, sandboxId, { ...wait, patience: { leftMs: 15 * MINUTE } })).toMatchObject({ holds: false, failed: true });
      await boat.resume(sandboxId);
      boat.refuseNextStop = { reads: 60, then: "failed" };
      await expect(stopKeepingWrites(boat, sandboxId, { ...wait, patience: { leftMs: 15 * MINUTE } })).rejects.toMatchObject({ code: "provider_stop_incomplete" });
    });

    it("tells what each read said, so a wait that gives up can be explained", async () => {
      const { boat, sandboxId, wait } = await running(), seen: unknown[] = [];
      boat.beginSnapshotAttempt(sandboxId);
      await diskSettled(boat, sandboxId, { ...wait, reads: 2, seen: read => { seen.push(read.snapshotStatus); } });
      expect(seen).toEqual(["in_progress", "in_progress"]);
    });
  });

  it("takes a refused stop as before without patience: unconfirmed at once", async () => {
    const { boat, sandboxId, wait, sleeps } = await running();
    boat.refuseNextStop = { reads: 60, then: "stops" };
    await expect(stopKeepingWrites(boat, sandboxId, wait)).rejects.toMatchObject({ code: "provider_stop_incomplete" });
    expect(sleeps).toEqual([]);
  });

  it("waits no longer than before without patience: a person's sleep, a restore and a refused boot", async () => {
    const { boat, sandboxId, wait, sleeps } = await running();
    boat.beginSnapshotAttempt(sandboxId, 31);
    expect(await diskSettled(boat, sandboxId, wait)).toBe("timeout");
    expect(sleeps).toEqual(Array(29).fill(1_000));
    sleeps.length = 0;
    boat.beginSnapshotAttempt(sandboxId);
    expect(await stopKeepingWrites(boat, sandboxId, { ...wait, reads: 15, archiveReads: 12, archiveIntervalMs: 5_000 })).toMatchObject({ holds: false, failed: true });
    expect(sleeps.slice(0, 15)).toEqual([...Array(14).fill(1_000), 300]);
    const slow = await running();
    slow.boat.archivingReads = 90;
    await expect(stopKeepingWrites(slow.boat, slow.sandboxId, { ...slow.wait, reads: 15, archiveReads: 12, archiveIntervalMs: 5_000 })).rejects.toMatchObject({ code: "provider_stop_incomplete" });
  });
});

describe("the command that waits for the real home folder, in a real shell", () => {
  /** `stat` answers these in turn, the last one from then on ("" fails), and `sleep` takes no time. */
  const run = (names: string[], seconds = 20) => {
    const bin = mkdtempSync(path.join(tmpdir(), "zeros-home-disk-"));
    try {
      const tool = (name: string, body: string) => { writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(path.join(bin, name), 0o755); };
      names.forEach((name, index) => writeFileSync(path.join(bin, `answer${index}`), name));
      tool("stat", `[ "$*" = "-f -c %T -- /home/user" ] && [ "$PWD" = / ] || exit 9
n=$(cat ${bin}/asked 2>/dev/null || echo 0); echo $((n + 1)) > ${bin}/asked
[ "$n" -lt ${names.length} ] || n=${names.length - 1}
[ -s ${bin}/answer$n ] && cat ${bin}/answer$n`);
      tool("sleep", ":");
      const said = execFileSync("sh", ["-c", homeDiskCommand("/home/user", seconds)], { encoding: "utf8", cwd: tmpdir(), env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      return said.replace(/ \d+\n$/, "");
    } finally { rmSync(bin, { recursive: true, force: true }); }
  };

  it.each([
    ["ends at the switch", ["fuseblk", "fuseblk", "ext2/ext3"], "real fuseblk ext2/ext3"],
    ["ends at once when the real one is there", ["xfs"], "real xfs xfs"],
    ["takes a name without a word for it", ["fuseblk", "UNKNOWN (0x2011bab0)"], "real fuseblk UNKNOWN_(0x2011bab0)"],
    ["does not end between the two, with neither in its place", ["fuseblk", "overlayfs", "", "ext2/ext3"], "real fuseblk ext2/ext3"],
  ])("%s", (_name, names, said) => { expect(run(names)).toBe(`zeros-home-disk ${said}`); });

  it.each([["fuse.lazy", "fuse.lazy"], ["fuseblk", "fuseblk"], ["", "unread"]])("ends at its limit while it reads %j", (name, said) => {
    expect(run([name], 0)).toBe(`zeros-home-disk loading ${said} ${said}`);
  });
});
