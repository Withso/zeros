import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callHostAdmin } from "../admin-channel";
import { hostProfileLayout } from "../profile";
import { cleanUpHostProcesses, markFixtureProfile, REPO_ROOT, tempDir } from "./host-process-fixtures";
import { describeDirectHost, profileRoot } from "./profile-fixtures";

const CLI = path.join(REPO_ROOT, "apps", "desktop", "src", "cli.ts");
const RACE_CHILD = path.join(__dirname, "fixtures", "host-race-child.ts");
const READY = "Zeros host is running";
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await cleanUpHostProcesses();
});

interface Racer {
  child: ChildProcess;
  /** Resolves "ready" once the host serves, or with its exit code if it exits first. */
  outcome: Promise<"ready" | number | null>;
  exited: Promise<number | null>;
  stdout: () => string;
  stderr: () => string;
}

function startRacer(profile: string): Racer {
  const child = spawn(process.execPath, ["--import", "tsx", CLI, "host", "start", "--profile", profile], {
    cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stderr!.on("data", chunk => (stderr += chunk));
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  const outcome = new Promise<"ready" | number | null>(resolve => {
    child.stdout!.on("data", chunk => {
      stdout += chunk;
      if (stdout.includes(READY)) resolve("ready");
    });
    void exited.then(resolve);
  });
  return { child, outcome, exited, stdout: () => stdout, stderr: () => stderr };
}

/** Two real `zeros host start` processes on one profile: exactly one serves, the other exits non-zero without touching it. */
async function race(profile: string) {
  markFixtureProfile(profile);
  const racers = [startRacer(profile), startRacer(profile)];
  const outcomes = await Promise.all(racers.map(racer => racer.outcome));
  const report = racers.map((racer, i) => `racer ${i} ${outcomes[i] === "ready" ? "ready" : `exited ${outcomes[i]}`}: ${racer.stderr().trim().slice(-2000)}`).join("\n");
  expect(outcomes.filter(outcome => outcome === "ready"), report).toHaveLength(1);
  const winner = racers[outcomes.indexOf("ready")];
  const loser = racers[outcomes.findIndex(outcome => outcome !== "ready")];
  expect(await loser.exited, report).toBe(1);
  expect(loser.stderr()).toMatch(/in use by another host process|already running|recovering|changed/);
  expect(loser.stdout()).not.toContain(READY);

  // The winner still owns and serves the profile after the loser has gone.
  const status = await callHostAdmin(profile, { op: "status" });
  expect(status).toMatchObject({ ok: true, status: { pid: winner.child.pid, profileRoot: profile } });
  const owner = JSON.parse(fs.readFileSync(hostProfileLayout(profile).lockFile, "utf8")) as { pid: number };
  expect(owner.pid).toBe(winner.child.pid);

  winner.child.kill("SIGTERM");
  expect(await winner.exited).toBe(0);
  expect(winner.stdout()).toContain("Zeros host stopped.");
  expect(fs.existsSync(hostProfileLayout(profile).lockFile)).toBe(false);
}

describeDirectHost("two zeros host start processes on one profile", () => {
  it("leaves exactly one owner of a fresh profile", async () => {
    await race(path.join(tempDir("zh-race-"), "p"));
  }, 60_000);

  it("leaves exactly one owner when both find a stale lock from a dead host", async () => {
    const profile = path.join(tempDir("zh-race-"), "p");
    const layout = hostProfileLayout(profile);
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    fs.mkdirSync(layout.runtimeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(layout.lockFile, JSON.stringify({
      kind: "zeros-host", bootId: randomUUID(), profileRoot: layout.root, pid: Number(dead.stdout), token: "stale", at: 1,
    }), { mode: 0o600 });
    await race(profile);
  }, 60_000);
});

type Opened = { ok: true; bootId: string } | { ok: false; message: string };

/** A separate process that opens the profile as a host does, reports, and keeps it open until told to release it. */
function opener(profile: string) {
  const child = spawn(process.execPath, ["--import", "tsx", RACE_CHILD, "open", profile], { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  child.stdin!.on("error", () => {});
  let stdout = "";
  let stderr = "";
  child.stderr!.on("data", chunk => (stderr += chunk));
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  const reported = new Promise<Opened>((resolve, reject) => {
    child.stdout!.on("data", chunk => {
      stdout += chunk;
      if (stdout.includes("\n")) resolve(JSON.parse(stdout.split("\n")[0]) as Opened);
    });
    void exited.then(() => reject(new Error(`the opener exited without a report: ${stderr}`)));
  });
  return { child, reported, exited, release: () => child.stdin!.end("release\n") };
}

describe("two processes opening one profile", () => {
  it("leaves exactly one owner, which keeps the profile until it releases it", async () => {
    const profile = profileRoot(path.join(tempDir("zh-open-race-"), "p"));
    const racers = [opener(profile), opener(profile)];
    const results = await Promise.all(racers.map(racer => racer.reported));
    expect(results.filter(result => result.ok)).toHaveLength(1);
    const winner = racers[results.findIndex(result => result.ok)];
    const loser = results.find(result => !result.ok);
    expect(loser && !loser.ok && loser.message).toMatch(/already running|recovering|changed/);
    const owner = JSON.parse(fs.readFileSync(hostProfileLayout(profile).lockFile, "utf8")) as { pid: number };
    expect(owner.pid).toBe(winner.child.pid);
    for (const racer of racers) racer.release();
    await Promise.all(racers.map(racer => racer.exited));
    expect(fs.existsSync(hostProfileLayout(profile).lockFile)).toBe(false);
  }, 60_000);
});
