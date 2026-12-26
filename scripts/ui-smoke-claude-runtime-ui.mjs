import { expect } from "@playwright/test";

const unavailableCopy = "Claude couldn't load your organization's required settings. Check your connection, then retry.";
const refusedCopy = "Your organization's Claude settings were refused for this sign-in. Sign in again or ask your administrator.";

export async function runClaudeRuntimeUiSmoke({ page, check, harnessBase }) {
  const transcript = `${harnessBase}/harness-claude-runtime-ui.html`;
  const modelMenu = `${harnessBase}/harness-model-menu.html`;

  await page.goto(`${modelMenu}?haiku`);
  const pill = page.getByRole("button", { name: /^Model:/ });
  await expect(pill.locator("[data-model-pill-name]")).toHaveText("Haiku 5.5 ");
  await expect(pill.locator("[data-model-pill-metadata]")).toHaveText("Medium");
  await pill.click();
  await page.locator("[data-model-effort-trigger]").click();
  const reasoning = page.getByRole("group", { name: "Effort" });
  await expect(reasoning.getByRole("menuitemradio")).toHaveText(["Low", "Medium", "High", "Extra High", "Max"]);
  await expect(reasoning.getByRole("menuitemradio", { name: "Medium", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-model-fast-switch]")).toHaveCount(0);
  // Searching the agent's name lists its models in catalog order.
  await page.getByPlaceholder("Search models").fill("Claude");
  const catalog = page.getByRole("listbox");
  await expect(catalog).toBeVisible();
  const names = await catalog.locator("[data-model-name]").allTextContents();
  const haikuIndex = names.indexOf("Haiku 5.5");
  check("Haiku 5.5 is between Sonnet 5 and Haiku 4.5 in the live catalog", haikuIndex > 0 && names[haikuIndex - 1] === "Sonnet 5" && names[haikuIndex + 1] === "Haiku 4.5", JSON.stringify(names));
  await catalog.getByRole("option", { name: "Select Haiku 5.5", exact: true }).click();
  await expect(pill.locator("[data-model-pill-name]")).toHaveText("Haiku 5.5 ");
  check("Haiku 5.5 uses its native Medium default and no Fast/Ultracode control", true);

  await page.goto(`${modelMenu}?haiku&haikuEfforts=none`);
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.locator("[data-model-effort-trigger]")).toHaveCount(0);
  await expect(page.locator("[data-model-pill-metadata]")).toHaveCount(0);
  check("An exact live empty Haiku effort ladder hides Reasoning and effort metadata", true);
  await page.goto(`${modelMenu}?haiku&haikuEfforts=low,high`);
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.locator("[data-model-effort-trigger]").click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["Low", "High"]);
  await expect(page.getByRole("menuitemradio", { name: "High", exact: true })).toHaveAttribute("aria-checked", "true");
  check("A narrower live ladder never invents a Medium choice", true);

  await page.goto(transcript);
  const recovery = page.locator("#claude-transcript-recovery");
  await expect(recovery.locator('[data-authentication-status="signed-in"]')).toHaveText("Signed in");
  const workSummary = /^Worked for .+, 3 agents$/;
  const usageNotice = recovery.locator("[data-provider-usage-notice]");
  const usageReached = "Claude has reached its included usage limit. Extra usage is available.";
  const routineUsage = "Claude is nearing its usage limit.";
  const recoveryReport = recovery.getByText("The conversation continued. The three agents are checking the workspace.", { exact: true });
  // Three agents make a group, collapsed while live as well; its open state
  // is the user's and survives settling.
  const recoveryWork = recovery.getByRole("button", { name: workSummary });
  await expect(recoveryWork).toHaveAttribute("aria-expanded", "false");
  await expect(recovery.locator("[data-agent-group]")).toHaveCount(0);
  await recoveryWork.click();
  await expect(recovery.locator("[data-agent-group]")).toHaveCount(3);
  await expect(usageNotice).toHaveText(usageReached);
  await expect(recovery).not.toContainText(routineUsage);
  await expect(recovery).not.toContainText("No conversation found");
  await expect(recovery).not.toContainText("Background Task");
  await expect(recoveryReport).toHaveCount(1);
  check("Recovered Claude turns show three real agents, the report and usage reached while hiding routine usage feedback", true);
  await recoveryWork.click();
  await recovery.getByRole("button", { name: "Show settled recovery", exact: true }).click();
  const settledWork = recovery.getByRole("button", { name: workSummary });
  await expect(settledWork).toHaveAttribute("aria-expanded", "false");
  await expect(usageNotice).toHaveText(usageReached);
  await expect(recovery).not.toContainText("No conversation found");
  await settledWork.click();
  await expect(recovery.locator("[data-agent-group]")).toHaveCount(3);
  await expect(usageNotice).toBeVisible();
  await expect(recovery).not.toContainText(routineUsage);
  await expect(recoveryReport).toBeVisible();
  check("The settled working summary reveals all three agents and keeps routine usage feedback hidden", true);
  await settledWork.click();
  await recovery.getByRole("button", { name: "Show live recovery", exact: true }).click();
  const monitor = page.locator("#claude-monitor-activity");
  await expect(monitor.getByText("Waiting for 2 background tasks", { exact: true })).toBeVisible();
  await monitor.getByRole("button", { name: "One check running", exact: true }).click();
  await expect(monitor.getByText("Waiting for 1 background task", { exact: true })).toBeVisible();
  await monitor.getByRole("button", { name: "Only watcher remains", exact: true }).click();
  await expect(monitor).toHaveAttribute("data-activity", "idle");
  await expect(monitor.getByRole("status")).toHaveCount(0);
  check("Two checks plus a Monitor count 2 then 1, and only the watcher leaves no waiting or working indicator", true);
  await monitor.getByRole("button", { name: "Claude resumes", exact: true }).click();
  await expect(monitor).toHaveAttribute("data-activity", "running");
  await expect(monitor.getByLabel("Agent working", { exact: true })).toBeVisible();
  check("New parent output resumes activity after an ambient-only wait", true);
  await monitor.getByRole("button", { name: "Two checks running", exact: true }).click();
  const runIds = ["background-run-1", "background-run-finished", "background-run-2", "background-run-late"];
  for (const id of runIds) {
    const state = page.locator(`#${id}`);
    await expect(state.getByRole("button", { name: "Background Task pnpm dev --watch", exact: true })).toBeVisible();
    await state.getByRole("button", { name: "Background Task pnpm dev --watch", exact: true }).click();
    await expect(state.locator("[data-background-task-run]")).toHaveCount(id === "background-run-2" || id === "background-run-late" ? 1 : 0);
    if (id !== "background-run-finished") {
      await expect(state.getByText("Waiting for 1 background task", { exact: true })).toBeVisible();
      const elapsed = await state.locator("[data-background-tasks] .tabular-nums").innerText();
      const minutes = Number(elapsed.match(/(\d+)m/)?.[1] ?? 0);
      const seconds = Number(elapsed.match(/(\d+)s/)?.[1] ?? 0);
      check(`${id} waiting shows the task's own run time`, minutes * 60 + seconds >= 52, elapsed);
    } else await expect(state.getByText("Waiting for 1 background task", { exact: true })).toHaveCount(0);
  }
  await expect(page.locator("#background-run-2 [data-background-task-run]")).toHaveText("Run2");
  await expect(page.locator("#background-run-late [data-background-task-run]")).toHaveText("Run2");
  check("Only resumed background runs expose an ordinal; normalized stale completion retains the running state and stable task row", true);

  await expect(page.locator("#claude-agent-metadata [data-agent-label]")).toContainText("Agent · Explore · Sonnet 5.5");
  await expect(page.locator("#claude-agent-metadata [data-agent-effort]")).toHaveText("High");
  await expect(page.locator("#claude-agent-missing-metadata [data-agent-label]")).toHaveText("Agent");
  await expect(page.locator("#claude-agent-missing-metadata [data-agent-effort]")).toHaveCount(0);
  const parent = page.locator("#claude-agent-nested");
  await parent.getByRole("button", { name: "Agent Review the workspace", exact: true }).click();
  const child = parent.locator("[data-agent-children] [data-agent-group]");
  await expect(child.locator("[data-agent-label]").first()).toContainText("Agent · Plan · Haiku 5.5");
  await child.getByRole("button", { name: "Agent Plan the migration", exact: true }).click();
  await expect(child.getByRole("button", { name: "Read 1 line router.ts", exact: true })).toBeVisible();
  // The line beside an open Agent folds it; the header stays the keyboard toggle.
  const childHeader = child.getByRole("button", { name: "Agent Plan the migration", exact: true });
  await child.locator("[data-agent-rail]").click();
  await expect(childHeader).toHaveAttribute("aria-expanded", "false");
  await expect(child.getByRole("button", { name: "Read 1 line router.ts", exact: true })).toHaveCount(0);
  await expect(childHeader).toBeInViewport();
  // Open in tab is a hover arrow; cloud offers it from the child transcript alone.
  const openParent = parent.getByRole("button", { name: "Open in tab" }).first();
  await expect(openParent).toHaveCSS("opacity", "0");
  await parent.getByRole("button", { name: "Agent Review the workspace", exact: true }).hover();
  await expect(openParent).toHaveCSS("opacity", "1");
  await openParent.click();
  await expect(parent).toHaveAttribute("data-opened-child", "explore");
  check("An Agent folds from its line and opens in its own tab from a hover arrow", true);
  const resumed = page.locator("#claude-agent-resumed");
  await expect(resumed.getByLabel("Agent working", { exact: true })).toBeVisible();
  await expect(resumed.locator("[data-agent-label]")).toHaveText("Agent · Explore · Sonnet 5.5 High");
  await resumed.getByRole("button", { name: "Agent Review the workspace", exact: true }).click();
  await expect(resumed.locator("[data-agent-group]")).toHaveCount(1);
  await expect(resumed.getByRole("button", { name: "Read 1 line router.ts", exact: true })).toBeVisible();
  check("A resumed Agent projection keeps its metadata, running icon, and retained unboxed feed", true);
  await expect(page.locator("#claude-background-agent")).toContainText("Explore · Audit flaky tests");
  const label = page.locator("#claude-agent-metadata [data-agent-effort]");
  const metadataStyle = await label.evaluate(element => {
    const style = getComputedStyle(element);
    return { size: style.fontSize, opacity: style.opacity };
  });
  for (const metadata of [label, child.locator("[data-agent-effort]")]) {
    const visible = await metadata.evaluate(element => {
      const effort = element.getBoundingClientRect();
      const label = element.closest("[data-agent-label]").getBoundingClientRect();
      return effort.left >= label.left && effort.right <= label.right;
    });
    check("Agent effort stays visible beside the model when the transcript has room", visible);
  }
  check("Agent type/model/effort use the existing metadata style and child groups stay in the parent's unboxed body", metadataStyle.size === "13px" && metadataStyle.opacity === "0.8", JSON.stringify(metadataStyle));

  const unavailable = page.locator("#claude-org-unavailable");
  const refused = page.locator("#claude-org-refused");
  await expect(unavailable).toContainText(unavailableCopy);
  await expect(refused).toContainText(refusedCopy);
  await expect(unavailable.locator(".lucide-arrow-right")).toHaveCount(1);
  await expect(refused.locator(".lucide-log-in")).toHaveCount(1);
  await expect(unavailable.getByRole("button")).toHaveCount(1);
  await unavailable.getByRole("button", { name: "Retry", exact: true }).click();
  await refused.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("#claude-startup-actions")).toHaveText(JSON.stringify({ retries: 1, signIns: 1, connected: true }));
  await page.locator("#claude-provider-connection").click();
  const connection = page.getByRole("dialog");
  await expect(connection.getByLabel("Connected", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  check("Organization startup reasons use the existing Retry/Sign in notices and the unavailable case retains a connected provider", true);

  const chrome = page.locator("#claude-chrome-setup");
  await expect(chrome.locator(".lucide-chrome")).toHaveCount(1);
  await expect(chrome.getByText("Test checkout in your browser", { exact: true })).toBeVisible();
  await expect(chrome.getByText("not_now", { exact: true })).toHaveCount(0);
  await expect(chrome.locator("[data-chrome-setup-notice] .lucide-settings")).toHaveCount(1);
  await chrome.getByRole("button", { name: "Open Settings", exact: true }).click();
  await expect(page.locator("#browser-use-claude-enabled")).toBeVisible();
  check("Chrome setup shows only its reason, and Open Settings navigates to the Local Browser use controls", true);

  for (const owner of ["personal", "organization"]) {
    await page.goto(`${transcript}?owner=${owner}`);
    const bedrock = page.locator("#claude-bedrock-failure");
    await expect(bedrock).toContainText("Refresh your AWS credentials and check the selected profile.");
    await expect(bedrock).not.toContainText("ExpiredTokenException");
    await expect(bedrock.getByRole("button", { name: "Retry in new chat" })).toHaveCount(0);
    await bedrock.getByRole("button", { name: "Open Claude settings" }).click();
    await expect(page.getByRole("tab", { name: "Claude Code", exact: true })).toHaveAttribute("aria-selected", "true");
    check(`Bedrock failure opens Claude provider settings for Local ${owner}`, true);
    await page.goto(`${transcript}?owner=${owner}`);
    await expect(page.locator("#claude-vertex-sign-in")).toContainText("Run gcloud auth application-default login in a terminal, or replace your key file if you use one. Then retry.");
    await expect(page.locator("#claude-vertex-refusal")).toContainText("This model requires data sharing to be enabled for your project.");
    for (const name of ["Choose another model", "Open Claude settings"])
      await expect(page.locator("#claude-vertex-model").getByRole("button", { name })).toBeVisible();
    await page.locator("#claude-vertex-sign-in").getByRole("button", { name: "Open Claude settings" }).click();
    await expect(page.getByRole("tab", { name: "Claude Code", exact: true })).toHaveAttribute("aria-selected", "true");
    check(`Google Cloud failures say what to do for Local ${owner}`, true);
  }

  for (const placement of ["local", "cloud"]) {
    await page.goto(`${transcript}?settings=models&placement=${placement}`);
    const toggle = page.getByRole("switch", { name: "Claude idle compaction", exact: true });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    const row = page.locator("div").filter({ has: page.locator('label[for="claude-idle-compaction"]') }).last().locator("..");
    await expect(row).toContainText("While the session is idle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    const state = await page.evaluate(() => ({ updates: window.claudeRuntimeUi.updates, preferences: window.claudeRuntimeUi.preferences(), folder: window.claudeRuntimeUi.folder }));
    check(`${placement} Idle compaction On updates loaded Claude sessions and the synced preference`,
      state.updates.at(-1)?.env.ZEROS_CLAUDE_IDLE_COMPACTION === "1" &&
      state.preferences.some(edit => edit.path.join(".") === "models.claude_code.idle_compaction_enabled" && edit.value === true) &&
      (placement !== "cloud" || state.folder.startsWith("cloud://")));
    await page.reload();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    const off = await page.evaluate(() => window.claudeRuntimeUi.updates.at(-1)?.env.ZEROS_CLAUDE_IDLE_COMPACTION);
    check(`${placement} Idle compaction Off remains explicit after reload`, off === "0");

    const autoCompact = page.getByRole("combobox", { name: "Claude auto-compact at", exact: true });
    await expect(autoCompact).toHaveText("Default");
    await autoCompact.click();
    await page.getByRole("option", { name: "150K", exact: true }).click();
    await expect(autoCompact).toHaveText("150K");
    const chosen = await page.evaluate(() => ({ updates: window.claudeRuntimeUi.updates, preferences: window.claudeRuntimeUi.preferences() }));
    check(`${placement} Auto-compact at 150K updates loaded Claude sessions and the synced preference`,
      chosen.updates.at(-1)?.env.ZEROS_CLAUDE_AUTO_COMPACT_WINDOW === "150000" &&
      chosen.preferences.some(edit => edit.path.join(".") === "models.claude_code.auto_compact_window" && edit.value === 150000));
    await page.reload();
    await expect(autoCompact).toHaveText("150K");
    await autoCompact.click();
    await page.getByRole("option", { name: "Default", exact: true }).click();
    const cleared = await page.evaluate(() => window.claudeRuntimeUi.updates.at(-1)?.env);
    check(`${placement} Auto-compact at Default sends no window`, cleared !== undefined && !("ZEROS_CLAUDE_AUTO_COMPACT_WINDOW" in cleared));
  }

  // Dev runs the unified Settings rail, where Browser is a device page: the
  // Chrome notice opens this Mac's controls under every owner and placement.
  // The old rail's organization availability panel is covered by
  // browser-availability.test.ts.
  await page.goto(`${transcript}?owner=organization&placement=cloud`);
  await page.getByRole("button", { name: "Open Settings", exact: true }).click();
  const localChrome = page.locator("#browser-use-claude-enabled");
  const cloudGuidance = page.getByText("Native browser is unavailable in cloud workspaces.", { exact: true });
  await expect(localChrome).toBeVisible();
  await expect(cloudGuidance).toHaveCount(0);
  check("Cloud Chrome setup opens this Mac's Browser controls in the unified rail", true);

  await page.goto(`${transcript}?owner=organization&placement=local`);
  await page.getByRole("button", { name: "Open Settings", exact: true }).click();
  await expect(localChrome).toBeVisible();
  await expect(page.getByRole("button", { name: "Install the Claude in Chrome extension", exact: true })).toBeVisible();
  await expect(cloudGuidance).toHaveCount(0);
  check("Organization-local Chrome setup opens the device controls and extension action", true);
  for (const step of [
    () => window.claudeRuntimeUi.selectPlacement("cloud"),
    () => window.claudeRuntimeUi.selectOwner("other"),
    () => window.claudeRuntimeUi.selectOwner("personal"),
    () => window.claudeRuntimeUi.selectOwner("organization"),
    () => window.claudeRuntimeUi.selectPlacement(null),
  ]) {
    await page.evaluate(step);
    await expect(localChrome).toBeVisible();
    await expect(cloudGuidance).toHaveCount(0);
  }
  check("Browser settings keep this Mac's controls through Local, cloud, Personal and cleared workspace selections", true);

  for (const theme of ["dark", "light"]) {
    await page.goto(transcript);
    await page.evaluate(value => document.documentElement.setAttribute("data-theme", value), theme);
    const widths = await page.locator("[data-agent-notice], [data-agent-group], #claude-chrome-setup").evaluateAll(elements => elements.every(element => element.scrollWidth <= element.clientWidth));
    check(`Claude runtime UI fits its surfaces in ${theme}`, widths);
  }

  for (const params of ["owner=personal", "owner=organization", "owner=organization&placement=cloud", "owner=personal"]) {
    await page.goto(`${transcript}?${params}`);
    await page.locator("#claude-transcript-recovery").getByRole("button", { name: workSummary }).click();
    await expect(page.locator("#claude-transcript-recovery [data-agent-group]")).toHaveCount(3);
    await expect(usageNotice).toHaveText(usageReached);
    await expect(usageNotice).toBeVisible();
    await expect(recovery).not.toContainText(routineUsage);
    await expect(recovery).not.toContainText("No conversation found");
    await expect(recoveryReport).toBeVisible();
  }
  check("Transcript status stays consistent across Personal Local, organization-local, cloud and returning to Personal", true);
}
