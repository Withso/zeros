// A Local terminal in the packaged app on a Mac: whose folders are on its PATH, and do builds that don't quote it work?
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { machineClicks } from "./machine-clicks";
import { exact, until } from "./own-mac-proof";

const click = { timeout: 20_000 };

async function localWorkspace(page: Page, root: string, stage: (name: string) => void) {
  await page.getByRole("button", exact("Create workspace")).filter({ visible: true }).first().click(click);
  const create = page.locator('main[aria-labelledby="create-workspace-title"]');
  await create.waitFor(click);
  const runOn = create.getByRole("button", exact("Run on"));
  if (await runOn.isVisible()) {
    await runOn.click(click);
    await page.getByRole("menuitem", exact("This Mac")).click(click);
  } else if (await create.getByRole("tab", exact("This Mac")).isVisible()) await create.getByRole("tab", exact("This Mac")).click(click);
  const picker = create.getByRole("button", exact("Choose project"));
  await picker.click(click);
  await page.getByRole("menuitem", exact("Start from scratch")).click(click);
  const dialog = page.getByRole("dialog", exact("Create project"));
  await dialog.getByRole("textbox", exact("Parent folder")).fill(root);
  await dialog.getByRole("textbox", exact("Project name")).fill("paths-proof");
  const publish = dialog.getByRole("switch");
  if (await publish.getAttribute("aria-checked") === "true") await publish.click(click);
  await dialog.getByRole("button", exact("Create")).click(click);
  await dialog.waitFor({ state: "hidden", ...click });
  await picker.filter({ hasText: "paths-proof" }).waitFor(click);
  stage("repository-made");
  await create.getByRole("button", exact("Create")).click(click);
  await page.locator('[data-workspace-tab][data-workspace-id][data-active="true"]:visible').first().waitFor({ timeout: 60_000 });
  stage("workspace-made");
}

export async function checkLocalPaths(input: { page: Page; root: string; repository: string; stage(name: string): void; picture(name: string): Promise<unknown> }) {
  const { page, root, repository, stage, picture } = input, out = join(root, "out"), read = (name: string) => existsSync(join(out, name)) ? readFileSync(join(out, name), "utf8").trim() : "";
  mkdirSync(join(out, "build"), { recursive: true });
  writeFileSync(join(out, "build", "Makefile"), "SHELL := env PATH=$(PATH) /bin/sh\nall:\n\t@echo made > ../made\n");
  // Unquoted on purpose, as in many build scripts.
  writeFileSync(join(root, "check.sh"), `cd '${out}' || exit 1
printf '%s' "$PATH" > path
command -v git > which
env PATH=$PATH git --version > version 2>&1; echo $? > version-exit
(cd build && make) > make 2>&1; echo $? > make-exit
GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 git ls-remote 'https://github.com/${repository}' > remote 2>&1; echo $? > remote-exit
echo yes > done
`);
  await localWorkspace(page, root, stage);
  let shell: Awaited<ReturnType<ReturnType<typeof machineClicks>["terminal"]>> | undefined;
  await until(async () => { shell = await machineClicks(page).terminal().catch(() => undefined); return !!shell; }, 60_000);
  stage("terminal");
  await shell!.type(`sh '${join(root, "check.sh")}'`);
  await until(async () => read("done") === "yes", 90_000);
  await picture("terminal");
  const entries = read("path").split(":"), home = homedir(), told = (text: string) => text.replaceAll(root, "[root]").replaceAll(home, "~");
  return {
    helpers: entries.filter(entry => entry.startsWith(join(home, ".zeros-run") + "/")).length, first: told(entries[0] ?? ""),
    withSpace: entries.filter(entry => entry.includes(" ")).map(told), git: told(read("which")), version: `${read("version-exit")} ${told(read("version")).slice(0, 120)}`,
    make: `${read("make-exit")} ${told(read("make")).slice(0, 200)}`, made: read("made"), remote: `${read("remote-exit")} ${read("remote-exit") === "0" ? `${read("remote").split("\n").length} refs` : told(read("remote")).slice(0, 200)}`,
    inRun: readdirSync(join(home, ".zeros-run")).map(name => name.replace(/\d+-[^-]+$/, "#")),
  };
}
