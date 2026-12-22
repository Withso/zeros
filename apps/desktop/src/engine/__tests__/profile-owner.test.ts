import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { claimProfile, inspectProfileOwner, ProfileOwnerError } from "../profile-owner";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zeros-owner-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("one writer per physical data directory", () => {
  it.each(["sidecar", "service", "host"] as const)("fences every competing launcher behind %s", mode => {
    const root = fixture();
    const data = join(root, "data");
    const owner = claimProfile(data, mode);
    try {
      expect(inspectProfileOwner(data)).toMatchObject({ mode, pid: process.pid, bootId: owner.bootId });
      for (const other of ["sidecar", "service", "host"] as const)
        expect(() => claimProfile(data, other)).toThrow(ProfileOwnerError);
      if (process.platform !== "win32") {
        symlinkSync(data, join(root, "alias"));
        expect(() => claimProfile(join(root, "alias"), mode)).toThrow(ProfileOwnerError);
      }
    } finally { owner.release(); }
    expect(inspectProfileOwner(data)).toBeNull();
    claimProfile(data, mode).release();
  });

  it("does not reclaim an unreadable, foreign or incomplete owner", () => {
    const data = fixture();
    const file = join(data, "engine-owner.lock");
    for (const record of ["{", "{}", '{"pid":9999999,"kind":"other"}']) {
      writeFileSync(file, record, { mode: 0o600 });
      expect(() => claimProfile(data, "service")).toThrow(ProfileOwnerError);
      expect(readFileSync(file, "utf8")).toBe(record);
    }
  });

  it("leaves the previous engine and its manifest alone even for a different project", () => {
    const data = fixture();
    const dir = join(data, "engines", "other-project");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "engine.json"), JSON.stringify({ pid: process.pid }));
    expect(() => claimProfile(data, "sidecar").release()).toThrow(ProfileOwnerError);
    expect(inspectProfileOwner(data)).toBeNull();
  });

  it("uses the previous boot proof when a crashed writer's PID has been recycled", () => {
    const data = fixture();
    const dir = join(data, "engines", "previous");
    mkdirSync(dir, { recursive: true });
    const previous = claimProfile(data, "service");
    const record = readFileSync(join(data, "engine-owner.lock"));
    previous.release();
    writeFileSync(join(data, "engine-owner.lock"), record);
    writeFileSync(join(dir, "engine.json"), JSON.stringify({ pid: process.pid, ownerBootId: previous.bootId }));
    const next = claimProfile(data, "sidecar");
    try { expect(next.bootId).not.toBe(previous.bootId); }
    finally { next.release(); }
    claimProfile(data, "service").release();
  });

  it.each(["wal", "shm", "journal"])("does not rebuild a missing database beside a surviving %s", suffix => {
    const data = fixture();
    const file = join(data, "zeros.db-" + suffix);
    writeFileSync(file, "pending");
    expect(() => claimProfile(data, "service").release()).toThrow(ProfileOwnerError);
    expect(readFileSync(file, "utf8")).toBe("pending");
  });

  it("does not release the replacement's lock after a storage change", () => {
    const root = fixture();
    const data = join(root, "data");
    const owner = claimProfile(data, "service");
    renameSync(data, join(root, "old"));
    mkdirSync(data, { mode: 0o700 });
    const replacement = claimProfile(data, "service");
    try {
      expect(() => owner.verify()).toThrow(ProfileOwnerError);
      owner.release();
      replacement.verify();
    } finally { replacement.release(); }
  });

  it.skipIf(process.platform === "win32")("permits a renumbered device only with proof that the previous owner ended", () => {
    const data = fixture();
    const file = join(data, "engine-owner.lock");
    const owner = claimProfile(data, "service");
    const record = JSON.parse(readFileSync(file, "utf8"));
    record.device = String(BigInt(record.device) + 1n);
    writeFileSync(file, JSON.stringify(record));
    // The volume moved under a running owner: it stops, and nothing replaces it.
    expect(() => owner.verify()).toThrow(ProfileOwnerError);
    expect(() => claimProfile(data, "service")).toThrow(ProfileOwnerError);
    // Another live process this one cannot tell apart from the owner.
    writeFileSync(file, JSON.stringify({ ...record, pid: process.ppid, at: Date.now(), started: null, machineBoot: null }));
    expect(() => claimProfile(data, "service")).toThrow(ProfileOwnerError);
    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(file, JSON.stringify({ ...record, pid: ended }));
    expect(inspectProfileOwner(data)).toBeNull();
    claimProfile(data, "service").release();
    // Another folder at the same path is still refused, whoever owned it.
    writeFileSync(file, JSON.stringify({ ...record, pid: ended, inode: String(BigInt(record.inode) + 1n) }));
    expect(() => claimProfile(data, "service")).toThrow(ProfileOwnerError);
  });

  it("starts after a power cut emptied the lock, and never over one written since the boot", () => {
    const data = fixture();
    const file = join(data, "engine-owner.lock");
    const earlier = new Date(Date.now() - uptime() * 1000 - 60_000);
    writeFileSync(file, "");
    expect(() => inspectProfileOwner(data)).toThrow(ProfileOwnerError);
    expect(() => claimProfile(data, "service")).toThrow(ProfileOwnerError);
    utimesSync(file, earlier, earlier);
    // The engine's own discovery file outlived it, and its process number now belongs to something else.
    mkdirSync(join(data, "engines", "a"), { recursive: true });
    const manifest = join(data, "engines", "a", "engine.json");
    writeFileSync(manifest, JSON.stringify({ pid: process.ppid }));
    utimesSync(manifest, earlier, earlier);
    expect(inspectProfileOwner(data)).toBeNull();
    const owner = claimProfile(data, "service");
    expect(existsSync(manifest)).toBe(false);
    owner.release();
    writeFileSync(manifest, JSON.stringify({ pid: process.ppid }));
    expect(() => claimProfile(data, "service")).toThrow(ProfileOwnerError);
  });

  it("rejects ambiguous database aliases and isolated host data on Local", () => {
    const root = fixture();
    const data = join(root, "data");
    mkdirSync(data);
    const file = join(data, "zeros.db");
    writeFileSync(file, "unopened");
    linkSync(file, join(root, "alias"));
    expect(() => claimProfile(data, "service")).toThrow(ProfileOwnerError);
    rmSync(join(root, "alias"));
    writeFileSync(join(data, "host.db"), "isolated");
    expect(() => claimProfile(data, "sidecar")).toThrow(ProfileOwnerError);
    expect(readFileSync(file, "utf8")).toBe("unopened");
  });
});
