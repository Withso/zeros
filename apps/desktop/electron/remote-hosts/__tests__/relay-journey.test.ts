// The rehearsal of the installed app's Relay journey against two hosts, with
// everything real except the machines and the window: the built standalone
// release, its CLI at a terminal, managed OpenCode, the local staging Relay
// and the app's main service. A courier carries each handover, as slowly as
// a person would. Needs the official Node 24 distribution and the network
// for OpenCode's own download.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, onTestFinished } from "vitest";
import { internalController } from "../internal-controller";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { RemoteHostBridge, type RemoteHostsMessage } from "../../../src/renderer/platform/bridge/remote-host-bridge";
import { fixtureSealing } from "./controller-fixtures";
import { localRelay } from "./recovery-fixture";
import { closeZerosDb, openZerosDb, setZerosDbPathForTesting } from "../../../src/engine/db/database";
import { contentsOf, engineRows, filesHolding, relayJourney, relayWire, type JourneyApp } from "./relay-journey-desktop";
import { CUES, handover } from "./relay-journey-handover";
import { checkArguments } from "./fixtures/main-arguments";
import { previewServer } from "./fixtures/preview-server";

const LEASE = "zd-1/0123456789ab";
const caller = { contents: 1, document: 1, appWindow: true };
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(realpathSync(process.platform === "linux" ? "/tmp" : tmpdir()), prefix));
  chmodSync(dir, 0o700);
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Main's service in this process, behind the command names its window uses. */
function app(origin: string, userData: string): JourneyApp & { close(): void } {
  const events: RemoteHostsEvent[] = [];
  const controller = internalController(userData, "account", fixtureSealing(), { account: { origin } });
  const service = new RemoteHostsService({
    controller: () => controller, identity: () => ({ account: "account", session: "session" }), authorizer: { entitled: () => true },
    emit: (_, event) => {
      events.push(event);
      // Another process reads it, a little later.
      setImmediate(() => view.apply(structuredClone(event) as RemoteHostsMessage));
    },
  });
  // What the window itself does with the same events, a new connection included.
  const view = new RemoteHostBridge({ active: () => true, commands: {
    list: async () => service.hosts(caller), connect: hostId => service.connect(caller, hostId), disconnect: async hostId => service.disconnect(caller, hostId), resync: hostId => service.resync(caller, hostId),
    open: () => { throw new Error("The window asked by itself."); }, operations: () => { throw new Error("The window asked by itself."); }, read: () => { throw new Error("The window asked by itself."); }, operate: () => { throw new Error("The window acted by itself."); },
    answer: () => { throw new Error("The window answered by itself."); }, handout: (askId, yes) => service.pressHandout(caller, askId, yes), pending: hostId => service.pending(caller, hostId),
    uncertain: async hostId => service.uncertain(caller, hostId), checkStatus: (hostId, id) => service.checkStatus(caller, hostId, id),
    retry: () => { throw new Error("The window retried by itself."); }, dismiss: async () => ({ ok: true }),
    prompts: () => { throw new Error("Unused"); },
    files: () => { throw new Error("Unused"); },
    history: () => { throw new Error("Unused"); },
  } });
  expect(service.setEnabled(caller, true)).toEqual({ enabled: true });
  type Args = Record<string, never>;
  const commands: Record<string, (args: Args) => unknown> = {
    remote_hosts_list: () => service.hosts(caller),
    remote_hosts_connect: args => service.connect(caller, args.hostId!),
    remote_hosts_operate: args => service.operate(caller, args.hostId!, args.operation!, args.destination!, args.params),
    remote_hosts_read: args => service.read(caller, args.hostId!, args.operation!, args.destination, args.params!),
    remote_hosts_handout: args => service.pressHandout(caller, args.askId!, args.yes!),
    remote_hosts_answer: args => service.answer(caller, args.hostId!, args.answer!, args.response),
    remote_hosts_uncertain: args => service.uncertain(caller, args.hostId!),
    remote_hosts_uncertain_status: args => service.checkStatus(caller, args.hostId!, args.operationId!),
    remote_hosts_pair: args => service.startPairing(caller, args as never),
    remote_hosts_pair_answer: args => service.answerPairing(caller, args.pairingId!, args.go!),
  };
  return {
    events,
    invoke: async <T>(command: string, args = {}) => {
      checkArguments(command, args);
      return await commands[command]!(args) as T;
    },
    wire: async input => relayWire(undefined, input),
    close() { service.contentsEnded(caller.contents); controller.shutdown(); },
  };
}

interface Summary {
  name: string; ok: boolean; step: string; reason?: string; seconds: Record<string, number>; room: string; signedOut: boolean; cleaned: boolean;
  modelRequests: number;
  disk: { repository: { untouched: boolean }; workspaces: { files: Record<string, string>; edited: string }[] } | null;
}

async function world(names: string[], options: { delay?: number; relayAfter?: number | null; window?: number; hostWindow?: number; waitMinutes?: number; withhold?: string; patchyMs?: number } = {}) {
  const relay = await localRelay({ minutes: (options.window ?? 360) / 60, answering: false });
  const preview = await previewServer(relay.issuer, LEASE);
  onTestFinished(() => preview.close());
  const root = temp("zjourney-");
  const folder = (name: string) => { const at = join(root, name); mkdirSync(at, { mode: 0o700 }); return at; };
  const desktop = folder("desktop"), userData = folder("userData"), lookalike = folder("repo");
  writeFileSync(join(lookalike, "README.md"), "original");
  const output: string[] = [];
  const homes = names.map(name => folder(`home-${name}`));
  const processes = new Set<ChildProcess>();
  onTestFinished(() => { for (const child of processes) child.kill("SIGKILL"); });
  const hosts = names.map((name, index) => {
    const mine = folder(`host-${name}`);
    const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "relay-journey-host.ts"), "--name", name, "--relay", relay.origin,
      "--preview", LEASE, "--handover", mine, "--wait-minutes", String(options.waitMinutes ?? 10), ...(options.hostWindow ? ["--window-seconds", String(options.hostWindow)] : [])], {
      cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: homes[index], ZEROS_JOURNEY_PRELOAD: join(__dirname, "fixtures/preview-fetch.mjs"), ZEROS_JOURNEY_PREVIEW: preview.url },
    });
    processes.add(child);
    const steps: string[] = [];
    createInterface({ input: child.stderr }).on("line", line => { steps.push(line); output.push(line); console.log(line); });
    let printed = "";
    child.stdout.on("data", chunk => { printed += String(chunk); output.push(String(chunk)); });
    const ended = new Promise<Summary>(done => child.once("close", () => { processes.delete(child); done(JSON.parse(printed) as Summary); }));
    return { name, folder: mine, child, steps, ended };
  });

  /** Everything handed over, to look for it in what was printed. */
  const handed: string[] = [];
  let moving = true;
  onTestFinished(() => { moving = false; });
  const carry = async (from: string, to: string, match: RegExp) => {
    const seen = new Set<string>();
    while (moving) {
      for (const name of readdirSync(from)) {
        if (!match.test(name) || seen.has(name)) continue;
        seen.add(name);
        void sleep((options.delay ?? 0) * 1000).then(() => {
          const file = join(from, name);
          let fd: number;
          try { fd = openSync(file, "r"); } catch { return; }
          expect(fstatSync(fd).mode & 0o777).toBe(0o600);
          const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
          closeSync(fd);
          handed.push(...JSON.stringify(value).match(/"(?:secret|code|url)":"([^"]+)"/g) ?? []);
          rmSync(file);
          handover(to).write(name, value);
        });
      }
      await sleep(50);
    }
  };
  for (const host of hosts) {
    if (host.name !== options.withhold) void carry(host.folder, desktop, /^invitation-/);
    void carry(desktop, host.folder, new RegExp(`^code-${host.name}\\.json$`));
    // The lead enters the sign-in code in a browser, well before the window.
    void (async () => {
      const file = join(host.folder, `sign-in-${host.name}.json`);
      while (moving && !existsSync(file)) await sleep(50);
      if (!moving) return;
      const { url, code } = JSON.parse(readFileSync(file, "utf8")) as { url: string; code: string };
      handed.push(`"code":"${code}"`, `"url":"${url}"`);
      preview.approve(code);
    })();
  }

  let opened = 0;
  const open = async () => {
    await Promise.all(hosts.map(host => expect.poll(() => host.steps.some(line => line.endsWith("wait for Relay")), { timeout: 8 * 60_000 }).toBe(true)));
    if (options.relayAfter === null) return;
    // The Worker is not there yet when the hosts first ask.
    await sleep((options.relayAfter ?? 3) * 1000);
    await relay.start(options.patchyMs);
    opened = Date.now();
  };
  const client = app(relay.origin, userData);
  onTestFinished(() => client.close());
  const before = contentsOf(lookalike), since = Date.now();
  return {
    hosts, client, preview, root, open, output,
    journey: (waitMs = 10 * 60_000, closing?: number) => relayJourney(client, names, { handover: desktop, waitMs, closing, say: line => { output.push(line); console.log(`[app] ${line}`); } }),
    seconds: () => (Date.now() - opened) / 1000,
    async finished() {
      const summaries = await Promise.all(hosts.map(host => host.ended));
      return Object.fromEntries(summaries.map(summary => [summary.name, summary]));
    },
    /** Nothing printed holds a handover, nothing is left in a folder or a home, and this machine holds none of the work. */
    checkClean(secrets: string[]) {
      for (const item of handed) expect(output.join("\n").includes(item.split(":\"")[1]!.slice(0, -1)), "a handover was printed").toBe(false);
      for (const host of hosts) expect(readdirSync(host.folder)).toEqual([]);
      expect(readdirSync(desktop)).toEqual([]);
      for (const home of homes) expect(readdirSync(home).filter(name => name.startsWith(".zj-"))).toEqual([]);
      expect(contentsOf(lookalike)).toEqual(before);
      expect(filesHolding([root], since, secrets)).toEqual([]);
    },
  };
}

const DELAY = Number(process.env.ZEROS_JOURNEY_DELAY ?? 0);

describe.runIf(process.platform === "linux" && process.env.ZEROS_TEST_RELAY_JOURNEY === "1")("the Relay journey, rehearsed", () => {
  it("runs both hosts at once, from the Worker's first answer to both rooms freed", async () => {
    const w = await world(["linux", "windows"], { delay: DELAY });
    await w.open();
    const { hosts, secrets } = await w.journey();
    const appDone = w.seconds();
    const summaries = await w.finished();
    const total = w.seconds();
    console.log(`[rehearsal] ${DELAY}s per handover: app done ${appDone.toFixed(1)}s, both rooms freed and hosts gone ${total.toFixed(1)}s`);
    for (const host of hosts) {
      expect(host).toMatchObject({ ok: true, step: "done", otherHost: "real" });
      const summary = summaries[host.name]!;
      expect(summary).toMatchObject({ ok: true, step: "done", room: "removed", signedOut: true, cleaned: true, modelRequests: 2,
        disk: { repository: { untouched: true }, workspaces: [{ edited: "approved" }] } });
      const { "in-terminal.txt": terminal, ...files } = summary.disk!.workspaces[0]!.files;
      expect(terminal).toBeTruthy();
      expect(files).toEqual(host.files);
      expect(Object.keys(files).sort()).toEqual([CUES.restart, CUES.revoke, "README.md", "from-app.txt", "lost.txt"].sort());
    }
    expect(w.preview.signedOut()).toBe(2);
    expect(total).toBeLessThan(270);
    w.checkClean(secrets);
  }, 20 * 60_000);

  it("rides out a Relay that at first answers only every other time", async () => {
    const w = await world(["linux", "windows"], { patchyMs: 12_000 });
    await w.open();
    const { hosts, secrets } = await w.journey();
    const summaries = await w.finished();
    expect(hosts).toMatchObject([{ ok: true }, { ok: true }]);
    expect(Object.values(summaries)).toMatchObject([{ ok: true }, { ok: true }]);
    expect(w.output.some(line => /not online yet|not paired yet/.test(line))).toBe(true);
    expect(w.seconds()).toBeLessThan(120);
    w.checkClean(secrets);
  }, 10 * 60_000);

  it("ends by itself when Relay never answers", async () => {
    const w = await world(["linux"], { relayAfter: null, waitMinutes: 1.5 });
    const [{ hosts, secrets }, summaries] = await Promise.all([w.journey(100_000), w.finished()]);
    expect(hosts).toMatchObject([{ ok: false, step: "wait for the invitation", reason: "No invitation arrived." }]);
    expect(summaries.linux).toMatchObject({ ok: false, step: "wait for Relay", reason: "The wait ended first.", room: "none", signedOut: true, cleaned: true });
    w.checkClean(secrets);
  }, 10 * 60_000);

  it("finishes the other host when one never pairs", async () => {
    const w = await world(["linux", "windows"], { window: 200, hostWindow: 160, withhold: "windows" });
    await w.open();
    const { hosts, secrets } = await w.journey();
    const summaries = await w.finished();
    expect(hosts).toMatchObject([{ name: "linux", ok: true, step: "done", otherHost: "invented" },
      { name: "windows", ok: false, step: "wait for the invitation", reason: "No invitation arrived within the window." }]);
    expect(summaries.linux).toMatchObject({ ok: true, step: "done", room: "removed" });
    expect(summaries.windows).toMatchObject({ ok: false, step: "wait for the code", reason: "The window closed first.", room: "removed", signedOut: true, cleaned: true });
    expect(summaries.windows!.disk).toEqual({ repository: { untouched: true }, workspaces: [] });
    w.checkClean(secrets);
  }, 15 * 60_000);

  it("stops both sides when the window closes partway", async () => {
    const w = await world(["linux"], { window: 90, hostWindow: 57, delay: 8 });
    await w.open();
    const { hosts, secrets } = await w.journey();
    const summaries = await w.finished();
    expect(w.seconds()).toBeLessThan(75);
    expect(hosts).toMatchObject([{ ok: false, reason: "The window closed first." }]);
    expect(["wait for the invitation", "pair", "wait for approval"]).not.toContain(hosts[0]!.step);
    expect(summaries.linux).toMatchObject({ ok: false, step: expect.stringMatching(/^serve the device/), reason: "The window closed first.", room: "removed", signedOut: true, cleaned: true });
    w.checkClean(secrets);
  }, 10 * 60_000);
});

describe("what the Relay journey relies on", () => {
  it.skipIf(process.platform === "win32")("takes only a whole, private file, once", async () => {
    const folder = temp("zhand-"), name = `${randomUUID()}.json`, file = join(folder, name);
    const said: string[] = [];
    const taken = handover(folder).take<{ code: string }>(name, AbortSignal.timeout(10_000), line => said.push(line));
    writeFileSync(file, "{\"code\":", { mode: 0o644 });
    await expect.poll(() => said.length).toBe(1);
    chmodSync(file, 0o600);
    await sleep(600);
    writeFileSync(file, JSON.stringify({ code: "ABC123" }));
    expect(await taken).toEqual({ code: "ABC123" });
    expect(readdirSync(folder)).toEqual([]);
    expect(said.join()).not.toContain("ABC123");
    chmodSync(folder, 0o777);
    expect(() => handover(folder)).toThrow("writable by it alone");
  });
  it("reads what the app's own engine keeps", () => {
    const folder = temp("zengine-");
    setZerosDbPathForTesting(join(folder, "zeros.db"));
    try {
      openZerosDb();
      expect(engineRows(folder)).toEqual({ workspaces: [], chats: [] });
    } finally {
      closeZerosDb();
      setZerosDbPathForTesting(null);
    }
  });
  it("finds a secret split across what it reads at once, and only in files changed since", () => {
    const folder = temp("zfind-"), secret = randomUUID();
    writeFileSync(join(folder, "split"), "x".repeat((1 << 20) - 10) + secret);
    writeFileSync(join(folder, "other"), "nothing");
    expect(filesHolding([folder], 0, [secret])).toEqual([join(folder, "split")]);
    expect(filesHolding([folder], Date.now() + 60_000, [secret])).toEqual([]);
  });
});
