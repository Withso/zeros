import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): what an agent does
// stands at the frame it changes, and at the page's name when that is away.
// DESIGN_AGENT_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const SOURCES = "/apps/desktop/src/renderer";

export async function runDesignAgentMarkSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const inFrame = (file, state = "") => page.locator(`[data-design-frame="${file}"] [data-design-agent-mark${state && `="${state}"`}]`);
  const atPage = page.locator("[data-design-agent-activity] [data-design-agent-mark]");
  const camera = () => page.evaluate((id) => {
    const { zoom, panX, panY } = window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id];
    return [zoom, panX, panY].map((value) => Math.round(value * 100) / 100).join();
  }, ID);
  const view = (next) => page.evaluate(([id, to]) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, to), [ID, next]);
  const shot = async (name) => {
    if (process.env.DESIGN_AGENT_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_AGENT_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="pricing.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate(async (from) => {
      const [drafts, { useSessionsStore }, { useWorkspaceStore }] = await Promise.all([
        import(`${from}/features/design-workspace/state/design-agent-drafts.ts`),
        import(`${from}/features/agent/sessions-store.ts`),
        import(`${from}/state/workspace-store.ts`),
      ]);
      const harness = window.__zerosHarnessAgentDrafts;
      harness.useDirectory();
      const [chat] = useWorkspaceStore.getState().chats;
      useWorkspaceStore.setState({ chats: [{ ...chat, id: "chat-a", title: "New hero" }, { ...chat, id: "chat-b", title: "Prices" }] });
      window.__agentMark = {
        ask: (...chats) => useSessionsStore.setState({ askingChats: new Set(chats) }),
        send: (draft) => drafts.receiveDesignAgentDraft(harness.workspaceId, {
          id: draft.file.replace(".", "-"), chatId: "chat-a", directory: harness.directory, operation: "edit", phase: "writing", revision: 1, ...draft }),
      };
    }, SOURCES);
    await view({ zoom: 0.35, panX: 60, panY: 120 });
  };
  const send = (draft) => page.evaluate((value) => window.__agentMark.send(value), draft);
  const ask = (...chats) => page.evaluate((value) => window.__agentMark.ask(...value), chats);

  await open("?newDesignTab&panelClosed&palette");
  const before = await camera();
  await send({ file: "home.html" });
  await expect(inFrame("home.html", "working")).toBeVisible();
  const [name, mark] = [await page.locator('[data-design-frame="home.html"] [data-design-frame-name]').boundingBox(), await inFrame("home.html").boundingBox()];
  check("a small sign stands behind the name of the frame, and nowhere else",
    mark.x >= name.x + name.width && mark.x - name.x - name.width <= 12 && Math.abs(mark.y + mark.height / 2 - name.y - name.height / 2) < 2 &&
    await atPage.count() === 0 && await page.locator("[data-design-agent-activity-label], [data-design-agent-draft-status]").count() === 0, JSON.stringify([name, mark]));
  await shot("1-works");

  await send({ file: "pricing.html", chatId: "chat-b" });
  await expect(inFrame("home.html")).toContainText("New hero");
  await expect(inFrame("pricing.html")).toContainText("Prices");
  check("with several agents every frame names its chat", true);
  await shot("2-several");

  await ask("chat-a");
  await expect(inFrame("home.html", "waiting")).toHaveText("Waiting for you");
  await expect(inFrame("pricing.html", "working")).toBeVisible();
  check("a question waits at the frame of its agent, not at the page's name too", await atPage.count() === 0);
  await shot("3-waits");

  await view({ zoom: 0.35, panX: 3000, panY: 120 });
  await expect(atPage).toHaveText("Waiting for you");
  await ask();
  await expect(atPage).toHaveAccessibleName("The agent writes 2 files");
  const away = await camera();
  await page.waitForTimeout(300);
  check("with the frames out of view it stands at the page's name, and the view stays", await camera() === away && before !== away);
  await shot("4-away");
  await atPage.click();
  await page.getByRole("menuitem", { name: "Pricing" }).click();
  await expect.poll(async () => (await page.locator('[data-design-frame="pricing.html"]').boundingBox()).x).toBeGreaterThan(0);
  check("a click there goes to the frame", await camera() !== away);

  await view({ zoom: 0.35, panX: 60, panY: 120 });
  await send({ file: "home.html", revision: 2, phase: "saved" });
  await expect(inFrame("home.html", "changed")).toHaveText("Changed");
  await expect(inFrame("pricing.html", "working")).toHaveText("");
  await shot("5-changed");
  await page.keyboard.press("Escape");
  await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').click();
  await expect(inFrame("home.html", "changed")).toBeVisible();
  await page.locator('[data-design-frame="pricing.html"] [data-design-frame-label]').click();
  await expect(inFrame("home.html")).toHaveCount(0);
  check("what it saved is Changed until the frame was looked at", true);

  await send({ file: "card.html", operation: "write", preview: { srcDoc: "<!doctype html><body><h1>Card</h1></body>", width: 390, height: 844, title: "Card" } });
  const ghost = page.locator('[data-design-agent-draft-ghost="card.html"]');
  await expect(ghost).toHaveCount(1);
  await view({ zoom: 0.2, panX: 20, panY: 120 });
  await expect(ghost.locator('[data-design-agent-mark="working"]')).toBeVisible();
  const card = await ghost.locator("span").first().evaluate((name) => name.scrollWidth <= name.clientWidth);
  await ghost.locator("[data-design-agent-mark]").click({ trial: true });
  check("a new frame has it as well, before it is saved, and keeps its own name when it is narrow", card && await atPage.count() === 0);
  await shot("6-new");

  const command = async (words) => {
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox").fill(words);
    await page.getByRole("option", { name: words, exact: true }).click();
  };
  await view({ zoom: 0.35, panX: 3000, panY: 120 });
  await command("Follow the agent");
  await expect.poll(async () => (await ghost.boundingBox()).x).toBeGreaterThan(0);
  await command("Stop following the agent");
  check("the view follows the agent only when asked to in ⌘K", true);

  await open("");
  await send({ file: "home.html" });
  await expect(page.locator("[data-design-agent-activity-label]")).toBeVisible();
  check("without the staff switch the message at the canvas' edge stays", await page.locator("[data-design-agent-mark]").count() === 0);
}
