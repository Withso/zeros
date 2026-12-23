// H1 between two Macs of one person: one serves its own work, the other opens it.
// Each runs this at the same time. Only the invitation and its code are carried between them.
import { hostname } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { runningMacHosts } from "../../../src/engine/host/direct-registration";
import { packagedWriter, showMachines, visibleLocalChat } from "./installed-own-mac";
import { back, connector, exact, pasteInvitation, sameWriter, terminalInvite, until, visibleOnce, type Model } from "./own-mac-proof";
import { pause, type Handover } from "./relay-journey-handover";

const timeout = 20_000, minutes = 60_000;
/** Written by the Mac that serves: its line, and what its scripted model answers to. */
export interface Shared { line: string; computer: string; asks: Pick<Model, "prompt" | "reply" | "sent" | "typed" | "both" | "away" | "returned" | "rounds"> }

export async function serveThisMac({ data, app, localWorkspace, chatId, model, files, login, reopen, stage, ...start }: {
  page: Page; data: string; app: string; owner: ReturnType<typeof packagedWriter>; localWorkspace: string; chatId: string;
  model: Model; files: Handover; login(): Promise<boolean>; stage(step: string): void;
  /** Quits the app and its engine, and opens it again. */
  reopen(): Promise<Page>;
}) {
  let { page, owner } = start;
  const engine = realpathSync(join(app, "Contents", "Resources", "zeros-engine"));
  const toggle = () => page.getByRole("switch", exact("Remote access"));
  const local = () => page.locator(`[data-workspace-tab][data-workspace-id="${localWorkspace}"]`);
  const served = () => runningMacHosts().some(host => host.profileRoot === join(data, "remote") && host.writerBootId === owner.bootId);
  const type = async (text: string) => {
    await page.locator('[data-composer-ask] [contenteditable="true"]:visible').click({ timeout });
    await page.keyboard.insertText(text);
    await page.keyboard.press("Enter");
  };
  await showMachines(page);
  if (await toggle().isChecked() || connector(owner.pid, engine)) throw new Error("Expected a fresh profile");
  const on = async () => {
    await toggle().click({ timeout });
    await until(() => toggle().isChecked(), 150_000);
  };
  const off = async () => {
    await showMachines(page);
    if (await toggle().isChecked()) await toggle().click({ timeout });
    await until(async () => !await toggle().isChecked() && !await login());
  };
  /** A new engine serves, nobody touched the switch, and both Macs go on in the chat. */
  const reachable = async ({ here, there }: Model["rounds"][number]) => {
    const { bootId } = owner;
    await until(() => {
      try { owner = packagedWriter(data, app); } catch { return false; }
      return owner.bootId !== bootId;
    }, 3 * minutes);
    await until(served, 5 * minutes);
    await showMachines(page);
    if (!await toggle().isChecked() || !await login()) throw new Error("The switch went off");
    await back(page);
    await local().click({ timeout });
    await type(here.ask);
    await visibleOnce(page, here.reply);
    await page.getByText(there.reply, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 4 * minutes });
  };
  try {
    stage("confirm");
    await on();
    stage("waiting");
    await until(served, 15 * minutes);
    stage("invite");
    const term = terminalInvite(engine);
    try {
      const { prompt, reply, sent, typed, both, away, returned, rounds } = model;
      files.write("shared.json", { line: await term.line(), computer: hostname().slice(0, 64), asks: { prompt, reply, sent, typed, both, away, returned, rounds } } satisfies Shared);
      const { code } = await files.take<{ code: string }>("code.json", AbortSignal.timeout(4 * minutes));
      await term.type(code);
      await term.ended();
    } finally { term.close(); }
    stage("paired");
    await back(page);
    await local().click({ timeout });
    if (await visibleLocalChat(page) !== chatId) throw new Error("Different Local chat selected");
    await page.getByText(model.sent.done, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 3 * minutes });
    stage("received");
    for (const text of [model.prompt, model.reply, model.sent.done]) await visibleOnce(page, text);
    if (model.count() !== 1 || !sameWriter(data, app, owner)) throw new Error("Unexpected delivery");
    await type(model.slow);
    await until(() => model.talk.ended, 2 * minutes);
    stage("stopped");
    await type(model.typed.ask);
    await page.getByText(model.typed.done, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 2 * minutes });
    stage("answered");
    await type(model.both.ask);
    await files.take("both.json", AbortSignal.timeout(5 * minutes));
    // Here the card has the agent's own words.
    await page.locator("[data-permission-card]:visible").getByRole("button", { name: /^Allow once/ }).click({ timeout });
    await visibleOnce(page, model.both.done);
    stage("answered-here");
    // Time for the other Mac to see the answer before this one goes, here and below.
    await pause(10_000, AbortSignal.timeout(minutes));
    // The other Mac has the chat open, and loses this one while the chat goes on here.
    await off();
    stage("away");
    await back(page);
    await local().click({ timeout });
    await type(model.away.ask);
    await visibleOnce(page, model.away.reply);
    await pause(30_000, AbortSignal.timeout(minutes));
    await showMachines(page);
    // macOS asks again.
    stage("confirm-again");
    await on();
    await back(page);
    await local().click({ timeout });
    await page.getByText(model.returned.reply, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 4 * minutes });
    stage("returned");
    await pause(10_000, AbortSignal.timeout(minutes));
    page = await reopen();
    await reachable(model.rounds[0]!);
    stage("reopened");
    await pause(10_000, AbortSignal.timeout(minutes));
    process.kill(owner.pid, "SIGKILL");
    await reachable(model.rounds[1]!);
    stage("restarted");
    await pause(10_000, AbortSignal.timeout(minutes));
  } catch (error) {
    await off().catch(() => {});
    throw error;
  }
  await off();
  stage("off");
  await back(page);
  await local().click({ timeout });
  await type(model.local);
  await visibleOnce(page, model.again);
  if (model.count() !== 1 || !sameWriter(data, app, owner)) throw new Error("Writer changed");
}

export async function useOtherMac({ page, files, stage }: { page: Page; files: Handover; stage(step: string): void }) {
  await showMachines(page);
  stage("ready");
  const { line, computer, asks } = await files.take<Shared>("shared.json", AbortSignal.timeout(20 * minutes));
  stage("paste");
  const { code, approved } = await pasteInvitation(page, Promise.resolve(line));
  files.write("code.json", { code });
  stage("code");
  await approved(4 * minutes);
  await page.getByText("Online", { exact: true }).waitFor({ timeout: 90_000 });
  await back(page);
  stage("open");
  const row = page.locator(`[aria-label^="Open workspace "][aria-label$=${JSON.stringify(", " + computer)}]`).first();
  await row.click({ timeout: 40_000 });
  const dock = page.locator("[data-remote-chat-dock]:visible"), card = page.locator("[data-permission-card]:visible");
  await dock.waitFor({ timeout });
  const shown = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const send = async (text: string) => {
    await dock.getByRole("textbox", exact("Message")).fill(text, { timeout });
    await dock.getByRole("button", exact("Send message")).click({ timeout });
  };
  const approve = async (done: string, wait = 40_000) => {
    await card.getByRole("button", { name: /Approve once/ }).click({ timeout: wait });
    await visibleOnce(page, done);
  };
  stage("remote");
  await send(asks.prompt);
  await visibleOnce(page, asks.reply);
  await visibleOnce(page, asks.prompt);
  stage("approve");
  await send(asks.sent.ask);
  await approve(asks.sent.done);
  stage("changes");
  await page.getByText("Changes", { exact: true }).first().click({ timeout });
  await page.getByText(asks.sent.write).filter({ visible: true }).last().waitFor({ timeout });
  stage("stop");
  await page.getByText(/word\d/).filter({ visible: true }).first().waitFor({ timeout: 90_000 });
  await page.getByRole("button", exact("Stop agent")).first().click({ timeout });
  stage("answer");
  await approve(asks.typed.done, 90_000);
  stage("answered-there");
  await card.waitFor({ timeout: 90_000 });
  files.write("both.json", {});
  // Someone carries that file to the other Mac first.
  await card.waitFor({ state: "hidden", timeout: 4 * minutes });
  // The other Mac answered it, and its agent works on.
  if (!await page.getByRole("button", exact("Stop agent")).first().isVisible() || await shown(asks.both.done).isVisible()) throw new Error("The request stayed until the turn was over");
  await visibleOnce(page, asks.both.done);
  const offline = page.getByText(/Offline$/).filter({ visible: true }).first();
  stage("away");
  await offline.waitFor({ timeout: 90_000 });
  // What was read stays, all the while.
  for (let n = 0; n < 50; n += 1, await pause(200, AbortSignal.timeout(minutes)))
    if (!await shown(asks.reply).isVisible()) throw new Error("The chat went away");
  if (await shown(asks.away.reply).isVisible()) throw new Error("It was not away");
  await shown(asks.away.reply).waitFor({ timeout: 6 * minutes });
  for (const text of [asks.prompt, asks.reply, asks.away.ask, asks.away.reply]) await visibleOnce(page, text);
  stage("back");
  await send(asks.returned.ask);
  await visibleOnce(page, asks.returned.reply);
  for (const { here, there } of asks.rounds) {
    stage("gone");
    await offline.waitFor({ timeout: 3 * minutes });
    stage("back-by-itself");
    await shown(here.reply).waitFor({ timeout: 10 * minutes });
    await send(there.ask);
    await visibleOnce(page, there.reply);
    if (await offline.isVisible()) throw new Error("It still says Offline");
  }
  stage("offline");
  await offline.waitFor({ timeout: 90_000 });
  await visibleOnce(page, asks.reply);
}
