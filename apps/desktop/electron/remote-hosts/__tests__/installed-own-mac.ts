import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { DEV_SESSION_ASSIGNMENT_ENV, takeDevSessionAssignmentPath } from "../../dev-workos-desktop-session";

export function ownMacSignIn(input: NodeJS.ProcessEnv = process.env) {
  if (input.ZEROS_TEST_HANDOVER) return "account";
  return input.ZEROS_DEV_SESSION_ASSIGNMENT ? "assignment" : null;
}

export function assignedLaunch(base: Record<string, string>, input: NodeJS.ProcessEnv = process.env) {
  const path = takeDevSessionAssignmentPath(input);
  if (!path) throw new Error("The installed Mac check requires a Dev fixture assignment");
  return { ...base, [DEV_SESSION_ASSIGNMENT_ENV]: path };
}

const exact = (name: string) => ({ name, exact: true });
const rail = (page: Page) => page.locator("[data-app-rail]");
const click = { timeout: 30_000 };

export async function showMachines(page: Page) {
  const settings = page.locator('nav[aria-label="Settings sections"]');
  if (!await settings.isVisible()) await rail(page).getByRole("button", exact("Settings")).click(click);
  await settings.getByRole("tab", exact("Internal")).click({ timeout: 60_000 });
  const toggle = page.getByRole("switch", exact("Remote workspaces"));
  if (await toggle.getAttribute("aria-checked") === "false") await toggle.click(click);
  await settings.getByRole("tab", exact("Machines")).click(click);
  await page.getByRole("heading", { ...exact("Machines"), level: 1 }).waitFor(click);
}

export async function visibleLocalChat(page: Page) {
  const active = page.locator([
    '[data-session-switcher] [data-session-crumb]:visible',
    '[role="tab"][aria-selected="true"][data-chat-id]:visible',
    '[data-pane-session-bar][data-focused="true"][data-chat-id]:visible',
  ].join(", ")).last();
  await active.waitFor(click);
  const id = await active.getAttribute("data-session-crumb") ?? await active.getAttribute("data-chat-id");
  if (!id) throw new Error("No Local chat selected");
  return id;
}

export type OpenCodeState = {
  found: boolean | null;
  version: string | null;
  enabled: boolean | null;
  models: number | null;
};

export const openCodeState = (): OpenCodeState => ({ found: null, version: null, enabled: null, models: null });

export async function createPersonalChat(page: Page, root: string, stage: (name: string) => void = () => {},
  openCode = openCodeState()): Promise<string> {
  await rail(page).getByRole("button", exact("Create workspace")).click(click);
  const create = page.locator('main[aria-labelledby="create-workspace-title"]');
  await create.waitFor(click);
  stage("chat-opened");
  const runOn = create.getByRole("button", exact("Run on"));
  if (await runOn.isVisible()) {
    await runOn.click(click);
    await page.getByRole("menuitem", exact("This Mac")).click(click);
  } else {
    const local = create.getByRole("tab", exact("This Mac"));
    if (await local.isVisible()) await local.click(click);
  }
  const picker = create.getByRole("button", exact("Choose project"));
  await picker.click(click);
  await page.getByRole("menuitem", exact("Start from scratch")).click(click);
  const dialog = page.getByRole("dialog", exact("Create project"));
  await dialog.getByRole("textbox", exact("Parent folder")).fill(root);
  await dialog.getByRole("textbox", exact("Project name")).fill("local-proof");
  const publish = dialog.getByRole("switch");
  if (await publish.getAttribute("aria-checked") === "true") await publish.click(click);
  if (await publish.getAttribute("aria-checked") !== "false") throw new Error("GitHub publishing is not off");
  await dialog.getByRole("button", exact("Create")).click(click);
  await dialog.waitFor({ state: "hidden", ...click });
  await picker.filter({ hasText: "local-proof" }).waitFor(click);
  if ((await picker.innerText()).trim() !== "local-proof") throw new Error("Local project not selected");
  stage("repository-made");
  await create.locator("[data-model-pill-label]:visible").click(click);
  const models = page.locator("[data-model-picker-panel]");
  // Managed providers discover models on their own page. Search alone
  // only sees the provider whose list has already loaded.
  const visited = new Set<string>();
  for (;;) {
    const agent = await models.locator("[data-model-page]").getAttribute("data-model-page", click);
    if (agent === "opencode") break;
    if (!agent || !/^[a-z0-9._-]+$/i.test(agent) || visited.has(agent)) {
      openCode.enabled = false;
      throw new Error("OpenCode is unavailable in Create");
    }
    visited.add(agent);
    await models.getByPlaceholder("Search models").press("ArrowRight", click);
    await models.locator(`[data-model-page]:not([data-model-page="${agent}"])`).waitFor(click);
  }
  openCode.enabled = true;
  const model = models.locator('[data-value="opencode:localtest/qwenlocal"]');
  await model.waitFor({ timeout: 180_000 });
  await model.click(click);
  await models.waitFor({ state: "hidden", ...click });
  await create.getByRole("button", exact("Create")).click(click);
  await page.locator('[data-workspace-tab][data-workspace-id][data-active="true"]:visible').first().waitFor(click);
  stage("workspace-made");
  return visibleLocalChat(page);
}

/** macOS lsof -Fpfa, including read-only observers of the same file. */
export function soleWriter(listing: string, owner: number) {
  let pid: number | undefined, found = false;
  for (const field of listing.split("\n")) {
    if (field.startsWith("p")) pid = Number(field.slice(1));
    if (!field.startsWith("a") || field === "ar") continue;
    if ((field !== "au" && field !== "aw") || pid !== owner) return false;
    found = true;
  }
  return found;
}

/** Each thing the stored chat needs on its own, so a failure names the one that differs. */
export function localChatConditions(data: string, root: string, chatId: string) {
  const db = new Database(join(data, "zeros.db"), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare(`SELECT w.id IS NOT NULL AS workspace, r.root_path IS NOT NULL AS repository,
        w.repo_root = ? AS root, w.organization_id IS NULL AS personal, w.placement = 'local' AS local,
        w.archived_at IS NULL AS active, r.hidden = 0 AS visible
      FROM chats c LEFT JOIN workspaces w ON w.path = c.folder LEFT JOIN repos r ON r.root_path = w.repo_root
      WHERE c.id = ?`).get(realpathSync(join(root, "local-proof")), chatId) as Record<string, number | null> | undefined;
    const met = (name: string) => row?.[name] === 1;
    return { chat: !!row, workspace: met("workspace"), repository: met("repository"), root: met("root"),
      personal: met("workspace") && met("personal"), local: met("local"), active: met("workspace") && met("active"), visible: met("visible") };
  } finally { db.close(); }
}

/** The engine of an installed app, as its processes are named. */
export const packagedEngine = (app: string) =>
  realpathSync(join(app, ...(process.platform === "darwin" ? ["Contents", "Resources"] : ["resources"]), "zeros-engine"));

export function packagedWriter(data: string, bundle: string) {
  const lock = JSON.parse(readFileSync(join(data, "engine-owner.lock"), "utf8"));
  if (lock.mode !== "service" || lock.directory !== data || !Number.isSafeInteger(lock.pid) || lock.pid <= 1 ||
      typeof lock.bootId !== "string" || !lock.bootId) throw new Error("Missing Local service owner");
  const files = (...args: string[]) => execFileSync("/usr/sbin/lsof", ["-nP", ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000,
  });
  const engine = packagedEngine(bundle);
  const pid = String(lock.pid);
  if (!files("-a", "-p", pid, "-d", "txt", "-Fp", "--", engine).split("\n").includes("p" + pid) ||
      !soleWriter(files("-Fpfa", "--", join(data, "zeros.db")), lock.pid))
    throw new Error("The packaged engine is not the sole Local writer");
  return { pid: lock.pid as number, bootId: lock.bootId as string };
}
