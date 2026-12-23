// A start at which Zeros answers nobody who the account is. Remote access is on, and nobody clicks until this Mac is served again.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ElectronApplication, Page } from "@playwright/test";
import { runningMacHosts } from "../../../src/engine/host/direct-registration";
import { packagedEngine, packagedWriter, showMachines } from "./installed-own-mac";
import { connector, exact, until } from "./own-mac-proof";

const timeout = 20_000, minute = 60_000, ACCOUNT = "/v1/me";
const REFUSAL = { status: 503, body: JSON.stringify({ error: { code: "unavailable", message: "Unavailable" } }) };

type Reads = { refusing: boolean; refused: number; read: number };

/** Answers every read of the account with an error, from main and from the window, until `allow`. */
export async function refuseAccount(app: ElectronApplication) {
  const inWindow: Reads = { refusing: true, refused: 0, read: 0 };
  // Main first: it can ask before there is a window.
  await app.evaluate((_electron, { path, refusal }) => {
    const reads = (globalThis as { accountReads?: Reads }).accountReads = { refusing: true, refused: 0, read: 0 }, { fetch } = globalThis;
    globalThis.fetch = async (input, init) => {
      if (new URL(input instanceof Request ? input.url : input).pathname !== path) return fetch(input, init);
      if (reads.refusing) {
        reads.refused += 1;
        return new Response(refusal.body, { status: refusal.status, headers: { "content-type": "application/json" } });
      }
      const response = await fetch(input, init);
      if (response.ok) reads.read += 1;
      return response;
    };
  }, { path: ACCOUNT, refusal: REFUSAL });
  const context = app.context(), asks = (url: URL) => url.pathname === ACCOUNT;
  await context.route(asks, async route => {
    if (inWindow.refusing) {
      inWindow.refused += 1;
      return route.fulfill({ ...REFUSAL, contentType: "application/json", headers: { "access-control-allow-origin": "*" } });
    }
    return route.continue();
  });
  context.on("response", response => { if (!inWindow.refusing && asks(new URL(response.url())) && response.ok()) inWindow.read += 1; });
  return {
    async allow() {
      inWindow.refusing = false;
      await app.evaluate(() => { (globalThis as { accountReads?: Reads }).accountReads!.refusing = false; });
    },
    reads: async () => ({ window: { ...inWindow }, main: await app.evaluate(() => ({ ...(globalThis as { accountReads?: Reads }).accountReads! })) }),
  };
}

interface Seat {
  page: Page; data: string; app: string; stage(step: string): void;
  quit(): Promise<void>; open(started: (app: ElectronApplication) => Promise<void>): Promise<Page>;
}
export async function servedAfterRefusedStart({ data, app, stage, quit, open, ...seat }: Seat) {
  let { page } = seat;
  const engine = packagedEngine(app), answer = join(data, "personal-remote-access.json");
  const toggle = () => page.getByRole("switch", exact("Remote access"));
  const writer = () => { try { return packagedWriter(data, app); } catch { return undefined; } };
  /** What this Mac needs to be reached and doesn't have, in the order it gets it. */
  const missing = () => {
    const owner = writer();
    if (!existsSync(answer)) return "switch";
    if (!owner) return "engine";
    if (!runningMacHosts().some(host => host.writerBootId === owner.bootId)) return "host";
    return connector(owner.pid, engine) === null ? "connector" : undefined;
  };
  const within = async (ms: number, name: () => string | undefined | Promise<string | undefined>) => {
    let left: string | undefined;
    await until(async () => !(left = await name()), ms).catch(() => { stage(`missing-${left}`); throw new Error(`Not served again: ${left} is missing`); });
  };
  await showMachines(page);
  await toggle().waitFor({ timeout });
  stage("confirm");
  await toggle().click({ timeout });
  await until(() => toggle().isChecked(), 150_000);
  await within(minute, missing);
  stage("served");

  await quit();
  await until(() => !writer() && !runningMacHosts().length, minute);
  stage("quit");
  let account!: Awaited<ReturnType<typeof refuseAccount>>;
  page = await open(async started => { account = await refuseAccount(started); });
  stage("started-while-refused");
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(500)) {
    const early = missing();
    // The first read came before it could be refused, so this start proves nothing.
    if (!early) throw new Error("Served before the account could be read");
  }
  const { window, main } = await account.reads();
  stage(`refused-window-${window.refused}-main-${main.refused}`);
  if (!window.refused || !main.refused) throw new Error(`Nothing to refuse from ${window.refused ? "main" : "the window"}`);
  await account.allow();
  const allowed = Date.now();
  stage("let-through");
  await within(minute + 15_000, async () => {
    const reads = await account.reads();
    if (!reads.window.read) return "account-in-the-window";
    if (!reads.main.read) return "account-in-main";
    return missing();
  });
  stage(`served-again-after-${Math.round((Date.now() - allowed) / 1_000)}-s`);
  await showMachines(page);
  await toggle().waitFor({ timeout });
  await until(() => toggle().isChecked(), timeout).catch(() => { throw new Error("Served again, and the switch shows off"); });
  stage("switch-on");
}
