import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DATA_PROBLEM_MESSAGE, parseDataProblem } from "../../../../shared/data-problem";
import { ProfileOwnerError } from "../../profile-owner";
import { closeZerosDbStrict, openZerosDb, setZerosDbPathForTesting, UnsupportedDatabaseSchemaError } from "../database";
import { dataProblemOf } from "../data-problem";
import { latestSchemaVersion } from "../migrations";

const disk = vi.hoisted(() => ({ free: null as number | null }));
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, statfsSync: (path: string) => disk.free === null ? fs.statfsSync(path) : { bavail: disk.free, bsize: 1 } };
});

const dirs: string[] = [];
afterEach(() => { disk.free = null; setZerosDbPathForTesting(null); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function folder() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-problem-")));
  dirs.push(dir);
  return dir;
}
const failed = (code: string, message: string, cause?: unknown) => Object.assign(new Error(message, { cause }), { code });

it("tells a newer database, a full disk and everything else apart", () => {
  const here = folder(), of = (error: unknown) => dataProblemOf(error, here).reason;
  disk.free = 10 ** 9;
  expect(of(new UnsupportedDatabaseSchemaError("later", true))).toBe("newer");
  expect(of(new UnsupportedDatabaseSchemaError("no record"))).toBe("other");
  for (const code of ["ENOSPC", "EDQUOT", "SQLITE_FULL"]) expect(of(failed(code, "full"))).toBe("no-space");
  // As a failed close reports the failed open.
  expect(of(new Error("closing failed", { cause: failed("SQLITE_FULL", "full") }))).toBe("no-space");
  expect(of(failed("SQLITE_IOERR_SHMSIZE", "disk I/O error"))).toBe("other");
  expect(of(new ProfileOwnerError("unknown"))).toBe("other");
  // Neither says that the disk is full, but it is.
  disk.free = 4096;
  expect(of(failed("SQLITE_IOERR_SHMSIZE", "disk I/O error"))).toBe("no-space");
  expect(of(new ProfileOwnerError("unknown"))).toBe("no-space");
  // A later version is still the reason then.
  expect(of(new UnsupportedDatabaseSchemaError("later", true))).toBe("newer");
  expect(dataProblemOf("words", join(here, "gone")).reason).toBe("no-space");
});

it("names nobody in what may be sent to us", () => {
  const say = (message: string) => dataProblemOf(failed("SQLITE_CANTOPEN", message), folder(), "/Users/priya").detail;
  expect(say("unable to open /Users/priya/Library/Application Support/com.zeros/zeros.db")).toBe("SQLITE_CANTOPEN: unable to open ~/Library/Application Support/com.zeros/zeros.db");
  expect(say("at '/Users/arun k/x' and (/home/dev/y) and C:\\Users\\Dev One\\z")).toBe("SQLITE_CANTOPEN: at '~/x' and (~/y) and ~\\z");
  expect(say("/Volumes/work/zeros.db: no such file")).toContain("/Volumes/work/zeros.db");
});

it("takes nothing from the engine's line that it doesn't know", () => {
  expect(parseDataProblem({ type: DATA_PROBLEM_MESSAGE, reason: "newer", detail: "x" })).toEqual({ reason: "newer", detail: "x" });
  for (const value of [null, 1, {}, { reason: "burnt", detail: "x" }, { reason: "other" }]) expect(parseDataProblem(value)).toBeNull();
  expect(parseDataProblem({ reason: "other", detail: "x".repeat(9000) })!.detail).toHaveLength(2000);
});

/** The engine as the app starts it, with its private line on fd 3. */
async function engine(data: string) {
  const root = folder(), child = spawn(process.execPath, ["--import", "tsx", resolve("apps/desktop/src/cli.ts"), "serve", "--root", root, "--port", "0"], {
    env: { PATH: process.env.PATH, HOME: root, ZEROS_DATA_DIR: data, ZEROS_CONTROL_FD: "3" }, stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  let said = "";
  child.stdio[3]!.on("data", (chunk: Buffer) => { said += chunk; });
  const code = await new Promise<number | null>(done => child.once("close", done));
  return { code, said: said.split("\n").filter(Boolean).map(line => JSON.parse(line) as { type: string }) };
}

it("ends at once and says why, instead of serving an app that looks empty", { timeout: 60_000 }, async () => {
  const newer = folder(), broken = folder(), file = join(newer, "zeros.db");
  setZerosDbPathForTesting(file);
  openZerosDb().prepare("INSERT INTO schema_migrations (version, name) VALUES (?, 'later')").run(latestSchemaVersion() + 1);
  closeZerosDbStrict();
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "zeros.db"), "no database ".repeat(500));
  const before = [readFileSync(file), readFileSync(join(broken, "zeros.db"))], answers = await Promise.all([engine(newer), engine(broken)]);
  expect(answers.map(answer => [answer.code, answer.said.map(line => line.type)])).toEqual([[1, [DATA_PROBLEM_MESSAGE]], [1, [DATA_PROBLEM_MESSAGE]]]);
  expect(answers.map(answer => parseDataProblem(answer.said[0])!.reason)).toEqual(["newer", "other"]);
  // Nothing in either was touched.
  expect(readFileSync(file).equals(before[0]!)).toBe(true);
  expect(readFileSync(join(broken, "zeros.db")).equals(before[1]!)).toBe(true);
});
