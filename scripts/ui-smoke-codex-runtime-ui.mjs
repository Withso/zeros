import { expect } from "@playwright/test";

export async function runCodexRuntimeUiSmoke({ page, check, harnessBase }) {
  for (const owner of ["personal-local", "organization-local", "organization-cloud"]) {
    const placement = owner === "organization-cloud" ? "cloud" : "local";
    for (const theme of ["dark", "light"]) {
      await page.goto(`${harnessBase}/harness-codex-runtime-ui.html?placement=${placement}&owner=${owner}&theme=${theme}`);
      const scoped = page.locator("#scoped-codex-tools");
      await expect(scoped.getByRole("list", { name: "MCP servers in this chat" }).locator("li")).toHaveCount(3);
      await expect(scoped.getByText("Starts on first use")).toBeVisible();
      await expect(scoped.getByRole("status", { name: "Connecting" })).toHaveCount(0);
      await expect(scoped.getByText("(Development)", { exact: true })).toBeVisible();
      await expect(scoped.getByText("(Staging)", { exact: true })).toBeVisible();
      const cards = page.locator("[data-codex-chat-cards]");
      await expect(cards).not.toContainText("Private fixture answer");
      await expect(cards.locator('[data-shot="hide"]')).toContainText("This response isn't shown");
      await expect(cards.locator('[data-shot="block"]')).toContainText("Ask your organization admin");
      await expect(cards.locator('[data-shot="show"]')).toContainText("wellbeing helpline");
      const spend = cards.locator('[data-shot="spend"]');
      await expect(spend.getByRole("button")).toHaveCount(placement === "cloud" ? 0 : 1);
      if (placement === "local") {
        await spend.getByRole("button", { name: "Open Codex settings" }).click();
        await expect(cards).toHaveAttribute("data-action", "settings");
      } else await expect(spend).toContainText("Ask your organization admin");
      const plan = cards.locator('[data-shot="plan"]');
      await expect(plan.getByRole("button")).toHaveCount(4);
      await plan.getByRole("button", { name: "Implement in new chat" }).click();
      await expect(cards).toHaveAttribute("data-action", placement === "cloud" ? "new-chat" : "child");
      await plan.getByRole("button", { name: "Implement here" }).click();
      await expect(cards).toHaveAttribute("data-action", "here");
      await plan.getByRole("button", { name: "Keep planning" }).click();
      await expect(cards).toHaveAttribute("data-action", "keep");
      const approval = cards.locator('[data-shot="approval"]');
      await expect(approval.getByRole("button")).toHaveCount(2);
      await approval.getByRole("button", { name: /^Approve once/ }).click();
      await expect(cards).toHaveAttribute("data-action", "accept");
      check(`Moderated answers, terminal failures, plan choices and human approvals in ${owner}/${theme}`, true);
      await checkTranscript({ page, check, owner, theme });
      const row = state => page.locator(`#codex-mcp-${state} [data-tool-id=linear]`);
      const status = state => row(state).locator("[data-tool-status]");
      await expect(row("authenticate").getByRole("button", { name: "Sign in to linear", exact: true })).toHaveText("Sign in");
      for (const state of ["opening", "stale-completion"]) {
        await expect(row(state).getByRole("button", { name: "Sign in to linear", exact: true })).toHaveText("Opening…");
        await expect(row(state).getByRole("button")).toBeDisabled();
        await expect(status(state)).not.toHaveText(/Connected|Sign-in failed/);
      }
      await expect(status("connected")).toHaveText("Connected");
      await expect(status("failed")).toHaveText("Sign-in failed");
      await row("failed").getByRole("button", { name: "Sign in to linear", exact: true }).click();
      await expect(row("failed").getByRole("button")).toHaveText("Opening…");
      await expect(row("failed").getByRole("button")).toBeDisabled();
      await page.evaluate(() => window.setCodexMcpFixture("failed", "connected"));
      await expect(status("failed")).toHaveText("Connected");
      await row("authenticate").getByRole("button", { name: "Sign in to linear", exact: true }).click();
      await expect(row("authenticate").getByRole("button")).toHaveText("Opening…");
      for (const id of ["authenticate", "opening", "stale-completion", "connected", "failed"]) {
        await expect(page.locator(`#codex-mcp-${id} [data-tool-group=mcp] li`)).toHaveCount(3);
        await expect(page.locator(`#codex-mcp-${id} [data-tool-id=github] [data-tool-status]`)).toHaveText("Connected");
        await expect(page.locator(`#codex-mcp-${id} [data-tool-id=sentry] [data-tool-status]`)).toHaveText("Connected");
      }
      check(`MCP Sign in, Opening, ignored stale completion, success, failure and retry render in ${owner}/${theme}`, true);

      const write = page.locator("#codex-write-access [data-permission-card]");
      await expect(write.getByText("Do you want to allow write access outside the workspace?", { exact: true })).toBeVisible();
      await expect(write.locator("[data-permission-context-item]")).toHaveText(["Write · ../shared/build"]);
      await expect(write).not.toContainText("pnpm build");
      await expect(write).not.toContainText("Reads unchanged");
      await expect(write).not.toContainText("Network unchanged");
      await expect(write.getByRole("button")).toHaveText([/Yes/, /Allow for this chat/, /No/]);
      await write.getByRole("button", { name: /^Yes/ }).click();
      await expect.poll(() => page.evaluate(() => window.codexPermissionResponses)).toEqual(["codex-write-access:accept"]);
      const ordinary = page.locator("#codex-ordinary-approval [data-permission-card]");
      await expect(ordinary).toContainText("Do you want to run this command?");
      await expect(ordinary).toContainText("Bash");
      await expect(ordinary).toContainText("pnpm test --filter engine");
      await expect(ordinary.locator("[data-permission-context-item]")).toHaveCount(0);
      await expect(ordinary.getByRole("button")).toHaveText([/Yes/, /Allow for this chat/, /No/]);
      const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
      check(`Write access uses one chip and unchanged options; ordinary command stays visible in ${owner}/${theme}`, fits);
    }
  }
  await checkPersistentEffort({ page, check, harnessBase });
}

async function chooseCodexModel(page, label) {
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByPlaceholder("Search models").fill(label);
  await page.getByRole("listbox").getByRole("option", { name: `Select ${label}`, exact: true }).click();
  await expect(page.getByRole("button", { name: /^Model:/ }).locator("[data-model-pill-name]")).toHaveText(`${label} `);
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.locator("[data-model-effort-trigger]").click();
  return page.getByRole("group", { name: "Effort" }).getByRole("menuitemradio");
}

async function checkPersistentEffort({ page, check, harnessBase }) {
  // ?speed starts the harness on a Codex chat, so Codex rows select in place.
  await page.goto(`${harnessBase}/harness-model-menu.html?speed`);
  const ladder = ["Low", "Medium", "High", "Extra High", "Max", "Ultra"];
  await expect(await chooseCodexModel(page, "GPT-6.3 Astra")).toHaveText([...ladder, "Persistent"]);
  await page.getByRole("menuitemradio", { name: "Persistent", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /^Model:/ }).locator("[data-model-pill-metadata]")).toContainText("Persistent");
  await page.keyboard.press("Escape");
  await expect(await chooseCodexModel(page, "GPT-6.2 Astra")).toHaveText(ladder);
  await page.keyboard.press("Escape");
  check("Persistent effort is offered only for GPT-6.3 Astra", true);
}

async function checkTranscript({ page, check, owner, theme }) {
  const fixture = page.locator("#codex-runtime-transcript");
  const feed = fixture.locator("#codex-runtime-feed");
  const header = feed.getByRole("button", { name: "Agent Research", exact: true });
  // The tail run is a collapsed group; the agent row lives inside it. The
  // turn clock is the loader line's timer, shown while no call is named.
  const group = feed.locator("[data-working-group]").last();
  const loaderLine = feed.locator('div[role="status"][aria-live="polite"]');
  const timer = loaderLine.locator(".tabular-nums");
  const report = feed.getByText(`First confirmed finding for ${owner}.`, { exact: true });
  const start = await fixture.getAttribute("data-started-at");
  await expect(group).toHaveAttribute("data-working-group", "live");
  await expect(group).toHaveAttribute("aria-expanded", "false");
  // A thought streams after the group's last call; its opening sentence has
  // settled, so the line names it with its description.
  await expect(loaderLine).toContainText("Thinking");
  await expect(loaderLine).toContainText("Checking disclosure continuity.");
  await expect(timer).toHaveCount(0);
  await group.click();
  await expect(loaderLine.locator('[aria-live="off"]')).toHaveCount(0);
  await expect(header).toContainText("GPT-6.1 Sol Max");
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await header.focus();
  await page.keyboard.press("Enter");
  const childReport = feed.getByText("The child found the affected code.", { exact: true });
  await expect(childReport).toBeVisible();
  check(`Child partial answer stays outside its work feed in ${owner}/${theme}`,
    await childReport.evaluate((node) => !!node.closest("[data-agent-output]") && !node.closest("[data-agent-output] .zeros-working-feed")));
  const disclosures = [
    feed.getByRole("button", { name: "Prompt", exact: true }),
    feed.getByRole("button", { name: "Agent Nested review", exact: true }),
    feed.getByRole("button", { name: "Bash printf nested-details", exact: true }),
    feed.getByRole("button", { name: "Bash printf before-report", exact: true }),
    feed.getByRole("button", { name: "Bash printf phase-details", exact: true }),
    feed.getByRole("button", { name: /^Read.*batch-b\.ts$/ }),
    feed.getByRole("button", { name: /^(?:Edit|Write).*changed-b\.ts$/ }),
    feed.getByRole("button", { name: "Used the browser", exact: true }),
    feed.getByRole("button", { name: /^Thinking/ }),
  ];
  for (const disclosure of disclosures) {
    await disclosure.click();
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  }
  await fixture.getByRole("button", { name: "Show partial answer", exact: true }).click();
  await expect(report).toBeVisible();
  // The new in-between message is the newest event, so it is held (written
  // out of sight): the tail reads as if it were not there yet and the group
  // stays live until the message appears. Held this long (2s), the line
  // returns to the turn clock, even under the group the reader opened.
  await expect(group).toHaveAttribute("data-working-group", "live");
  // (This harness has no runtime-content root, so check the held state, not
  // the CSS that hides it in the app.)
  await expect(feed.locator(".zeros-agent-md", { hasText: "Checking the remaining cases." })).toHaveAttribute("data-reveal-held", "");
  await expect(timer).toHaveText(/^1m \d+\.\ds$/);
  await expect(header).toHaveAttribute("aria-expanded", "true");
  for (const disclosure of disclosures) await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await fixture.getByRole("button", { name: "Confirm child partial answer", exact: true }).click();
  for (const disclosure of disclosures) await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  for (const text of ["Inspect the affected source.", "Nested review details stay visible.",
    "Nested command details stay visible.", "Earlier tool details stay visible.", "Later tool details stay visible.",
    "Shared batch read result."]) {
    await expect(feed.getByText(text, { exact: true })).toBeVisible();
  }
  const nestedReport = feed.getByText("The child confirmed another finding.", { exact: true });
  check(`Late parent and child phases preserve Agent, prompt, tool and Thinking disclosures in ${owner}/${theme}`,
    await nestedReport.evaluate((node) => !!node.closest("[data-agent-output]")));
  await expect(feed.getByRole("button", { name: /^Read.*batch-a\.ts$/ })).toHaveAttribute("aria-expanded", "false");
  await expect(feed.getByRole("button", { name: /^(?:Edit|Write).*changed-a\.ts$/ })).toHaveAttribute("aria-expanded", "false");
  check(`Partial answer stays in source order with more work below it in ${owner}/${theme}`, await report.evaluate((node) => {
    const root = document.getElementById("codex-runtime-feed");
    const prose = [...root.querySelectorAll(".zeros-agent-md")];
    const index = prose.findIndex((element) => element.contains(node));
    return !node.closest(".zeros-working-feed") && index > 0 && prose.slice(index + 1).some((element) => element.textContent.includes("Checking the remaining cases."));
  }));
  await expect(fixture).toHaveAttribute("data-started-at", start);
  await expect(timer).toHaveCount(1);
  const before = await timer.textContent();
  await expect(timer).not.toHaveText(before);
  await fixture.getByRole("button", { name: "Complete child", exact: true }).click();
  await expect(header).toContainText("GPT-6.1 Sol Max");
  await expect(header.getByLabel("Agent working", { exact: true })).toHaveCount(0);
  await expect(timer).toHaveCount(1);
  await fixture.getByRole("button", { name: "Resume child", exact: true }).click();
  await expect(header).toContainText("GPT-6.1 Sol Max");
  await expect(header.getByLabel("Agent working", { exact: true })).toHaveCount(1);
  await fixture.getByRole("button", { name: "Switch chat", exact: true }).click();
  await expect(group).toHaveAttribute("aria-expanded", "false");
  await group.click();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await header.click();
  await fixture.getByRole("button", { name: "Switch chat", exact: true }).click();
  await expect(group).toHaveAttribute("aria-expanded", "false");
  await group.click();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await header.click();
  for (const other of ["personal-local", "organization-local", "organization-cloud"].filter((value) => value !== owner)) {
    await fixture.getByRole("button", { name: other, exact: true }).click();
    await expect(report).toHaveCount(0);
    await expect(feed.getByText(`Inspecting source for ${other}.`, { exact: true })).toBeVisible();
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await group.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect(feed.getByRole("button", { name: "Bash printf phase-details", exact: true })).toHaveAttribute("aria-expanded", "false");
  }
  await fixture.getByRole("button", { name: owner, exact: true }).click();
  await expect(report).toBeVisible();
  await expect(fixture).toHaveAttribute("data-started-at", start);
  await fixture.getByRole("button", { name: "Toggle transcript visibility", exact: true }).click();
  await expect(feed).toBeHidden();
  await expect(timer).toHaveCount(0);
  await fixture.getByRole("button", { name: "Toggle transcript visibility", exact: true }).click();
  await expect(report).toBeVisible();
  await page.reload();
  await expect(report).toBeVisible();
  await group.click();
  await expect(header).toContainText("GPT-6.1 Sol Max");
  await expect(fixture).toHaveAttribute("data-started-at", start);
  await expect(timer).toHaveCount(1);
  await fixture.getByRole("button", { name: "Complete turn", exact: true }).click();
  await expect(report).toBeVisible();
  await expect(feed.getByText("All findings are confirmed.", { exact: true })).toBeVisible();
  await expect(timer).toHaveCount(0);
  await page.reload();
  await expect(report).toBeVisible();
  await expect(feed.getByText("All findings are confirmed.", { exact: true })).toBeVisible();
  await expect(feed.locator("[data-codex-fixture-footer]")).toHaveCount(1);
  check(`Partial reports, model/effort and the single turn clock survive resume, owner switching and reload in ${owner}/${theme}`, true);
}
