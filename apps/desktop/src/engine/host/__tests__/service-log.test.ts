import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { SERVICE_LOG_FILE, SERVICE_LOG_LIMIT, serviceLog } from "../service-log";

it("rotates at its limit keeping three older files, and copies each line to the system log", () => {
  const dir = join(realpathSync.native(mkdtempSync(join(tmpdir(), "sl-"))), "logs");
  onTestFinished(() => rmSync(join(dir, ".."), { recursive: true, force: true }));
  const journal: string[] = [], unified: string[] = [];
  const linux = serviceLog(dir, "zeros-host", { platform: "linux", now: () => new Date(0), stderr: t => journal.push(t) });
  const long = "x".repeat(SERVICE_LOG_LIMIT / 4);
  for (let i = 0; i < 20; i++) linux(`line ${i} ${long}`);
  linux("split\nline");
  const file = join(dir, SERVICE_LOG_FILE);
  expect([1, 2, 3].map(i => existsSync(`${file}.${i}`))).toEqual([true, true, true]);
  expect(existsSync(`${file}.4`)).toBe(false);
  expect(statSync(file).size).toBeLessThanOrEqual(SERVICE_LOG_LIMIT);
  expect(readFileSync(file, "utf8").endsWith("1970-01-01T00:00:00.000Z split line\n")).toBe(true);
  expect(journal).toHaveLength(21);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
  serviceLog(dir, "zeros-host", { platform: "darwin", logger: (tag, line) => unified.push(tag + ": " + line) })("started");
  expect(unified).toEqual(["zeros-host: started"]);
});
