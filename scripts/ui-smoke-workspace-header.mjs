import { expect } from "@playwright/test";

/** 2026-11-10: the workspace header reads where the workspace lives first (a
 *  laptop for every Local workspace, a cloud for cloud), then its name, as one
 *  ghost control: no fill at rest, selected-bg on hover and while its details
 *  are open, in both themes. Workspace details and parent sessions have
 *  separate triggers. */
export async function runWorkspaceHeaderSmoke({ page, check, harnessBase }) {
  const harness = `${harnessBase}/harness-app-sidebar.html?shortcuts&settings&feature-off=unified-workspaces`;
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.keyboard.press("Meta+Digit1");
  const header = page.getByLabel("Workspace header", { exact: true });
  const identity = header.locator("[data-workspace-identity]");
  const nameText = identity.locator("[data-workspace-name]");
  await expect(identity).toHaveCount(1);
  const state = () => page.evaluate(() => window.appSidebarState());
  const away = async () => {
    const box = await page.locator(".zeros-agent-messages").filter({ visible: true }).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  };
  const fill = () => identity.evaluate(node => getComputedStyle(node).backgroundColor);
  const token = name => page.evaluate(name => {
    const probe = document.createElement("div");
    probe.style.background = `var(${name})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, name);
  const iconThenName = async placement => {
    const [name, icon] = await Promise.all([
      nameText.boundingBox(),
      identity.locator(`[data-workspace-placement="${placement}"]`).boundingBox(),
    ]);
    return icon.x + icon.width <= name.x && Math.abs(name.y + name.height / 2 - (icon.y + icon.height / 2)) <= 1;
  };
  const ghost = async () => {
    for (const theme of ["dark", "light"]) {
      await page.evaluate(theme => document.documentElement.setAttribute("data-theme", theme), theme);
      await away();
      await expect.poll(fill, { message: `${theme} rest` }).toBe("rgba(0, 0, 0, 0)");
      await identity.hover();
      const highlight = await token("--selected-bg");
      await expect.poll(fill, { message: `${theme} hover` }).toBe(highlight);
    }
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await away();
    await expect.poll(fill).toBe("rgba(0, 0, 0, 0)");
  };

  // Local: the laptop, then the name.
  const name = (await nameText.textContent()).trim();
  await expect(identity.locator(".lucide-laptop")).toBeVisible();
  expect(await iconThenName("local")).toBe(true);
  await expect(identity).toHaveAccessibleName(`${name}, Local workspace`);
  const [headerBox, identityBox] = await Promise.all([header.boundingBox(), identity.boundingBox()]);
  expect(identityBox.height).toBe(28);
  expect(Math.round(identityBox.y + identityBox.height / 2)).toBe(Math.round(headerBox.y + headerBox.height / 2));
  await ghost();
  check("Workspace header: a Local workspace reads laptop then name, one 28px ghost control filled only on hover, in both themes", true);

  const localDetails = page.getByRole("dialog", { name: "Local workspace details", exact: true });
  await identity.click();
  await expect(localDetails).toBeVisible();
  await away();
  await expect.poll(fill).toBe(await token("--selected-bg"));
  await page.keyboard.press("Escape");
  await expect(localDetails).toHaveCount(0);
  check("Workspace header: the Local workspace name opens its details and closes on Escape", true);

  const session = header.locator("[data-session-crumb]").first();
  const sessionName = (await session.textContent()).trim();
  const sessions = page.getByRole("menu");
  await session.click();
  await expect(sessions).toBeVisible();
  await expect(session).toHaveAttribute("aria-expanded", "true");
  await away();
  await expect.poll(() => session.evaluate(node => getComputedStyle(node).backgroundColor)).toBe(await token("--selected-bg"));
  await expect(sessions.locator("[data-session-row]").first()).toContainText(sessionName);
  await expect(sessions.getByText("New parent session", { exact: true })).toBeVisible();
  const [popupBox, triggerBox] = await Promise.all([sessions.boundingBox(), session.boundingBox()]);
  expect(Math.abs(popupBox.x - triggerBox.x)).toBeLessThanOrEqual(1);
  expect(popupBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height + 5);
  await page.keyboard.press("Escape");
  await expect(sessions).toHaveCount(0);
  await expect(session).toHaveAttribute("aria-expanded", "false");
  check("Workspace header: the Local parent session opens its sessions and New parent session, holds its fill while open and closes on Escape", true);

  // Right-click any session copies its transcript: the parent crumb, a row in
  // the open session menu (which stays open beneath it), and a side chat tab.
  const copyMenu = page.locator("[data-session-context-menu]");
  const expectCopyMenu = async () => {
    await expect(copyMenu.getByRole("menuitem", { name: "Copy concise transcript", exact: true })).toBeVisible();
    await expect(copyMenu.getByRole("menuitem", { name: "Copy full transcript", exact: true })).toBeVisible();
  };
  // Escape before the menu's layer registers is dropped; retry until it closes.
  const closeCopyMenu = () => expect(async () => {
    await page.keyboard.press("Escape");
    await expect(copyMenu).toHaveCount(0, { timeout: 500 });
  }).toPass();
  await session.click({ button: "right" });
  await expectCopyMenu();
  await expect(session).toHaveAttribute("aria-expanded", "false");
  await closeCopyMenu();
  await session.click();
  const sessionRow = page.locator("[data-session-row]").first();
  await expect(sessionRow).toBeVisible();
  await sessionRow.click({ button: "right" });
  await expectCopyMenu();
  await closeCopyMenu();
  await expect(sessionRow).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-session-row]")).toHaveCount(0);
  const before = await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
    const state = useWorkspaceStore.getState();
    const source = state.chats.find((chat) => chat.id === state.activeChatId);
    const scope = Object.entries(state.workbenchByScope).find(([, value]) => value.tabs.some((tab) => tab.id === value.activeId));
    state.dispatch({ type: "OPEN_SIDE_CHAT", chat: { ...source, id: "side-copy-fixture", title: "Side question",
      kind: "side", sourceChatId: source.id, parentChatId: null, createdAt: Date.now(), updatedAt: Date.now() } });
    return { chatId: source.id, scope: scope?.[0], tabId: scope?.[1].activeId };
  });
  const sideTab = page.locator('[data-workbench-tab="true"]').filter({ hasText: "Side question" });
  await sideTab.click({ button: "right" });
  await expectCopyMenu();
  await closeCopyMenu();
  // Put the earlier tab back before removing the fixture, so no other tab
  // (Setup, whose read this fixture does not serve) becomes active.
  await page.evaluate(async ({ chatId, scope, tabId }) => {
    const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
    const state = useWorkspaceStore.getState();
    if (tabId) state.dispatch({ type: "ACTIVATE_WORKBENCH_TAB", scope, id: tabId });
    const tab = Object.entries(useWorkspaceStore.getState().workbenchByScope)
      .flatMap(([key, value]) => value.tabs.map((row) => ({ key, row })))
      .find(({ row }) => row.chatId === "side-copy-fixture");
    if (tab) state.dispatch({ type: "REMOVE_WORKBENCH_TAB", scope: tab.key, id: tab.row.id });
    state.dispatch({ type: "SET_ACTIVE_CHAT", id: chatId });
  }, before);
  await expect(sideTab).toHaveCount(0);
  check("Right-click on a parent session, a session menu row and a side chat tab copies its concise or full transcript", true);

  // This harness unmounts the chat on Settings; the shell keeps it mounted,
  // inert and invisible, which workspace-details-open.test.ts covers.
  await session.click();
  await expect(sessions).toBeVisible();
  await page.evaluate(() => window.appSidebarNavigate("settings"));
  await expect(sessions).toHaveCount(0);
  await page.evaluate(() => window.appSidebarNavigate("workspace"));
  await expect(session).toBeVisible();
  await expect(session).toHaveAttribute("aria-expanded", "false");
  await expect(sessions).toHaveCount(0);
  check("Workspace header: hiding the workspace page closes its session menu, and it stays closed when it returns", true);

  // Cloud: the same control with a cloud, opening the cloud details.
  const cloud = await page.evaluate(() => window.appSidebarSeedCloud());
  await page.getByRole("button", { name: "Home", exact: true }).focus();
  await page.keyboard.press("Meta+Digit1");
  await expect.poll(async () => (await state()).folder).toBe(cloud.keys[0]);
  await expect(nameText).toHaveText("cloud-one");
  await expect(identity.locator(".lucide-cloud")).toBeVisible();
  await expect(identity.locator(".lucide-laptop")).toHaveCount(0);
  expect(await iconThenName("cloud")).toBe(true);
  await expect(identity).toHaveAccessibleName("cloud-one, Cloud workspace");
  await ghost();
  const cloudDetails = page.getByRole("dialog", { name: "Cloud workspace details", exact: true });
  await identity.click();
  await expect(cloudDetails).toBeVisible();
  await expect(cloudDetails.getByRole("paragraph")).toHaveText("cloud-one");
  await expect(cloudDetails.getByRole("button", { name: "Rename workspace", exact: true })).toBeVisible();
  await expect(cloudDetails.getByText("example/cloud-one", { exact: true })).toBeVisible();
  await expect(cloudDetails.getByRole("button", { name: "Start workspace", exact: true })).toBeVisible();
  await away();
  await expect.poll(fill).toBe(await token("--selected-bg"));
  await page.keyboard.press("Escape");
  await expect(cloudDetails).toHaveCount(0);
  check("Workspace header: a cloud workspace reads cloud then name and opens the same cloud details", true);

  await page.evaluate(() => window.appSidebarSelectOwner(null));
  await page.getByRole("button", { name: "Home", exact: true }).focus();
  await page.keyboard.press("Meta+Digit1");
  await expect(identity.locator(".lucide-laptop")).toBeVisible();
  await identity.click();
  await localDetails.getByRole("button", { name: "Rename workspace", exact: true }).click();
  const title = "உள்நுழைவு";
  const editor = localDetails.getByRole("textbox", { name: "Workspace name", exact: true });
  await expect(editor).toHaveCSS("height", "20px");
  await editor.fill(title);
  await editor.press("Enter");
  await expect(identity).toHaveAccessibleName(`${title}, Local workspace`);
  await expect(page.locator("[data-workspace-id]").getByText(title, { exact: true })).toBeVisible();
  check("Workspace header: saving a managed Local workspace title updates the exact header name and sidebar row", true);

  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
}

export async function runSessionActionsReducedMotionSmoke({ page, check, harnessBase }) {
  const harness = `${harnessBase}/harness-app-sidebar.html?shortcuts&settings&feature-off=unified-workspaces`;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(harness, { waitUntil: "networkidle" });
  await page.keyboard.press("Meta+Digit1");

  const trigger = page.getByRole("button", { name: "Session actions", exact: true });
  const menu = page.getByRole("menu");
  const transitionProperty = () => trigger.evaluate(node => getComputedStyle(node).transitionProperty);
  const motionStyles = () => page.evaluate(() => {
    const triggerNode = document.querySelector("[data-session-actions]");
    const menuNode = document.querySelector('[role="menu"][data-state="open"]');
    const triggerStyle = getComputedStyle(triggerNode);
    const menuStyle = menuNode && getComputedStyle(menuNode);
    return {
      triggerTransitionProperty: triggerStyle.transitionProperty,
      triggerTransitionDuration: triggerStyle.transitionDuration,
      triggerAnimations: triggerNode.getAnimations().length,
      menuAnimationName: menuStyle?.animationName,
      menuAnimationDuration: menuStyle?.animationDuration,
      menuAnimations: menuNode?.getAnimations().length,
    };
  });
  const openWithoutMotion = async () => {
    await trigger.click();
    await expect(menu).toBeVisible();
    const styles = await motionStyles();
    expect(styles.triggerTransitionProperty).toBe("none");
    expect(styles.triggerAnimations).toBe(0);
    expect(styles.menuAnimationName).toBe("none");
    expect(styles.menuAnimationDuration).toBe("0s");
    expect(styles.menuAnimations).toBe(0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  };

  await expect(trigger).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
  await expect.poll(transitionProperty).toBe("none");
  await openWithoutMotion();

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(transitionProperty).not.toBe("none");
  await trigger.click();
  await expect(menu).toBeVisible();
  const fullMotion = await motionStyles();
  expect(fullMotion.triggerTransitionProperty).toContain("color");
  expect(fullMotion.triggerTransitionProperty).toContain("background-color");
  expect(fullMotion.triggerTransitionDuration).toBe("0.12s");
  expect(fullMotion.menuAnimationName).toBe("enter");
  expect(fullMotion.menuAnimationDuration).toBe("0.15s");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(transitionProperty).toBe("none");
  await openWithoutMotion();
  await page.emulateMedia({ reducedMotion: "no-preference" });

  check("Session actions: reduced-motion startup and live toggle disable trigger transitions and dropdown keyframes", true);
}
