// The rehearsal of agents-proof.ts: the built standalone release and its CLI at a terminal, the local staging Relay and
// Zeros' computer routes over a test PostgreSQL. The app's window runs in a browser over main's own service.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { runCliAccount } from "../../../src/cli-account";
import { manageAgents } from "./agents-proof";
import { appWindow } from "./fixtures/app-window";
import { livePreview } from "./fixtures/live-preview";
import { peer } from "./live-shared-peer";
import { localRelay } from "./recovery-fixture";
import { handover } from "./relay-journey-handover";

const LEASE = "zd-1/0123456789ab", PRELOAD = join(__dirname, "fixtures/preview-fetch.mjs"), DATABASE = process.env.TEST_DATABASE_URL;

it.runIf(process.platform === "linux" && process.env.ZEROS_TEST_WALK === "1" && !!DATABASE)("manages an empty computer's agents by clicks", async () => {
  const relay = await localRelay({ minutes: 10 }), preview = await livePreview(relay.issuer, LEASE, DATABASE!);
  onTestFinished(() => preview.close());
  const root = mkdtempSync(join(realpathSync("/tmp"), "zagents-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string) => { const at = join(root, name); mkdirSync(at, { mode: 0o700 }); return at; };
  const appHome = folder("app"), shared = folder("shared"), login = randomBytes(24).toString("hex");
  process.env.ZEROS_JOURNEY_PREVIEW = preview.url;
  await import(PRELOAD);
  expect(await runCliAccount(["login", "--preview", LEASE], { home: appHome, secret: async () => login,
    out: line => { const code = /enter ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]; if (code) preview.approve(code, "a"); } })).toBe(0);
  const main = peer({ home: appHome, lease: LEASE, login, account: preview.people.a.id, relay: relay.origin, ask: async () => false });
  onTestFinished(() => main.close());
  const { page, operated } = await appWindow({ main, preview, lease: LEASE, personal: randomUUID() });

  let output = "", summary = "", ended = false;
  const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "relay-journey-host.ts"), "--agents", "--name", "empty", "--relay", relay.origin, "--preview", LEASE,
    "--handover", shared, "--wait-minutes", "8", "--window-seconds", "400"],
  { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: folder("home"), ZEROS_JOURNEY_PRELOAD: PRELOAD, ZEROS_JOURNEY_PREVIEW: preview.url } });
  onTestFinished(() => { child.kill("SIGKILL"); });
  child.stderr.on("data", chunk => { output += String(chunk); process.stderr.write(chunk); });
  child.stdout.on("data", chunk => { summary += String(chunk); });
  const closed = new Promise<void>(done => child.once("close", () => { ended = true; done(); }));
  void (async () => {
    const file = join(shared, "sign-in-empty.json");
    while (!ended && !existsSync(file)) await sleep(50);
    if (!ended) preview.approve((JSON.parse(readFileSync(file, "utf8")) as { code: string }).code, "a");
  })();
  const steps: string[] = [];
  const stage = (name: string) => { expect(name).toMatch(/^[a-z-]+$/); steps.push(name); console.log(`[agents-proof] ${name}`); };
  const gaveUp = closed.then(() => { if (steps.at(-1) !== "none-started-by-itself") throw new Error("The computer stopped first"); });
  await Promise.race([gaveUp, manageAgents({ page, files: handover(shared), stage, name: "empty", mac: false, waitMs: 5 * 60_000 })]).catch(async error => {
    await page.screenshot({ path: resolve(".context/tmp/agents-proof.png") }).catch(() => {});
    throw error;
  });
  await closed;
  expect(JSON.parse(summary)).toMatchObject({ ok: true, step: "done", room: "removed", released: true, signedOut: true, cleaned: true });
  expect(steps).toEqual(["computer-added", "agents-shown", "sign-in-closed", "codex-asked-at-once", "codex-kept-its-sign-in", "claude-not-allowed", "claude-allowed",
    "left-during-a-sign-in", "none-started-by-itself"]);
  expect(operated.filter(operation => !operation.startsWith("hostAgents."))).toEqual([]);
  // Neither a code nor what a terminal showed, on either side.
  expect(output).not.toMatch(/ABCD-1234|Paste code|oauth|[0-9a-f]{24}/);
  expect(readdirSync(shared)).toEqual([]);
}, 10 * 60_000);
