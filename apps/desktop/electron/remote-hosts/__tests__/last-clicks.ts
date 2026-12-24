// The last clicks of remote workspaces in the packaged Mac app: archiving a Local workspace with work in a submodule, and
// on another computer installing Cursor, asking for its sign-in, and the Git row of a workspace there. The clicks are the
// same in the installed app and in the rehearsal's window.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import Database from "better-sqlite3";
import { agentReleases } from "../../../src/engine/host/agent-releases";
import { machineClicks } from "./machine-clicks";
import { showMachines } from "./installed-own-mac";
import { exact, pasteInvitation, until } from "./own-mac-proof";
import { CANCELLED, CLEAN, type Confirmed, type Handover, type Pasted } from "./relay-journey-handover";
import { promptFor } from "./scripted-opencode-model";

const timeout = 20_000, minutes = 60_000;
export const CURSOR = agentReleases("cursor", "linux-x64")[0]!.version;
/** What a computer without GitHub can't show. */
export const NOT_AVAILABLE = ["the pull request's badge", "Create PR turned on", "a finished Push"] as const;
type Picture = (name: string) => Promise<unknown>;
const CURSOR_LINK = /^https:\/\/cursor\.com\/loginDeepControl\?/;

function stored(data: string, by: "chat" | "workspace", id: string) {
  const db = new Database(join(data, "zeros.db"), { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT w.id, w.path, w.archived_at AS archived FROM workspaces w ${by === "chat" ? "JOIN chats c ON c.folder = w.path WHERE c.id = ?" : "WHERE w.id = ?"}`)
      .get(id) as { id: string; path: string; archived: number | null } | undefined;
  } finally { db.close(); }
}

/** `root`: a private folder for the repository that becomes the submodule. */
export async function archiveWithSubmodule({ page, data, root, chatId, stage, picture }: { page: Page; data: string; root: string; chatId: string; stage(step: string): void; picture: Picture }) {
  await until(() => !!stored(data, "chat", chatId));
  const { id, path: tree } = stored(data, "chat", chatId)!, source = join(root, "lib-source"), only = join(tree, "lib", "only-here.txt");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "lib.txt"), "lib\n");
  git(source, "add", "lib.txt");
  git(source, "commit", "-q", "-m", "lib");
  git(tree, "submodule", "add", "-q", source, "lib");
  git(tree, "commit", "-q", "-m", "Add lib");
  writeFileSync(only, "only here\n");
  const head = git(tree, "rev-parse", "HEAD");
  stage("submodule-made");

  const archive = page.getByRole("button", { name: /^Archive workspace / });
  const row = page.getByRole("button", { name: /^Open workspace / });
  const question = page.locator("[data-sonner-toast]").filter({ hasText: "Archive workspace with unsaved work in lib?" });
  const ask = async () => {
    if (await archive.count() !== 1) throw new Error("Not one workspace to archive");
    await archive.locator("xpath=ancestor::*[.//button[starts-with(@aria-label, 'Open workspace ')]][1]").hover({ timeout });
    await archive.click({ timeout });
    await question.getByText("An archive can't keep files or commits that exist only in a submodule.").waitFor({ timeout });
  };
  await ask();
  await picture("archive question");
  stage("archive-asked");
  await question.getByRole("button", exact("Dismiss")).click({ timeout });
  await question.waitFor({ state: "hidden", timeout });
  await row.first().waitFor({ timeout });
  if (stored(data, "workspace", id)?.archived !== null || readFileSync(only, "utf8") !== "only here\n" || git(tree, "rev-parse", "HEAD") !== head)
    throw new Error("Something changed though it was not archived");
  stage("archive-refused-keeps-all");
  await ask();
  await question.getByRole("button", exact("Archive anyway")).click({ timeout });
  await until(() => !!stored(data, "workspace", id)?.archived && !existsSync(tree), 2 * minutes);
  await archive.waitFor({ state: "hidden", timeout });
  stage("archived");
}

/** Opens the page of the only machine in the list. */
async function installCursor(page: Page, files: Handover, opened: () => Promise<string | undefined>, stage: (step: string) => void, picture: Picture) {
  const group = page.locator("section").filter({ has: page.getByRole("heading", exact("Agents")) }), dialog = page.getByRole("dialog");
  const button = (name: string) => group.getByRole("button", exact(name)), done = page.getByText(/^Installed Cursor on /);
  const installing = group.getByText(/^Installing… \d+%$/), signedOut = group.getByText(`Not signed in · ${CURSOR}`, { exact: true });
  await page.getByRole("button", { name: /Online$/ }).click({ timeout });
  await button("Install: Cursor").click({ timeout: 60_000 });
  await installing.waitFor({ timeout: 60_000 });
  stage("cursor-installing");
  await button("Cancel: Cursor").click({ timeout });
  await button("Install: Cursor").waitFor({ timeout });
  if (await done.count()) throw new Error("It was installed all the same");
  files.write(CANCELLED, {});
  await files.take(CLEAN, AbortSignal.timeout(4 * minutes));
  stage("cursor-cancelled");

  await button("Install: Cursor").click({ timeout });
  await button("Cancel: Cursor").waitFor({ timeout });
  const shown: number[] = [];
  for (const end = Date.now() + 10 * minutes; !await done.count(); await page.waitForTimeout(100)) {
    if (Date.now() > end || await button("Install: Cursor").count()) throw new Error("It was not installed");
    const percent = /(\d+)%/.exec(await installing.textContent({ timeout: 100 }).catch(() => null) ?? "")?.[1];
    if (percent && Number(percent) !== shown.at(-1)) shown.push(Number(percent));
  }
  if (shown.length < 2 || shown.some((percent, at) => percent < (shown[at - 1] ?? 0))) throw new Error("The percentage did not only rise");
  await signedOut.waitFor({ timeout });
  stage("cursor-installed");

  await button("Sign in: Cursor").click({ timeout });
  await dialog.getByText(/^Sign in to Cursor on /).waitFor({ timeout });
  await dialog.getByText("Continue with your Cursor account in your browser.", { exact: true }).waitFor({ timeout });
  if (await dialog.getByText(/ChatGPT/).count()) throw new Error("It asks for ChatGPT");
  const open = dialog.getByRole("button", exact("Open Cursor"));
  await until(() => open.isEnabled(), minutes);
  await picture("cursor sign in");
  await open.click({ timeout });
  await until(async () => CURSOR_LINK.test(await opened() ?? ""));
  stage("cursor-link-opened");
  await dialog.getByRole("button", exact("Cancel")).click({ timeout });
  await dialog.waitFor({ state: "hidden", timeout });
  await signedOut.waitFor({ timeout });
  stage("cursor-still-signed-out");
}

/** The one Git action of a workspace there, and why it can't be pressed. */
async function followRow(page: Page, machine: string, stage: (step: string) => void, picture: Picture) {
  const clicks = machineClicks(page), actions = ["Resolve", "Commit", "Pull", "Push", "Create PR"];
  const only = async (name: string, off?: string) => {
    const action = clicks.button(name);
    await action.waitFor({ timeout: 40_000 });
    await until(async () => (await action.getAttribute("aria-disabled") === "true") === !!off);
    for (const other of actions) if (other !== name && await clicks.button(other).count()) throw new Error("Another Git action is there too");
    if (await page.getByRole("link", { name: /^Open PR #/ }).count()) throw new Error("There is a pull request");
    if (!off) return;
    await action.hover({ timeout });
    await page.getByRole("tooltip").getByText(off, { exact: true }).first().waitFor({ timeout });
    await picture(`row ${name} off`);
    await page.mouse.move(0, 0);
  };
  await clicks.createOn(machine);
  await page.getByRole("textbox", { name: "Prompt" }).filter({ visible: true }).last().fill("Hello there");
  await page.locator("[data-remote-create]").getByRole("button", exact("Create")).click({ timeout });
  await clicks.chat("Hello there").waitFor({ timeout: 60_000 });
  await clicks.tab("Changes");
  await only("Create PR", "Nothing to PR yet — this branch has no changes");
  stage("row-nothing-new");
  await clicks.send(promptFor("allow"));
  await clicks.approve();
  await only("Commit");
  stage("row-commit");
  await clicks.commit();
  await only("Push");
  stage("row-push");
  return () => only("Push", "Connect to the other computer first.");
}

/** The app's side. `opened`: the last address the app gave to the browser. */
export async function lastClicks({ page, files, stage, name, opened, waitMs, picture }: {
  page: Page; files: Handover; stage(step: string): void; name: string; opened(): Promise<string | undefined>; waitMs: number; picture: Picture;
}) {
  let done = false;
  const end = () => { if (!done) files.write("done.json", {}); done = true; };
  try {
    await showMachines(page);
    const { text } = await files.take<Pasted>(`invitation-${name}.json`, AbortSignal.timeout(waitMs));
    const { code, approved } = await pasteInvitation(page, Promise.resolve(text));
    files.write(`code-${name}.json`, { code } satisfies Confirmed);
    await approved(4 * minutes);
    stage("computer-added");
    await installCursor(page, files, opened, stage, picture);
    const offline = await followRow(page, (JSON.parse(text) as { name: string }).name, stage, picture);
    end();
    await offline();
    stage("row-offline");
  } finally { end(); }
  for (const what of NOT_AVAILABLE) console.log(`[last-clicks] not available without GitHub: ${what}`);
}
