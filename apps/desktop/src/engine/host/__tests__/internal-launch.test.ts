import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { runInternalHost } from "../internal-launch";
import { runHostCli } from "../cli";

it.skipIf(process.platform === "win32")("only resumes a provisioned host with the original unlock phrase", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "host");
  const secret = randomUUID();
  const lines: string[] = [];
  const ids: string[] = [];
  const out = (line: string) => lines.push(line);
  const io = { out, err: out };
  const args = ["--profile", path];
  const invoke = (action: string, phrase: string = secret) => runInternalHost([action, ...args], {
    io, secret: async () => phrase, onReady: ({ hostId }) => ids.push(hostId),
    untilStopped: async () => {
      expect(await runHostCli(["status", "--json", ...args], { io })).toBe(0);
    },
  });
  expect(await invoke("start")).toBe(1);
  expect(existsSync(path)).toBe(false);
  expect(await invoke("init", "short")).toBe(1);
  expect(existsSync(path)).toBe(false);
  expect(await invoke("init")).toBe(0);
  expect(await invoke("init")).toBe(1);
  expect(await invoke("start", randomUUID())).toBe(1);
  expect(ids).toHaveLength(0);
  expect(await invoke("start")).toBe(0);
  expect(await invoke("start")).toBe(0);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toEqual(ids[0]);
  expect(lines.join(" ")).not.toContain(secret);
});

// A Windows 8.3 short name resolves the same way as this link: the refusal names the path to use.
it("names the real path when a profile is given by another name", async () => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "zp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "alias"), "junction");
  const given = join(dir, "alias", "host"), real = join(dir, "real", "host");
  const errors: string[] = [];
  const io = { out: () => {}, err: (line: string) => errors.push(line) };
  expect(await runInternalHost(["init", "--profile", given], { io, secret: async () => randomUUID() })).toBe(1);
  expect(errors).toEqual([`The host profile path ${given} must be given by its real path: use ${real}.`]);
  expect(existsSync(real)).toBe(false);
});
