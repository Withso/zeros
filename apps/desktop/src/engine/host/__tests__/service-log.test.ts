import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { SERVICE_LOG_FILE, SERVICE_LOG_LIMIT, serviceLog } from "../service-log";

function folder() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "sl-")));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  return { base, dir: join(base, "logs") };
}

it("rotates at its limit keeping three older files, and copies each line to the system log", () => {
  const { dir } = folder();
  const journal: string[] = [], unified: string[] = [];
  const linux = serviceLog(dir, "zeros-host", { platform: "linux", now: () => new Date(0), stderr: t => journal.push(t) });
  const long = "x".repeat(SERVICE_LOG_LIMIT / 4);
  for (let i = 0; i < 20; i++) linux(`line ${i} ${long}`);
  linux("split\nline");
  const file = join(dir, SERVICE_LOG_FILE);
  expect([1, 2, 3].map(i => existsSync(`${file}.${i}`))).toEqual([true, true, true]);
  expect(existsSync(`${file}.4`)).toBe(false);
  const written = readFileSync(file);
  expect(written.length).toBeLessThanOrEqual(SERVICE_LOG_LIMIT);
  expect(written.toString("utf8").endsWith("1970-01-01T00:00:00.000Z split line\n")).toBe(true);
  expect(journal).toHaveLength(21);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
  serviceLog(dir, "zeros-host", { platform: "darwin", logger: (tag, line) => unified.push(tag + ": " + line) })("started");
  expect(unified).toEqual(["zeros-host: started"]);
});

it("counts the limit in bytes, so lines of multi-byte characters still rotate in time", () => {
  const { dir } = folder();
  const log = serviceLog(dir, "zeros-host", { platform: "win32" });
  // Three bytes each in UTF-8: a fifth of the limit in characters is three fifths of it in bytes.
  const wide = "\u20ac".repeat(SERVICE_LOG_LIMIT / 5);
  for (let i = 0; i < 4; i++) log(wide);
  const file = join(dir, SERVICE_LOG_FILE);
  for (const name of [file, `${file}.1`]) expect(readFileSync(name).length).toBeLessThanOrEqual(SERVICE_LOG_LIMIT);
});

it.skipIf(process.platform === "win32")("writes nothing through a link planted in place of the log", () => {
  const { base, dir } = folder();
  mkdirSync(dir, { mode: 0o700 });
  const elsewhere = join(base, "elsewhere");
  writeFileSync(elsewhere, "kept\n");
  symlinkSync(elsewhere, join(dir, SERVICE_LOG_FILE));
  const journal: string[] = [];
  serviceLog(dir, "zeros-host", { platform: "linux", stderr: t => journal.push(t) })("started");
  expect(readFileSync(elsewhere, "utf8")).toBe("kept\n");
  // The system log still has the line.
  expect(journal).toHaveLength(1);
});
