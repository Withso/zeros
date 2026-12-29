import { expect } from "@playwright/test";

const SESSIONS = "/apps/desktop/src/renderer/features/agent/sessions-store.ts";
const STORE = "/apps/desktop/src/renderer/state/store.tsx";
const CATALOG = "/apps/desktop/src/renderer/state/cloud-workspace-catalog.ts";
const PROJECTS = "/apps/desktop/src/renderer/state/use-projects.ts";

/** Moving words and loaders rest while Zeros isn't in front, the same for a
 * chat and a row on this Mac and in Cloud, and nothing else waits for it. */
export async function runRestingWordsSmoke(options) {
  const errors = [];
  options.page.on("pageerror", (error) => errors.push(error.message));
  const tools = await prepare(options.page);
  await restingChats(options, tools);
  await restingRows(options, tools);
  expect(errors).toEqual([]);
}

export async function prepare(page) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => {
    globalThis.zerosInFront = true;
    document.hasFocus = () => globalThis.zerosInFront;
    globalThis.framesAsked = 0;
    const ask = globalThis.requestAnimationFrame.bind(globalThis);
    globalThis.requestAnimationFrame = (callback) => { globalThis.framesAsked++; return ask(callback); };
    if (location.pathname.endsWith("harness-stream-renders.html"))
      localStorage.setItem("zeros.experimentalFeatures", JSON.stringify({ gibberishAgentThinking: true }));
  });
  const come = (front) => page.evaluate((front) => {
    globalThis.zerosInFront = front;
    window.dispatchEvent(new Event(front ? "focus" : "blur"));
  }, front);
  /** What moves inside `selector` in a quiet fifth of a second: running animations, and changes made to its elements. */
  const moving = (selector) => page.evaluate(async (selector) => {
    let changes = 0;
    const observer = new MutationObserver((records) => { changes += records.length; });
    for (const element of document.querySelectorAll(selector)) observer.observe(element, { subtree: true, childList: true, characterData: true, attributes: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    observer.disconnect();
    return { changes, animations: document.getAnimations().filter((animation) =>
      animation.playState === "running" && animation.effect?.target?.closest?.(selector)).length };
  }, selector);
  /** Nothing on the whole page moves or asks for a frame. */
  const quiet = (place) => expect.poll(async () => {
    const before = await page.evaluate(() => globalThis.framesAsked);
    const seen = await moving("body");
    return { ...seen, frames: await page.evaluate(() => globalThis.framesAsked) - before };
  }, place).toEqual({ changes: 0, animations: 0, frames: 0 });
  /** How far its light has swept, in ms; the grey under it may be fading too. */
  const swept = (word) => word.evaluate((element) => element.getAnimations().find((animation) => animation.animationName)?.currentTime);
  return { come, moving, quiet, swept };
}

/** What is written behind another app is there on return, and the chat is where it would be anyway. */
export async function restingChats({ page, check, harnessBase }, { come, moving, swept }) {
  const still = () => expect.poll(() => moving("[data-chat='stream-A']")).toEqual({ changes: 0, animations: 0 });
  const chats = {};
  for (const place of ["local", "cloud"]) {
    await page.goto(`${harnessBase}/harness-stream-renders.html?place=${place}`);
    await page.addStyleTag({ content: "main > section { min-width: 900px !important; }" });
    const chat = page.locator("[data-chat='stream-A']");
    const phrase = chat.locator(".zeros-gibberish-thinking");
    await expect(phrase).toBeVisible();
    const write = (from, count) => page.evaluate(async ([from, count]) => {
      for (let line = from; line < from + count; line++) {
        globalThis.streamRenderFixture.appendText(`\n\nLine ${line} of the answer.`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }, [from, count]);
    const scroll = () => chat.locator(".zeros-agent-messages").evaluate((messages) => {
      let box = messages;
      while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      return { top: Math.round(box.scrollTop), left: Math.round(box.scrollHeight - box.clientHeight - box.scrollTop) };
    });
    await write(1, 40);
    await expect.poll(async () => (await scroll()).left).toBeLessThanOrEqual(1);
    const chatMoves = await moving("[data-chat='stream-A']");
    expect(chatMoves.animations).toBeGreaterThan(0);
    expect(chatMoves.changes).toBeGreaterThan(0);

    await come(false);
    // The last lines still fade in; then nothing in the chat moves.
    await still();
    const words = await phrase.textContent();
    await write(41, 40);
    await expect(chat.getByText("Line 80 of the answer.")).toBeAttached();
    await still();
    expect((await scroll()).left).toBeLessThanOrEqual(1);
    const behind = await scroll();
    await come(true);
    expect(await phrase.textContent()).toBe(words);
    expect(await swept(phrase)).toBeLessThan(150);
    await page.waitForTimeout(300);
    const following = await scroll();
    expect(following).toEqual(behind);

    // Someone reading further up stays there.
    await chat.locator(".zeros-agent-messages").hover();
    await page.mouse.wheel(0, -400);
    await expect.poll(async () => (await scroll()).left).toBeGreaterThan(300);
    await come(false);
    await still();
    const reading = (await scroll()).top;
    await write(81, 20);
    await still();
    await come(true);
    await page.waitForTimeout(300);
    expect((await scroll()).top).toBe(reading);
    chats[place] = { following: following.top, reading };
  }
  expect(chats.cloud).toEqual(chats.local);
  check("A chat written behind another app rests, takes the text and stands at the same place on return, in Cloud as on this Mac", true, JSON.stringify(chats));
}

export async function restingRows({ page, check, harnessBase }, { come, moving, quiet, swept }) {
  const open = async (query = "") => {
    await page.goto(`${harnessBase}/harness-app-sidebar.html${query}`);
    await page.waitForFunction(() => typeof globalThis.appSidebarState === "function");
    await expect(page.locator('[data-workspace-id="ws-boston"]')).toBeAttached();
  };
  await open();
  const work = (ids, status = "streaming") => page.evaluate(async ([ids, status, store]) => {
    const { BLANK, useSessionsStore } = await import(store);
    for (const id of ids) useSessionsStore.getState().setSession(id, { ...BLANK, agentId: "claude", status });
  }, [ids, status, SESSIONS]);
  const word = (id) => page.locator(`[data-workspace-id="${id}"] [data-sidebar-status-word]`);
  const shot = async (id) => {
    const box = await word(id).boundingBox();
    return (await page.screenshot({ clip: { x: Math.floor(box.x) - 1, y: Math.floor(box.y) - 1, width: Math.ceil(box.width) + 2, height: Math.ceil(box.height) + 2 } })).toString("base64");
  };
  const looks = async (selected, other) => {
    const out = {};
    for (const theme of ["dark", "light"]) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      await page.mouse.move(900, 700);
      out[`${theme} selected`] = await shot(selected);
      out[`${theme} plain`] = await shot(other);
      await page.locator(`[data-workspace-id="${other}"]`).hover();
      out[`${theme} hovered`] = await shot(other);
    }
    await page.mouse.move(900, 700);
    return out;
  };
  const rows = async (place, [selected, other]) => {
    await expect(word(selected)).toHaveText("Working");
    await expect(word(other)).toHaveText("Working");
    expect((await moving("[data-sidebar-row-meta]")).animations, place).toBeGreaterThanOrEqual(2);
    expect((await moving("[data-sidebar-end-mark], [data-sidebar-lead]")).changes, place).toBeGreaterThan(0);
    await come(false);
    // The rows, and the loader in the window's own tab.
    await quiet(place);
    const resting = await looks(selected, other);
    await come(true);
    expect(await swept(word(other)), place).toBeLessThan(150);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reduced = await looks(selected, other);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    for (const [look, picture] of Object.entries(resting)) expect(picture === reduced[look], `${place}: ${look}`).toBe(true);
    check(`Working in a ${place} row rests in the grey of Reduce Motion, plain, hovered and selected, in dark and light`, true);
  };
  await page.locator('[data-workspace-id="ws-boston"]').click();
  await expect(page.locator('[data-workspace-id="ws-boston"]')).toHaveAttribute("data-active", "true");
  await work(["chat-ws-boston", "chat-ws-atlanta"]);
  await rows("Local", ["ws-boston", "ws-atlanta"]);
  const tabLoader = page.locator("[data-shell-tab-id] [data-zeros-loader]");
  await expect(tabLoader).toBeVisible();
  expect((await moving("[data-shell-tab-id]")).changes).toBeGreaterThan(0);

  // The same workspaces on the dashboard.
  const visit = (activePage) => page.evaluate(async ([store, activePage]) => { (await import(store)).useWorkspaceStore.setState({ activePage }); }, [STORE, activePage]);
  await visit("dashboard");
  await expect(page.locator('[data-dashboard-agent-status="Working"] [data-zeros-loader]').first()).toBeVisible();
  expect((await moving("[data-dashboard-agent-status]")).changes).toBeGreaterThan(0);
  await come(false);
  await quiet("dashboard");
  await come(true);
  await expect.poll(async () => (await moving("[data-dashboard-agent-status]")).changes).toBeGreaterThan(0);
  check("Nothing on the page moves behind another app: not the window's tab, not the dashboard", true);
  await visit("workspace");

  // Below the end of a long sidebar, in sight, and out of it again.
  await open("?long-list");
  await work(["chat-ws-boston"]);
  await expect(word("ws-boston")).toHaveText("Working");
  await expect(word("ws-boston")).not.toBeInViewport();
  await expect(word("ws-boston")).toHaveAttribute("data-resting", "");
  await word("ws-boston").scrollIntoViewIfNeeded();
  await expect(word("ws-boston")).not.toHaveAttribute("data-resting", "");
  await page.locator("[data-workspace-id^='ws-extra-']").first().scrollIntoViewIfNeeded();
  await expect(word("ws-boston")).toHaveAttribute("data-resting", "");
  check("Working rests while its row is scrolled out of the sidebar", true);

  await open("?hover-cards");
  const cloud = await page.evaluate(async ([catalog, projects]) => {
    const { keys } = await window.appSidebarSeedCloud();
    const { acceptCloudWorkspaceDocument, cloudWorkspaceDocument, getCloudProjects, getCloudWorkspaceRows } = await import(catalog);
    const { notifyProjectsChanged, setWorkspaceRowsForTesting } = await import(projects);
    const ids = keys.slice(0, 2).map((key) => {
      const [organizationId, workspaceId] = key.slice("cloud://".length).split("/");
      const document = cloudWorkspaceDocument({ organizationId, workspaceId });
      acceptCloudWorkspaceDocument({ ...document, status: "ready", version: document.version + 1, generation: { ...document.generation, observedState: "ready" } });
      return [`cloud:${organizationId}:${workspaceId}:chat`, getCloudWorkspaceRows().find((row) => row.path === key).id];
    });
    for (const project of getCloudProjects()) setWorkspaceRowsForTesting(project.repoSlug, getCloudWorkspaceRows().filter((row) => row.repoSlug === project.repoSlug));
    notifyProjectsChanged();
    return { chats: ids.map(([chat]) => chat), rows: ids.map(([, row]) => row) };
  }, [CATALOG, PROJECTS]);
  await page.locator(`[data-workspace-id="${cloud.rows[0]}"]`).click();
  await work(cloud.chats);
  await rows("Cloud", cloud.rows);
}
