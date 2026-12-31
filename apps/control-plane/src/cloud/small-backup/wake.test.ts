import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { issueKey, unlockKey } from "./keys.js";
import { objectFor } from "./object.js";
import type { Pointer } from "./storage.js";
import { WakeRestores } from "./wake.js";

const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
const workspace = { id: randomUUID(), stopGeneration: "3" }, pin = "a".repeat(64), savedAt = new Date();
function saved(): Pointer {
  const address = { version: 2 as const, workspace: workspace.id, object: objectFor(workspace.id, randomUUID()), madeAt: Date.now() };
  return { ...address, envelope: issueKey(address, keys), size: 400, listBytes: 100, digest: "b".repeat(64) };
}
function setup(older?: Pointer, supported = true) {
  const latest = saved();
  const store = { claim: vi.fn(async () => ({ latest, older, savedAt, plan: { sources: [{ id: "0", root: "/home/user/private/app", branch: "secret-name" }], inPlace: true } })),
    finish: vi.fn(async () => {}) };
  const exec = vi.fn(async (_id: string, _command: string, _seconds: number, _input?: string) => ({ stdout: "small-backup restored 1 2 0\n", exitCode: 0, timedOut: false }));
  const log = vi.fn(), whole = vi.fn(async (object: string) => "https://storage.invalid/" + object + "?signature=fixture");
  const wakes = new WakeRestores(store, { whole }, keys, exec, async () => supported, log);
  return { store, exec, log, latest, run: () => wakes.run(workspace, "bx_fresh1", pin) };
}

it("hands keys and addresses over apart from the command, and logs neither them nor a name", async () => {
  const f = setup();
  await f.run();
  const [machine, command, , input] = f.exec.mock.calls[0]!;
  const key = unlockKey(f.latest, f.latest.envelope, keys).toString("base64url");
  expect(machine).toBe("bx_fresh1");
  expect(JSON.parse(input!).latest).toMatchObject({ key, url: expect.stringContaining("signature") });
  for (const text of [command, JSON.stringify(f.log.mock.calls)]) for (const secret of [key, "signature", "storage.invalid", "secret-name", "private"]) expect(text).not.toContain(secret);
  expect(f.store.finish).toHaveBeenCalledExactlyOnceWith(workspace, "bx_fresh1", savedAt, { found: true, failed: false });
});

it("brings the newest save back when the older one can't be opened, and remembers that part", async () => {
  const older = saved();
  const f = setup({ ...older, envelope: { ...older.envelope, keyVersion: 9 } });
  await f.run();
  expect(JSON.parse(f.exec.mock.calls[0]![3]!).older).toBeUndefined();
  expect(f.store.finish).toHaveBeenCalledWith(workspace, "bx_fresh1", savedAt, { found: true, failed: true });
});

it.each(["a refused command", "a timeout", "an answer it doesn't know", "a transport error", "a lost claim"])("never throws on %s and claims nothing", async kind => {
  const f = setup();
  if (kind === "a transport error") f.exec.mockRejectedValueOnce(new Error("private/path"));
  else if (kind === "a lost claim") f.store.claim.mockRejectedValueOnce(new Error("lock"));
  else f.exec.mockResolvedValueOnce({ exitCode: kind === "a refused command" ? 1 : 0, timedOut: kind === "a timeout", stdout: kind === "an answer it doesn't know" ? "private/path" : "small-backup restored 1 0 0\n" });
  await f.run();
  expect(f.store.finish).not.toHaveBeenCalled();
  expect(f.log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/result=failed ms=\d+$/));
});

it("says nothing to the person when everything was already there", async () => {
  const f = setup();
  f.exec.mockResolvedValueOnce({ exitCode: 0, timedOut: false, stdout: "small-backup restored 0 0 0\n" });
  await f.run();
  expect(f.store.finish).toHaveBeenCalledExactlyOnceWith(workspace, "bx_fresh1", savedAt, { found: false, failed: false });
});

it("doesn't use up a try on a runtime that can't do it", async () => {
  const f = setup(undefined, false);
  await f.run();
  expect(f.store.claim).not.toHaveBeenCalled();
  expect(f.exec).not.toHaveBeenCalled();
});
