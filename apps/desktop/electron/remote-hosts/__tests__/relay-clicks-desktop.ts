// Three other machines used by clicks in one window of the app. Each machine
// goes on by itself: one that fails is named with its step and a picture, and
// costs only itself. relay-journey-host.ts --clicks is each machine's half.
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { githubQuestionText } from "../../../shared/remote-github-confirmation";
import { machineClicks, TITLE, escaped } from "./machine-clicks";
import { before, handover, printOf, TYPED, type Confirmed, type Pasted } from "./relay-journey-handover";
import { promptFor } from "./scripted-opencode-model";

export interface ClickOutcome {
  /** The name it was started with, and the one it gave itself. */
  name: string; machine: string; ok: boolean; step: string; reason?: string;
  seconds: Record<string, number>;
  /** Prints of what was typed and saved there, to compare with the machine's own summary. */
  note: string; saved: string;
}
const CLOSING = 30_000, ASKING = 15_000;
/** A person looks before they click. A menu opened while the window still changes workspaces closes again. */
const SETTLING = 1_000;

export async function clickJourney(page: Page, names: readonly string[], options: {
  handover: string; waitMs: number; windows: 1 | 2; windowSeconds?: number;
  say(line: string): void; picture(name: string): Promise<unknown>;
  /** The system's GitHub questions so far, and the person at this Mac allowing the next one. */
  questions: { asked(): Promise<readonly string[]>; allow(): void };
}): Promise<{ hosts: ClickOutcome[]; secrets: string[] }> {
  const files = handover(options.handover), clicks = machineClicks(page), { say } = options, secrets: string[] = [];
  const hosts = names.map((name): ClickOutcome => ({ name, machine: name, ok: true, step: "wait for the invitation", seconds: {}, note: "", saved: "" }));
  const well = () => hosts.filter(host => host.ok);
  let began = Date.now(), ends = Date.now() + options.waitMs;
  const token = (label: string) => { const text = `${label}-${randomUUID()}`; secrets.push(text); return text; };
  /** One step on one machine. What fails is said once, and this machine is left alone after it. */
  async function step(host: ClickOutcome, name: string, work: () => Promise<unknown>) {
    if (!host.ok) return;
    host.step = name;
    host.seconds[name] = Math.round((Date.now() - began) / 100) / 10;
    say(`${host.name}: ${name} (${host.seconds[name]}s)`);
    const late = new AbortController(), closing = setTimeout(() => late.abort(new Error("The window closed first.")), Math.max(0, ends - Date.now()));
    try { await before(late.signal, work()); } catch (error) {
      host.ok = false;
      host.reason = String(error).split("\n").slice(0, 3).join(" ").replace(/"(?:secret|code)":"[^"]*"/g, "").slice(0, 300);
      say(`${host.name}: stopped at "${name}": ${host.reason}`);
      await options.picture(`${host.name} ${name}`);
      // Whatever it left open must not cover the next machine's work.
      for (let press = 0; press < 3; press++) await page.keyboard.press("Escape").catch(() => {});
    } finally { clearTimeout(closing); }
  }

  await clicks.openMachines();
  say("ready for the invitations");
  const waiting = new AbortController(), wait = setTimeout(() => waiting.abort(new Error("No invitation arrived.")), options.waitMs);
  const platforms = new Map<string, NodeJS.Platform>();
  const arrived = new Map(hosts.map(host => [host, files.take<Pasted>(`invitation-${host.name}.json`, waiting.signal, say).then(invited => ({ host, invited }), () => ({ host, invited: null }))]));
  try {
    while (arrived.size) {
      const { host, invited } = await Promise.race(arrived.values());
      arrived.delete(host);
      if (ends === began + options.waitMs || !platforms.size) began = Date.now();
      await step(host, "add it under Machines", async () => {
        if (!invited) throw new Error("No invitation arrived.");
        ends = invited.until - CLOSING;
        // One is here, so its window is open: the others come within it or not at all.
        setTimeout(() => waiting.abort(new Error("No invitation arrived within the window.")), Math.max(0, ends - Date.now())).unref();
        host.machine = (JSON.parse(invited.text) as { name: string }).name;
        platforms.set(host.name, invited.platform);
        // One that failed before this may have left Settings.
        await clicks.openMachines();
        files.write(`code-${host.name}.json`, { code: await clicks.startAdding(invited.text) } satisfies Confirmed);
        say(`code-${host.name}.json is ready`);
        await clicks.added(10 * 60_000);
        await clicks.reads(host.machine, "Online", 30_000);
      });
    }
  } finally {
    clearTimeout(wait);
    for (const { name } of hosts) files.discard(`code-${name}.json`);
  }
  if (options.windows === 2 && well().length) {
    say(`paired: ${well().map(host => host.name).join(", ")}. Close this window, then open the second`);
    ends = Date.now() + options.waitMs;
    await step(well()[0]!, "wait for the first window to close", async () => { await clicks.openMachines(); await clicks.reads(well()[0]!.machine, "Offline", options.waitMs); });
    if (well().length) await Promise.race(well().map(host => clicks.reads(host.machine, "Online", options.waitMs))).catch(() => {});
    began = Date.now();
    ends = began + (options.windowSeconds ?? 315) * 1000 - CLOSING;
    for (const host of well()) await step(host, "be back in the second window", async () => {
      if (await clicks.reads(host.machine, "Online", 20_000).then(() => true, () => false)) return;
      await clicks.choose(host.machine, "Connect");
      await clicks.reads(host.machine, "Online", 40_000);
    });
  }

  const open = async ({ machine }: ClickOutcome) => { await clicks.leave(); await clicks.row(machine, TITLE).click(); await clicks.chat(promptFor("allow")).waitFor({ timeout: 15_000 }); await page.waitForTimeout(SETTLING); };
  const typeThere = async (host: ClickOutcome, line: string) => { await open(host); const terminal = await clicks.terminal(); await terminal.type(line); };
  for (const host of hosts) {
    await step(host, "create a workspace with its first message", async () => { await clicks.createOn(host.machine); await clicks.create(promptFor("allow")); });
    await step(host, "answer the approval", async () => { await clicks.approve(); await clicks.chat("Finished").waitFor({ timeout: 40_000 }); await clicks.row(host.machine, TITLE).waitFor({ timeout: 10_000 }); });
    await step(host, "send a message", () => clicks.send(`And once more on ${host.name}`));
    await step(host, "see the diff", async () => { secrets.push(await clicks.diff()); });
    await step(host, "type in a terminal", async () => {
      const terminal = await clicks.terminal(), text = token(`typed-on-${host.name}`);
      host.note = printOf(text);
      await terminal.type(`echo ${text} > ${TYPED.note}`);
      await terminal.type(`${platforms.get(host.name) === "win32" ? "type" : "cat"} README.md`);
      await terminal.shows(new RegExp(escaped(secrets.at(-2)!)));
    });
    await step(host, "commit", () => clicks.commit());
    await step(host, "push up to GitHub's answer", async () => {
      const { questions } = options, before = (await questions.asked()).length, asked = async () => (await questions.asked()).slice(before);
      questions.allow();
      const close = await clicks.push(async () => {
        for (const until = Date.now() + ASKING; !(await asked()).length;) {
          if (Date.now() > until) throw new Error("The first press of Push showed no GitHub question.");
          await page.waitForTimeout(200);
        }
      });
      const all = await asked();
      if (all.length !== 1 || all[0] !== githubQuestionText(host.machine, "", "").message) throw new Error(`Push asked: ${all.join(" | ")}`);
      await close();
    });
    await step(host, "save a file, then discard it", async () => {
      const text = token(`saved-on-${host.name}`);
      host.saved = printOf(text);
      await clicks.save(text);
      await clicks.discard(text);
    });
    await step(host, "start and stop setup", () => clicks.setup());
    await step(host, "start and stop a run", () => clicks.run("run output"));
  }

  const [away] = well();
  if (away) await step(away, "go offline and come back by itself", async () => {
    await typeThere(away, `echo now > ${TYPED.away}`);
    const line = page.locator("[data-active]").filter({ has: clicks.row(away.machine, TITLE) }).getByText(/Offline/).first();
    await line.waitFor({ timeout: 40_000 });
    const other = well().find(host => host !== away);
    if (other) { await open(other); await clicks.chat("Finished").waitFor({ timeout: 10_000 }); }
    await open(away);
    await clicks.chat(promptFor("allow")).waitFor({ timeout: 10_000 });
    await clicks.chat("Finished").waitFor({ timeout: 10_000 });
    await options.picture(`${away.name} offline`);
    if (!await line.isVisible()) throw new Error("It was back before its saved chat was read.");
    await line.waitFor({ state: "hidden", timeout: 90_000 });
  });
  for (const host of hosts) await step(host, "say that it is finished", () => typeThere(host, `echo now > ${TYPED.finish}`));
  const [, second, third] = well();
  if (second) await step(second, "disconnect", async () => {
    await clicks.openMachines();
    await clicks.choose(second.machine, "Disconnect");
    await clicks.reads(second.machine, "Offline", 15_000);
    await clicks.leave();
    await clicks.row(second.machine, TITLE).waitFor({ timeout: 10_000 });
  });
  const forgotten = third ?? second;
  if (forgotten) await step(forgotten, "forget", async () => {
    await clicks.openMachines();
    await clicks.choose(forgotten.machine, "Forget");
    await page.getByRole("dialog").getByRole("button", { name: "Forget", exact: true }).click();
    // Forget is for this Mac: the person's own computer stays in their account.
    await clicks.unadded(forgotten.machine).waitFor({ timeout: 15_000 });
    await clicks.leave();
    await clicks.row(forgotten.machine, TITLE).waitFor({ state: "hidden", timeout: 10_000 });
    for (const host of well()) if (host !== forgotten) await clicks.row(host.machine, TITLE).waitFor({ timeout: 10_000 });
  });
  for (const host of well()) { host.step = "done"; }
  return { hosts, secrets };
}
