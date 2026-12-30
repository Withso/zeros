import { expect } from "@playwright/test";
import { selectSidebarGrouping, selectSidebarSort } from "./ui-smoke/sidebar-menu.mjs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export async function runWorkspaceShortcutsSmoke({ page, check, harnessBase, screenshotDir }) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${harnessBase}/harness-app-sidebar.html?shortcuts&long-list&filter=ungrouped&feature-off=unified-workspaces`, { waitUntil: "networkidle" });
  const state = () => page.evaluate(() => window.appSidebarState());
  const rows = page.locator("[data-workspace-id]");
  const order = () => rows.evaluateAll(nodes => nodes.map(node => node.dataset.workspaceId));
  const row = id => page.locator(`[data-workspace-id="${id}"]`);
  const tabs = page.locator('[data-title-bar] [role="tab"]');
  const activeTab = () => tabs.evaluateAll(nodes => nodes.findIndex(node => node.getAttribute("aria-selected") === "true"));
  const composer = () => page.locator('[data-pane-focused="true"] .composer-pm:visible');
  const paneRoot = () => page.locator('[data-pane-root][data-pane-focused="true"]');
  const activeChat = async () => (await state()).chatId;
  const checkComposerArrows = async () => {
    const editor = composer();
    const draft = await editor.textContent();
    const chatId = await activeChat();
    const text = "Check composer caret";
    await editor.click();
    await editor.fill(text);
    await expect(editor).toHaveText(text);
    const probe = await editor.evaluateHandle(node => {
      const events = [];
      const listener = event => {
        if (event.metaKey && event.key.startsWith("Arrow")) events.push(event);
      };
      node.addEventListener("keydown", listener, true);
      return { events, cleanup: () => node.removeEventListener("keydown", listener, true) };
    });
    try {
      for (const [key, offset, shiftKey = false] of [
        ["ArrowLeft", 0], ["ArrowRight", text.length], ["ArrowUp", 0], ["ArrowDown", text.length],
        ["ArrowUp", 0, true], ["ArrowDown", text.length, true],
      ]) {
        const chord = `${shiftKey ? "Shift+" : ""}Meta+${key}`;
        // Set the starting caret through ProseMirror so the DOM and editor selections agree.
        await editor.evaluate(node => node.editor.commands.setTextSelection(7));
        if (shiftKey && process.platform === "darwin") {
          await expect.poll(() => editor.evaluate(() => getSelection().isCollapsed)).toBe(true);
        }
        await page.keyboard.press(chord);
        await expect(editor).toBeFocused();
        expect(await activeChat(), `${chord} keeps the active chat`).toBe(chatId);
        expect(await probe.evaluate(({ events }) => events.splice(0).map(event => [
          event.key, event.defaultPrevented, event.altKey, event.ctrlKey, event.shiftKey,
        ])), `${chord} reaches the composer uncanceled`)
          .toEqual([[key, false, false, false, shiftKey]]);
        // Linux Chromium has no macOS Command-arrow editing bindings.
        if (process.platform === "darwin") {
          await expect.poll(() => editor.evaluate((node, shiftKey) => {
            const selection = getSelection();
            if (!node.contains(selection.anchorNode) || !node.contains(selection.focusNode)) return -1;
            if (shiftKey) return !selection.isCollapsed;
            if (!selection.isCollapsed) return -1;
            const beforeCaret = document.createRange();
            beforeCaret.selectNodeContents(node);
            beforeCaret.setEnd(selection.anchorNode, selection.anchorOffset);
            return beforeCaret.toString().length;
          }, shiftKey), { message: `${chord} changes the composer selection` }).toBe(shiftKey ? true : offset);
        }
      }
    } finally {
      await probe.evaluate(({ cleanup }) => cleanup());
      await probe.dispose();
    }
    await editor.fill(draft ?? "");
  };
  const loadWorkspaceStore = () => page.evaluate(() => window.__shortcutWorkspaceStore ??= import("/apps/desktop/src/renderer/state/workspace-store.ts")
    .then(module => { window.__shortcutWorkspaceModule = module; window.__shortcutUseWorkspaceStore = module.useWorkspaceStore; }));
  // The active folder's chats in pane order (oldest first).
  const paneChatIds = async () => {
    await loadWorkspaceStore();
    return page.evaluate(() => {
      const state = window.__shortcutWorkspaceModule.useWorkspaceStore.getState();
      const folder = window.__shortcutWorkspaceModule.selectActiveFolder(state);
      return state.chats.filter(chat => chat.folder === folder && !chat.archived)
        .sort((a, b) => a.createdAt - b.createdAt).map(chat => chat.id);
    });
  };
  const selectChat = async id => {
    await loadWorkspaceStore();
    await page.evaluate(id => window.__shortcutWorkspaceModule.useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_CHAT", id }), id);
    await expect.poll(activeChat).toBe(id);
  };
  const selectGroup = async name => {
    await selectSidebarGrouping(page, name);
  };
  const selectSort = name => selectSidebarSort(page, name);
  await expect(rows).toHaveCount(35);
  let ids = await order();
  await row(ids[4]).click();
  await expect(row(ids[4])).toHaveAttribute("data-active", "true");
  await expect(tabs).toHaveCount(1);
  await expect(composer()).toBeVisible();
  await composer().fill("Keep this workspace draft");
  await page.keyboard.press("Meta+Alt+ArrowDown");
  await expect(row(ids[5])).toHaveAttribute("data-active", "true");
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowUp");
  await expect(row(ids[4])).toHaveAttribute("data-active", "true");
  await expect(composer()).toHaveText("Keep this workspace draft");
  // Sidebar arrows replace the tab on screen; they never add one.
  await expect(tabs).toHaveCount(1);
  // Shell-Anatomy motion: a new tab grows in over 200ms (--ease-move).
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    window.__tabMotion = [];
    Element.prototype.animate = function (keyframes, options) {
      if (this instanceof HTMLElement && this.dataset.shellTabId) {
        window.__tabMotion.push({ grow: JSON.stringify(keyframes).includes("maxWidth"), duration: options?.duration });
      }
      return animate.call(this, keyframes, options);
    };
  });
  await row(ids[8]).click({ modifiers: ["Meta"] });
  await expect(row(ids[8])).toHaveAttribute("data-active", "true");
  await expect(tabs).toHaveCount(2);
  expect(await page.evaluate(() => window.__tabMotion)).toEqual([{ grow: true, duration: 200 }]);
  await composer().focus();
  await page.keyboard.press("Meta+Digit1");
  await expect(row(ids[4])).toHaveAttribute("data-active", "true");
  await expect(composer()).toHaveText("Keep this workspace draft");
  await page.keyboard.press("Meta+Digit9");
  await expect(row(ids[8])).toHaveAttribute("data-active", "true");
  // No fifth tab: nothing moves.
  await page.keyboard.press("Meta+Digit5");
  await expect(row(ids[8])).toHaveAttribute("data-active", "true");
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowDown");
  await expect(row(ids[9])).toHaveAttribute("data-active", "true");
  await expect(tabs).toHaveCount(2);
  await page.keyboard.press("Control+Tab");
  await expect(row(ids[4])).toHaveAttribute("data-active", "true");
  await page.keyboard.press("Control+Shift+Tab");
  await expect(row(ids[9])).toHaveAttribute("data-active", "true");
  // A plain click opens in the tab on screen, even a workspace another tab
  // shows: tabs never switch on their own, and two tabs may share one.
  await row(ids[4]).click();
  await expect(row(ids[4])).toHaveAttribute("data-active", "true");
  await expect.poll(activeTab).toBe(1);
  await expect(tabs).toHaveCount(2);
  // With room to spare, tabs rest at the Shell frame's 184px in 12/500 type.
  await page.waitForFunction(() => [...document.querySelectorAll("[data-shell-tab-id]")].every(node => node.getAnimations().length === 0));
  const resting = await tabs.evaluateAll(nodes => nodes.map(node => {
    const style = getComputedStyle(node);
    return [Math.round(node.getBoundingClientRect().width), style.fontSize, style.fontWeight];
  }));
  expect(resting).toEqual([[184, "12px", "500"], [184, "12px", "500"]]);
  // A finished, read run marks its tab Done with a check; unread keeps the dot.
  const doneChat = await page.evaluate(async () => {
    const sessions = await import("/apps/desktop/src/renderer/features/agent/sessions-store.ts");
    const workspace = await import("/apps/desktop/src/renderer/state/workspace-store.ts");
    const { activeChatId } = workspace.useWorkspaceStore.getState();
    const state = sessions.useSessionsStore.getState();
    sessions.useSessionsStore.setState({
      sessions: { ...state.sessions, [activeChatId]: { ...state.sessions[activeChatId], lastStopReason: "end_turn" } },
    });
    return activeChatId;
  });
  expect(doneChat).toBeTruthy();
  await expect(page.locator('[role="tab"][aria-selected="true"] [data-shell-tab-mark="done"]')).toBeVisible();
  // Many tabs in a narrow window: tabs shrink to 120px, the rest go behind
  // a count button, and the active tab stays in view.
  await page.setViewportSize({ width: 1100, height: 1000 });
  for (const id of ids.slice(10, 18)) await row(id).click({ modifiers: ["Meta"] });
  await expect(row(ids[17])).toHaveAttribute("data-active", "true");
  await expect(page.locator("[data-shell-tab-overflow]")).toBeVisible();
  // Let the grow-in settle before measuring.
  await page.waitForFunction(() => [...document.querySelectorAll("[data-shell-tab-id]")].every(node => node.getAnimations().length === 0));
  const strip = await tabs.evaluateAll(nodes => nodes.map(node => {
    const box = node.getBoundingClientRect();
    return { width: box.width, height: box.height, selected: node.getAttribute("aria-selected") === "true" };
  }));
  expect(strip.some(tab => tab.selected)).toBe(true);
  expect(strip.every(tab => tab.height === 26 && tab.width >= 119.5 && tab.width <= 184.5)).toBe(true);
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/tabs-overflow.png` });
  // New tabs open at the end of the strip, so closing the last one shows its
  // left neighbour, the tab opened just before it.
  await page.keyboard.press("Meta+KeyW");
  await expect(row(ids[16])).toHaveAttribute("data-active", "true");
  // The count reads "N ⌄", the strip fades into it, and its list holds every
  // tab with its mark.
  // The 48px icon rail widens the title bar's leading segment, so one more
  // tab sits behind the count at this width.
  await expect(page.locator("[data-shell-tab-overflow]")).toHaveText("4");
  // The tab on screen sits in the last slot here, so nothing fades over it.
  const tablist = page.getByRole("tablist", { name: "Workspace tabs", exact: true });
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  expect(await tablist.evaluate(node => getComputedStyle(node).maskImage)).toBe("none");
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  expect(await tablist.evaluate(node => getComputedStyle(node).maskImage)).toContain("linear-gradient");
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/tabs-overflow-fade.png` });
  await page.locator("[data-shell-tab-overflow]").click();
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/tabs-overflow-list.png` });
  const listed = page.getByRole("menuitemradio");
  await expect(listed).toHaveCount(await page.evaluate(async () => (await import("/apps/desktop/src/renderer/shell/shell-tabs-store.ts")).getShellTabs().tabs.length));
  await expect(listed.locator("[data-shell-tab-mark], svg").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1600, height: 1000 });
  if (process.env.SHELL_SHOTS) await page.screenshot({ path: `${process.env.SHELL_SHOTS}/tabs.png` });
  check("Workspace keys keep drafts; ⌘-click opens a tab, ⌘1–8 and ⌘9 (last) and ⌃Tab pick tabs, ⌥⌘↑/↓ follow the sidebar", true);

  for (const group of ["Repository", "Status", "None"]) {
    await selectGroup(group);
    ids = await order();
    await row(ids[3]).click();
    await page.keyboard.press("Meta+Alt+ArrowDown");
    await expect(row(ids[4])).toHaveAttribute("data-active", "true");
  }
  await page.evaluate(() => window.appSidebarRecordActivity("ws-new-york", Date.now()));
  await expect.poll(async () => (await order())[0]).toBe("ws-new-york");
  ids = await order();
  await row(ids[1]).click();
  await page.keyboard.press("Meta+Alt+ArrowUp");
  await expect(row("ws-new-york")).toHaveAttribute("data-active", "true");
  await selectSort("Created");
  ids = await order();
  expect(ids[0]).not.toBe("ws-new-york");
  await row(ids[1]).click();
  await page.keyboard.press("Meta+Alt+ArrowUp");
  await expect(row(ids[0])).toHaveAttribute("data-active", "true");
  check("Option+Command+Up/Down follow Repository, Status, None, Updated and Created ordering", true);

  const hideSidebar = page.getByRole("button", { name: "Hide sidebar", exact: true });
  await hideSidebar.click();
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowDown");
  await expect(row(ids[1])).toHaveAttribute("data-active", "true");
  await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await composer().fill("Keep this chat draft");
  const tabsBeforeNew = await tabs.count();
  const originTab = await activeTab();
  await page.keyboard.press("Meta+KeyN");
  await expect.poll(async () => (await state()).page).toBe("create");
  await expect.poll(async () => (await state()).createProjectId).toBe("project-zeros");
  // With the resource summary beside the controls, nine tabs fit at 1600.
  // The newest tab takes the last visible slot when the strip overflows.
  expect(tabsBeforeNew).toBe(9);
  await expect(tabs).toHaveCount(9);
  await expect(page.locator("[data-shell-tab-overflow]")).toHaveText("1");
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await page.setViewportSize({ width: 1660, height: 1000 });
  await expect(page.locator("[data-shell-tab-overflow]")).toHaveCount(0);
  await expect(tabs).toHaveCount(tabsBeforeNew + 1);
  // The new tab opens at the end of the strip.
  await expect.poll(activeTab).toBe(tabsBeforeNew);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.locator('[data-harness-page="create"] .composer-pm:visible').focus();
  expect(originTab).toBeLessThan(8);
  await page.keyboard.press(`Meta+Digit${originTab + 1}`);
  await expect(composer()).toHaveText("Keep this chat draft");
  check("Command+N opens a new tab on Create for the current repository; tab keys also work on Create and with a hidden sidebar", true);

  const chatIds = await paneChatIds();
  expect(chatIds).toHaveLength(3);
  await selectChat(chatIds[0]);
  await checkComposerArrows();
  for (const [key, index] of [
    ["ArrowRight", 1], ["ArrowRight", 2], ["ArrowRight", 0], ["ArrowLeft", 2],
  ]) {
    await paneRoot().focus();
    await page.keyboard.press(`Meta+${key}`);
    await expect.poll(activeChat).toBe(chatIds[index]);
    if (index === 0) await expect(composer()).toHaveText("Keep this chat draft");
  }
  check("Local: Command+arrows are available to the composer; Command+Left/Right outside it wraps chat tabs", true);

  // CI saw "Execution context was destroyed" here with no reload or navigation
  // in the incident log. Playwright also reports a page promise collected
  // before it settles that way, so the import's promise stays reachable from
  // window and the key delivery below is synchronous.
  await loadWorkspaceStore();
  await paneRoot().focus();
  const rapidSelections = await page.evaluate(() => {
    const useWorkspaceStore = window.__shortcutUseWorkspaceStore;
    const selections = [];
    const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
      if (state.activeChatId !== previous.activeChatId) selections.push(state.activeChatId);
    });
    try {
      // Deliver both keys before React can refresh the pane's focus listener.
      for (let index = 0; index < 2; index++) document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
        key: "ArrowRight", code: "ArrowRight", metaKey: true, bubbles: true, cancelable: true,
      }));
      return selections;
    } finally { unsubscribe(); }
  });
  expect(rapidSelections).toEqual([chatIds[0], chatIds[1]]);
  await expect.poll(activeChat).toBe(chatIds[1]);
  await expect(composer()).toBeFocused();
  check("Rapid chat shortcuts publish exactly one selection per key without restoring a stale tab", true);

  await composer().focus();
  // Parent sessions: every chat here is a parent. Consecutive presses must
  // keep keyboard focus in the pane without another click.
  for (const [key, index] of [["BracketRight", 2], ["BracketRight", 0], ["BracketLeft", 2]]) {
    await page.keyboard.press(`Meta+${key}`);
    await expect.poll(activeChat).toBe(chatIds[index]);
    await expect(composer()).toBeFocused();
  }
  check("Command+[/] cycles parent sessions and keeps composer focus across consecutive presses", true);

  for (const [key, index] of [["BracketRight", 0], ["BracketRight", 1], ["BracketLeft", 0], ["BracketLeft", 2]]) {
    await page.keyboard.press(`Meta+Shift+${key}`);
    await expect.poll(activeChat).toBe(chatIds[index]);
    await expect(composer()).toBeFocused();
  }
  check("Shift+Command+[/] wraps chat tabs from inside the composer and keeps its focus", true);

  const sideTabs = page.locator('[data-zeros-column-3] [data-workbench-tab="true"]');
  const sideCount = await sideTabs.count();
  expect(sideCount).toBeGreaterThan(1);
  const selectedSide = () => sideTabs.evaluateAll(nodes => nodes.findIndex(node => node.dataset.active === "true"));
  const sideIndex = await selectedSide();
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowRight");
  await expect.poll(selectedSide).toBe((sideIndex + 1) % sideCount);
  await expect(composer()).toBeFocused();
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(selectedSide).toBe(sideIndex);
  await expect(composer()).toBeFocused();
  await page.keyboard.press("Meta+Alt+ArrowRight");
  await expect.poll(selectedSide).toBe((sideIndex + 1) % sideCount);
  const chatBeforeSide = (await state()).chatId;
  await sideTabs.nth((sideIndex + 1) % sideCount).focus();
  await page.keyboard.press("Meta+ArrowLeft");
  expect((await state()).chatId).toBe(chatBeforeSide);
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(selectedSide).toBe(sideIndex);
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowRight");
  await expect.poll(selectedSide).toBe((sideIndex + 1) % sideCount);
  expect((await state()).chatId).toBe(chatBeforeSide);
  check("Command+Option+Left/Right cycles side tabs from either column without switching chats", true);

  const surface = page.locator('[data-pane-focused="true"] .zeros-agent-surface:visible');
  const atPrompt = index => surface.evaluate((root, index) => {
    const scroll = root.querySelector(".zeros-agent-body");
    const turn = scroll.querySelectorAll("[data-checkpoint-id]")[index];
    return !!turn && Math.abs(turn.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12) <= 6;
  }, index);
  const atPanelBoundary = boundary => surface.evaluate((root, boundary) => {
    const scroll = root.querySelector(".zeros-agent-body");
    const target = boundary === "top" ? 0 : scroll.scrollHeight - scroll.clientHeight;
    return Math.abs(scroll.scrollTop - target) <= 1;
  }, boundary);
  const jumpToPrompt = async number => {
    // Use the expanded rail row: its hover popup covers the narrow tick.
    await surface.getByRole("navigation", { name: "Chat checkpoints" }).hover();
    const prompt = page.getByRole("button", { name: `User message ${number}`, exact: true });
    await prompt.click();
    await composer().click();
    await expect(prompt).toHaveCount(0);
  };
  const checkPanelScrolling = async label => {
    // The short final response needs checkpoint blank space when its prompt
    // is pinned at the top. A panel-bottom shortcut must remove that space.
    await jumpToPrompt(4);
    await expect.poll(() => atPrompt(3)).toBe(true);
    const draft = await composer().textContent();
    await paneRoot().focus();
    await expect(paneRoot()).toBeFocused();
    await page.keyboard.press("Shift+Meta+ArrowDown");
    await expect.poll(() => atPanelBoundary("bottom")).toBe(true);
    await expect.poll(() => atPrompt(3)).toBe(false);
    await page.keyboard.press("Shift+Meta+ArrowUp");
    await expect.poll(() => atPanelBoundary("top")).toBe(true);
    // Interrupt a checkpoint correction before React/animation frames settle.
    await paneRoot().focus();
    await paneRoot().evaluate(node => {
      node.dispatchEvent(new KeyboardEvent("keydown", {
        key: "ArrowDown", code: "ArrowDown", metaKey: true, bubbles: true, cancelable: true,
      }));
      node.dispatchEvent(new KeyboardEvent("keydown", {
        key: "ArrowDown", code: "ArrowDown", metaKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }));
    });
    await expect.poll(() => atPanelBoundary("bottom")).toBe(true);
    await expect(paneRoot()).toBeFocused();
    expect(await composer().textContent()).toBe(draft);
    check(label, true);
  };
  // fill("") presses Delete before ProseMirror has seen its selection, which can leave the text there, selected.
  const setDraft = async text => {
    await composer().evaluate(node => node.editor.commands.clearContent(true));
    await expect(composer()).toHaveText("");
    if (text) await composer().fill(text);
    await expect(composer()).toHaveText(text);
  };
  // With nothing in the message box its keys move this chat, and the caret stays.
  const checkEmptyComposerKeys = async label => {
    const editor = composer();
    const draft = await editor.textContent();
    const body = surface.locator(".zeros-agent-body");
    const top = () => body.evaluate(node => Math.round(node.scrollTop));
    await setDraft("");
    await page.keyboard.press("Shift+Meta+ArrowDown");
    await expect.poll(() => atPanelBoundary("bottom")).toBe(true);
    await page.keyboard.press("Meta+ArrowUp");
    await expect.poll(() => atPrompt(2)).toBe(true);
    await page.keyboard.press("Meta+ArrowDown");
    await expect.poll(() => atPrompt(3)).toBe(true);
    await page.keyboard.press("Shift+Meta+ArrowUp");
    await expect.poll(() => atPanelBoundary("top")).toBe(true);
    const step = await body.evaluate(node => Math.floor(node.clientHeight * 0.875));
    await page.keyboard.press("PageDown");
    expect(await top()).toBe(step);
    // In the middle of the first answer, the previous message is its own prompt.
    await page.keyboard.press("Meta+ArrowUp");
    await expect.poll(() => atPrompt(0)).toBe(true);
    await page.keyboard.press("Shift+Meta+ArrowDown");
    const end = await top();
    await page.keyboard.type("/");
    await expect(page.locator("[data-composer-suggestions]")).toBeVisible();
    for (const key of ["PageUp", "Meta+ArrowUp", "Shift+Meta+ArrowUp"]) await page.keyboard.press(key);
    expect(await top()).toBe(end);
    await page.keyboard.press("Escape");
    await page.keyboard.press("PageUp");
    expect(await top()).toBe(end - step);
    await expect(editor).toBeFocused();
    await expect(editor).toHaveText("/");
    await setDraft(draft ?? "");
    await page.keyboard.press("PageDown");
    check(label, true);
  };
  await checkPanelScrolling("Local: Shift+Command+Up/Down reaches the panel boundaries, clears checkpoint space and preserves the draft");
  await jumpToPrompt(4);
  for (const [key, index] of [["ArrowUp", 2], ["ArrowUp", 1], ["ArrowDown", 2], ["ArrowDown", 3]]) {
    await paneRoot().focus();
    await page.keyboard.press(`Meta+${key}`);
    await expect.poll(() => atPrompt(index)).toBe(true);
  }
  // The rail click and keyboard navigation share a pin, including two keys
  // delivered before another animation frame.
  await jumpToPrompt(3);
  await paneRoot().focus();
  await paneRoot().evaluate(node => {
    for (let index = 0; index < 2; index++) node.dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowUp", code: "ArrowUp", metaKey: true, bubbles: true, cancelable: true,
    }));
  });
  await expect.poll(() => atPrompt(0)).toBe(true);
  check("Message keys follow user checkpoints, share rail selection, and reach the short final prompt", true);

  // A real split reparents the chat body through a portal. The two remaining
  // tabs must cycle only in their own pane, and the neighbor must not scroll.
  const thirdChatId = chatIds[2];
  expect(await activeChat()).toBe(thirdChatId);
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Split down", exact: true }).click();
  const panes = page.locator("[data-pane-root]");
  await expect(panes).toHaveCount(2);
  const thirdBar = page.locator(`[data-pane-session-bar][data-chat-id="${thirdChatId}"]`);
  const twoTabs = panes.filter({ hasNot: thirdBar });
  const neighbor = panes.filter({ has: thirdBar });
  // An unfocused pane's composer is its Ask pill (2026-11-07): pressing it
  // focuses the pane and puts the caret in the composer it becomes.
  const enterPane = async (pane) => {
    await pane.locator('[data-composer-ask="pill"] [data-composer-ask-pill]').click();
    await expect(pane.locator(".composer-pm:visible")).toBeFocused();
    // The transcripts re-pin to the bottom while the docks ease; measure scroll
    // only once the morph has settled.
    await expect(page.locator("[data-ask-morph]")).toHaveCount(0);
  };
  await enterPane(twoTabs);
  const neighborBefore = await neighbor.locator(".zeros-agent-body:visible").evaluate(node => node.scrollTop);
  const paneChat = () => twoTabs.locator("[data-pane-session-bar]").getAttribute("data-chat-id");
  const paneStart = await paneChat();
  const paneOther = chatIds.slice(0, 2).find(id => id !== paneStart);
  await checkComposerArrows();
  await twoTabs.focus();
  await page.keyboard.press("Meta+ArrowRight");
  await expect.poll(paneChat).toBe(paneOther);
  await twoTabs.focus();
  await page.keyboard.press("Meta+ArrowLeft");
  await expect.poll(paneChat).toBe(paneStart);
  await twoTabs.locator(".composer-pm:visible").focus();
  const splitSideIndex = await selectedSide();
  await page.keyboard.press("Meta+Alt+ArrowRight");
  await expect.poll(selectedSide).toBe((splitSideIndex + 1) % sideCount);
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(selectedSide).toBe(splitSideIndex);
  await expect(twoTabs.locator(".composer-pm:visible")).toBeFocused();
  expect(await paneChat()).toBe(paneStart);
  await twoTabs.focus();
  await expect(twoTabs).toBeFocused();
  await page.keyboard.press("Shift+Meta+ArrowUp");
  await expect.poll(() => atPanelBoundary("top")).toBe(true);
  await page.keyboard.press("Shift+Meta+ArrowDown");
  await expect.poll(() => atPanelBoundary("bottom")).toBe(true);
  expect(await neighbor.locator(".zeros-agent-body:visible").evaluate(node => node.scrollTop)).toBe(neighborBefore);
  await twoTabs.locator(".composer-pm:visible").focus();
  await checkEmptyComposerKeys("Local: an empty message box hands the scroll keys to the chat of its own pane");
  expect(await neighbor.locator(".zeros-agent-body:visible").evaluate(node => node.scrollTop)).toBe(neighborBefore);
  await expect(neighbor.locator("[data-pane-session-bar]")).toHaveAttribute("data-chat-id", thirdChatId);
  check("Split panes route composer selection and panel scrolling without changing the neighboring chat", true);

  await enterPane(neighbor);
  for (const key of ["ArrowLeft", "ArrowRight"]) {
    await neighbor.focus();
    await page.keyboard.press(`Meta+${key}`);
    await expect(neighbor).toBeFocused();
    expect((await state()).chatId).toBe(thirdChatId);
  }
  await enterPane(twoTabs);
  check("A single-tab pane keeps focus and selection when cycling outside its composer", true);

  const paneDraft = await composer().textContent();
  await setDraft("Select this draft");
  const selectDraft = async () => {
    await page.keyboard.press("ControlOrMeta+a");
    await expect.poll(() => page.evaluate(() => getSelection().toString())).toBe("Select this draft");
  };
  await selectDraft();
  await enterPane(neighbor);
  await enterPane(twoTabs);
  await selectDraft();
  await page.keyboard.press("Shift+Meta+BracketRight");
  await expect.poll(paneChat).toBe(paneOther);
  await expect(composer()).toBeFocused();
  await page.keyboard.press("Shift+Meta+BracketLeft");
  await expect.poll(paneChat).toBe(paneStart);
  await expect(composer()).toBeFocused();
  await setDraft(paneDraft ?? "");
  check("Text left selected in one message box does not keep the caret from the next, by click or by key", true);

  const beforeOverlay = await state();
  const beforeOverlayScroll = await surface.locator(".zeros-agent-body").evaluate(node => node.scrollTop);
  await page.keyboard.press("Meta+Alt+Slash");
  const palette = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  const search = palette.getByRole("combobox");
  await expect(search).toBeFocused();
  for (const key of ["Meta+Digit1", "Meta+KeyN", "Meta+Alt+ArrowDown", "Meta+Alt+ArrowRight", "Meta+ArrowLeft", "Meta+ArrowRight", "Shift+Meta+ArrowUp", "Shift+Meta+ArrowDown"]) await page.keyboard.press(key);
  expect((await state()).folder).toBe(beforeOverlay.folder);
  expect((await state()).page).toBe("workspace");
  expect((await state()).chatId).toBe(beforeOverlay.chatId);
  expect((await state()).workbench.activeId).toBe(beforeOverlay.workbench.activeId);
  expect(await surface.locator(".zeros-agent-body").evaluate(node => node.scrollTop)).toBe(beforeOverlayScroll);
  // Chords pressed in the search box become the query and filter to that shortcut.
  await expect(search).toHaveValue("⇧⌘↓");
  await expect(palette.locator('[data-slot="command-item"]')).toHaveText([/Scroll agent panel to bottom/]);
  await search.fill("");
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  for (const theme of ["dark", "light"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    for (const category of ["Workspace", "Chats", "View"]) {
      await palette.getByRole("button", { name: category, exact: true }).click();
      if (category === "Chats") {
        for (const [label, keys] of [
          ["Previous chat tab (outside composer)", ["⌘←"]],
          ["Next chat tab (outside composer)", ["⌘→"]],
          ["Previous user message (when the message box is empty)", ["⌘↑"]],
          ["Next user message (when the message box is empty)", ["⌘↓"]],
          ["Move caret to start or end of line", ["⌘←", "⌘→"]],
          ["Move caret to start or end of composer", ["⌘↑", "⌘↓"]],
          ["Scroll agent panel by a page", ["Page Up", "Page Down"]],
        ]) {
          const item = palette.locator('[data-slot="command-item"]').filter({ hasText: label });
          await expect(item.locator('[data-slot="kbd"]')).toHaveText(keys);
        }
        const top = palette.locator('[data-slot="command-item"]').filter({ hasText: "Scroll agent panel to top" });
        const bottom = palette.locator('[data-slot="command-item"]').filter({ hasText: "Scroll agent panel to bottom" });
        await expect(top.locator('[data-slot="kbd"]')).toHaveText(["⇧⌘↑"]);
        await expect(bottom.locator('[data-slot="kbd"]')).toHaveText(["⇧⌘↓"]);
        await expect(palette.getByText("First user message", { exact: true })).toHaveCount(0);
        await expect(palette.getByText("Last user message", { exact: true })).toHaveCount(0);
      }
      if (category === "View") {
        for (const [label, key] of [["Previous", "⌥⌘←"], ["Next", "⌥⌘→"]]) {
          const item = palette.locator('[data-slot="command-item"]').filter({ hasText: `${label} side column tab (including composer)` });
          await expect(item.locator('[data-slot="kbd"]')).toHaveText(key);
        }
      }
      const arrows = palette.locator('[data-slot="kbd"] svg');
      expect(await arrows.count()).toBeGreaterThanOrEqual(2);
      expect(await arrows.evaluateAll(nodes => nodes.every(node => {
        const icon = node.getBoundingClientRect();
        const chip = node.closest('[data-slot="kbd"]').getBoundingClientRect();
        return icon.width === 11 && icon.height === 11 && Math.abs(icon.y + 5.5 - (chip.y + chip.height / 2)) <= 1;
      }))).toBe(true);
      if (screenshotDir) await palette.screenshot({ path: join(screenshotDir, `shortcuts-${category.toLowerCase()}-${theme}.png`) });
    }
  }
  await search.fill("last");
  await expect(palette.getByText("Go to tab 1–8, ⌘9 for the last", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  check("Shortcut search documents the bindings, arrow icons align in both themes, and overlays retain keyboard ownership", true);

  const cloud = await page.evaluate(() => window.appSidebarSeedCloud());
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  await expect.poll(async () => (await state()).folder).toBe(cloud.keys[0]);
  const cloudChatIds = await paneChatIds();
  expect(cloudChatIds).toHaveLength(3);
  await selectChat(cloudChatIds[0]);
  await checkComposerArrows();
  await paneRoot().focus();
  await page.keyboard.press("Meta+ArrowRight");
  await expect.poll(activeChat).toBe(cloudChatIds[1]);
  await paneRoot().focus();
  await page.keyboard.press("Meta+ArrowLeft");
  await expect.poll(activeChat).toBe(cloudChatIds[0]);
  await checkPanelScrolling("Cloud: Shift+Command+Up/Down scrolls the whole panel and cancels an older checkpoint jump");
  await composer().focus();
  await checkEmptyComposerKeys("Cloud: an empty message box hands the scroll keys to its chat");
  await jumpToPrompt(1);
  for (const [key, index] of [["ArrowDown", 1], ["ArrowDown", 2], ["ArrowUp", 1]]) {
    await paneRoot().focus();
    await page.keyboard.press(`Meta+${key}`);
    await expect.poll(() => atPrompt(index)).toBe(true);
  }
  // This cloud fixture does not advertise GitHub Review. The keyboard follows
  // the same filtered strip as clicks, including visible unavailable pages.
  await expect(sideTabs.filter({ hasText: "Review" })).toHaveCount(0);
  const cloudSideCount = await sideTabs.count();
  expect(cloudSideCount).toBeGreaterThan(1);
  const cloudSideIndex = await selectedSide();
  const cloudChatId = (await state()).chatId;
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowRight");
  await expect.poll(selectedSide).toBe((cloudSideIndex + 1) % cloudSideCount);
  await expect(composer()).toBeFocused();
  await page.keyboard.press("Meta+Alt+ArrowLeft");
  await expect.poll(selectedSide).toBe(cloudSideIndex);
  await expect(composer()).toBeFocused();
  expect((await state()).chatId).toBe(cloudChatId);
  check("Cloud chat, message and side-tab keys follow the visible tabs and respect Review availability", true);
  await sideTabs.filter({ hasText: "Design" }).click();
  await expect(page.locator('[data-workbench-frame="design"]')).toContainText("Design appears when the workspace is ready.");
  await sideTabs.nth(cloudSideIndex).click();
  check("A sleeping Cloud workspace keeps its Design tab", true);
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowDown");
  await expect.poll(async () => (await state()).folder).toBe(cloud.keys[1]);
  await composer().focus();
  await page.keyboard.press("Meta+Alt+ArrowUp");
  await expect.poll(async () => (await state()).folder).toBe(cloud.keys[0]);
  const organizationTabs = await tabs.count();
  await page.evaluate(id => window.appSidebarSelectOwner(id), cloud.otherOrganizationId);
  await page.evaluate(id => window.appSidebarSelectOwner(id), cloud.otherOrganizationId);
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expect.poll(async () => (await state()).folder).toBe(cloud.keys[2]);
  // Each organization keeps its own strip.
  await expect(tabs).toHaveCount(1);
  await page.keyboard.press("Meta+Alt+ArrowDown");
  expect((await state()).folder).toBe(cloud.keys[2]);
  await page.evaluate(id => window.appSidebarSelectOwner(id), cloud.organizationId);
  await expect(rows).toHaveCount(2);
  await expect(tabs).toHaveCount(organizationTabs);
  await rows.nth(1).click();
  await expect.poll(async () => (await state()).folder).toBe(cloud.keys[1]);
  await page.evaluate(() => window.appSidebarSelectOwner(null));
  await expect(rows).toHaveCount(35);
  ids = await order();
  await row(ids[3]).click();
  await page.keyboard.press("Meta+Alt+ArrowDown");
  await expect(row(ids[4])).toHaveAttribute("data-active", "true");
  check("Workspace tabs and shortcuts isolate cloud organizations and restore Local ordering across A → B → A", true);

  await page.setViewportSize(viewport);
}
