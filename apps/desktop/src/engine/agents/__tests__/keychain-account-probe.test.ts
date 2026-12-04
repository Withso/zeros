import { expect, it, vi } from "vitest";

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: exec }));

import { evaluateAuthProbe, latestAuthFileMtimeMs } from "../probes";

it.runIf(process.platform === "darwin")("queries presence and modification date by exact service and account using only metadata", async () => {
  const expected = ["find-generic-password", "-s", "gemini", "-a", "antigravity"];
  const mtime = '"mdat"<timedate>=0x00  "20260910123456Z\\000"';
  exec.mockImplementation((_command, args, _options, callback) => {
    const matches = JSON.stringify(args) === JSON.stringify(expected);
    callback(matches ? null : new Error("wrong account"), { stdout: mtime, stderr: "" });
  });
  const probe = { kind: "keychain" as const, service: "gemini", account: "antigravity" };
  expect(await evaluateAuthProbe(probe)).toBe(true);
  expect(await latestAuthFileMtimeMs(probe)).toBe(Date.UTC(2026, 8, 10, 12, 34, 56));
  expect(exec.mock.calls.map(([command, args]) => [command, args])).toEqual([["security", expected], ["security", expected]]);
});
