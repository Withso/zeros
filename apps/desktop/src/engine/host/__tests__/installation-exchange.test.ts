import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { waitingFile } from "../../../../../../scripts/internal-release/exchange-files.mjs";
import { stageExchange } from "../installation-exchange";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "exchange-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bytes = new Map(["node", "manager.cjs", "NODE-LICENSE", "zeros", "bootstrap.json", "release.json"].map(name => [name, Buffer.from(name)]));
  const files = [...bytes].slice(0, 4).map(([name, data]) => ({ name, bytes: data.length, digest: createHash("sha256").update(data).digest("hex") }));
  for (const file of files) writeFileSync(join(root, file.name === "manager.cjs" ? "zeros.cjs" : file.name),
    file.name === "manager.cjs" || file.name === "zeros" ? "old" : file.name);
  const fetch = vi.fn(async (name: string) => bytes.get(name)!);
  const stage = (space = 100_000_000) => stageExchange(root, files, Buffer.from("release.json"), async () => fetch, space);
  return { root, stage, bytes, fetch };
}

it.runIf(process.platform !== "win32")("stages only changed installation files from the installed release", async () => {
  const { root, stage, fetch } = fixture();
  expect(await stage()).toBe(true);
  expect(fetch.mock.calls.map(([name]) => name)).toEqual(["release.json", "manager.cjs", "zeros", "bootstrap.json"]);
  expect(readFileSync(join(root, "zeros.cjs"), "utf8")).toBe("old");
  expect(readFileSync(join(root, waitingFile("manager.cjs")), "utf8")).toBe("manager.cjs");
  expect(existsSync(join(root, waitingFile("node")))).toBe(false);
});

it.runIf(process.platform !== "win32")("refuses another release, a wrong file or too little space before replacing anything", async () => {
  const { root, stage, bytes, fetch } = fixture();
  await expect(stage(1)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  bytes.set("release.json", Buffer.from("older"));
  await expect(stage()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  bytes.set("release.json", Buffer.from("release.json"));
  bytes.set("manager.cjs", Buffer.from("wrong"));
  await expect(stage()).rejects.toThrow();
  expect(existsSync(join(root, waitingFile("manager.cjs")))).toBe(false);
  expect(readFileSync(join(root, "zeros.cjs"), "utf8")).toBe("old");
});

it.runIf(process.platform !== "win32")("discards stale staging and retries from the current pair after a partial download", async () => {
  const { root, stage, fetch } = fixture();
  const slot = join(root, waitingFile("manager.cjs"));
  writeFileSync(slot, "old attempt");
  fetch.mockResolvedValueOnce(Buffer.from("release.json")).mockResolvedValueOnce(Buffer.from("manager.cjs"))
    .mockRejectedValueOnce(new Error("offline"));
  await expect(stage()).rejects.toThrow("offline");
  expect(readFileSync(join(root, "zeros.cjs"), "utf8")).toBe("old");
  expect(readFileSync(join(root, "zeros"), "utf8")).toBe("old");
  writeFileSync(slot, "different version");
  await expect(stage()).resolves.toBe(true);
  expect(readFileSync(slot, "utf8")).toBe("manager.cjs");
});

it.skipIf(process.platform === "win32")("reuses the valid part of a download and replaces only a damaged file", async () => {
  const { root, stage, fetch } = fixture();
  await stage();
  fetch.mockClear();
  writeFileSync(join(root, waitingFile("zeros")), "wrong");
  await stage();
  expect(fetch.mock.calls.map(([name]) => name)).toEqual(["release.json", "zeros", "bootstrap.json"]);
  expect(readFileSync(join(root, waitingFile("zeros")), "utf8")).toBe("zeros");
});
