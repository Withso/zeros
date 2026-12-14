// The source-only host fixture helper for the gate 2 two-Mac proof: it makes
// only a new, marked fixture profile, and prints (never writes) the restricted
// key line whose forced command serves that profile through this checkout.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isHostFixtureProfile } from "../device-key-store";
import { restrictedKeyLine, runHostFixture } from "../fixture-entry";
import { ensureHostIdentity } from "../host-db";
import { hostProfileLayout } from "../profile";
import { openHostProfile } from "../start";
import { testHostKey } from "../../../../electron/remote-hosts/__tests__/ssh-keys";
import { tempDir } from "./host-process-fixtures";

const DEV = { ZEROS_REMOTE_DRIVER: "1" };

function io() {
  const out: Array<Record<string, unknown>> = [];
  const err: string[] = [];
  return { out, err, io: { out: (value: Record<string, unknown>) => out.push(value), err: (line: string) => err.push(line) } };
}

describe("the host fixture helper", () => {
  it("makes a new marked fixture profile only, with ZEROS_REMOTE_DRIVER=1", () => {
    const root = path.join(tempDir("zhf-"), "host profile");
    const off = io();
    expect(runHostFixture(["init", "--profile", root], off.io, {})).toBe(3);
    expect(existsSync(root)).toBe(false);
    const made = io();
    expect(runHostFixture(["init", "--profile", root], made.io, DEV)).toBe(0);
    expect(made.out).toEqual([{ type: "host-fixture", profile: root, hostId: expect.any(String) }]);
    expect(isHostFixtureProfile(hostProfileLayout(root).stateRoot)).toBe(true);
    const again = io();
    expect(runHostFixture(["init", "--profile", root], again.io, DEV)).toBe(3);
    const existing = path.join(tempDir("zhf-"), "existing");
    mkdirSync(existing);
    expect(runHostFixture(["init", "--profile", existing], io().io, DEV)).toBe(3);
    expect(isHostFixtureProfile(hostProfileLayout(existing).stateRoot)).toBe(false);
  });

  it("never takes over a host profile that is already there, fixture or not", () => {
    const root = path.join(tempDir("zhf-"), "real host");
    const opened = openHostProfile({ root });
    const { hostId } = ensureHostIdentity(opened.hostDb);
    opened.release();
    const before = readdirSync(root).sort();
    const refused = io();
    expect(runHostFixture(["init", "--profile", root], refused.io, DEV)).toBe(3);
    expect(refused.out).toEqual([]);
    expect(isHostFixtureProfile(hostProfileLayout(root).stateRoot)).toBe(false);
    expect(readdirSync(root).sort()).toEqual(before);
    const again = openHostProfile({ root });
    expect(ensureHostIdentity(again.hostDb).hostId).toBe(hostId);
    again.release();
  });

  it("refuses a path that can't be written into the forced command", () => {
    const key = testHostKey();
    for (const bad of ['/tmp/a "quoted" dir', "/tmp/a\nnew line"])
      expect(() => restrictedKeyLine(bad, key), bad).toThrow(/double quote or a control character/);
  });

  it("prints the restricted key line for a fixture profile, with every path quoted as one word", () => {
    const base = tempDir("zhf-");
    const root = path.join(base, "host 'profile'");
    expect(runHostFixture(["init", "--profile", root], io().io, DEV)).toBe(0);
    const pub = path.join(base, "driver.pub");
    // Made at run time: a literal key-shaped string would trip the commit-range secret scan.
    const { key } = testHostKey();
    writeFileSync(pub, `ssh-ed25519 ${key} someone@mac\n`);
    const printed = io();
    expect(runHostFixture(["enroll", "--profile", root, "--key", pub], printed.io, DEV)).toBe(0);
    const line = String(printed.out[0]!.line);
    // OpenSSH keeps a backslash that is not before a double quote, so the shell gets exactly '\'' here.
    expect(line).toMatch(/^restrict,command="cd '.*' && exec '.*' --import tsx '.*\/apps\/desktop\/src\/engine\/host\/attach-entry\.ts' --profile '.*host '\\''profile'\\'''" ssh-ed25519 /);
    expect(line.endsWith(` ssh-ed25519 ${key} zeros-remote-driver`)).toBe(true);
    expect(line).not.toContain("someone@mac");
    // Not a fixture profile, or not a .pub key: nothing is printed.
    const plain = path.join(base, "plain");
    mkdirSync(plain);
    expect(runHostFixture(["enroll", "--profile", plain, "--key", pub], io().io, DEV)).toBe(3);
    const notPub = path.join(base, "driver");
    writeFileSync(notPub, "ssh-ed25519 AAAA\n");
    const refused = io();
    expect(runHostFixture(["enroll", "--profile", root, "--key", notPub], refused.io, DEV)).toBe(2);
    expect(refused.out).toEqual([]);
  });
});
