import { expect } from "@playwright/test";

export async function runPrActionsSmoke({ page, check }) {
  const base = `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-pr-actions.html`;
  const requests = (type) =>
    page.evaluate(
      (type) => window.prActionsFixture.requests.filter((r) => r.type === type),
      type,
    );
  for (const [summary, label, text, autoAction] of [
    ["commit", "Commit and push", "Commit and push all changes", "commit-and-push"],
    ["base", "Pull", "merge the selected base origin/main", "update-branch"],
    ["conflicts", "Resolve", "rebase already in progress", "resolve"],
  ]) {
    await page.goto(`${base}?summary=${summary}`);
    const button = page.getByRole("region", { name: "Git status", exact: true }).getByRole("button", { name: label, exact: true });
    await expect(button).toBeEnabled();
    await button.click();
    await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
    const [prompt] = await requests("AGENT_PROMPT");
    expect(prompt.prompt[0].text).toContain(text);
    expect(prompt.bubble.autoAction).toBe(autoAction);
    expect(await requests("AGENT_NEW_SESSION")).toMatchObject([{ chatId: "chat-a", cwd: "/pr-fixture" }]);
    expect(prompt.executionId).toBe("execution-a");
    await expect(button).toBeEnabled();
    check(`Summary ${label} sends the specific Git brief to its own chat`, true);
  }
  await page.goto(`${base}?action=merge`);
  const merge = page.getByRole("button", { name: "Merge", exact: true });
  await merge.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Rebase and merge");
  check("Merge's tooltip names the first method the repository allows", true);
  await page.mouse.move(0, 0);
  await page.goto(`${base}?action=merge&mergeRefused=1`);
  await page.getByRole("button", { name: "Merge", exact: true }).click();
  const refused = page.locator("[data-sonner-toast]").filter({ hasText: "Couldn't merge PR" });
  await expect(refused).toContainText("Someone pushed to this PR after your last pull");
  await expect(refused.getByRole("button", { name: "Open on GitHub" })).toBeVisible();
  check("A merge refused because the PR moved explains why and offers Open on GitHub", true);
  await page.goto(`${base}?action=merge&mergeSignedOut=1`);
  await page.getByRole("button", { name: "Merge", exact: true }).click();
  const signedOut = page.locator("[data-sonner-toast]").filter({ hasText: "Couldn't merge PR" });
  await expect(signedOut).toContainText("GitHub refused this operation.");
  await expect(signedOut.getByRole("button", { name: "Open GitHub settings" })).toBeVisible();
  check("A merge refused on GitHub sign-in offers Open GitHub settings", true);
  for (const finishOffline of [false, true]) {
    await page.goto(`${base}?holdPrompt=1`);
    await page.getByRole("button", { name: "Create PR", exact: true }).click();
    await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
    await page.evaluate(() => window.prActionsFixture.stream());
    await expect(page.locator("[data-transcript]")).toContainText("Work started.");
    await page.evaluate(() => window.prActionsFixture.disconnect());
    if (finishOffline) await page.evaluate(() => window.prActionsFixture.finishPrompt());
    await page.evaluate(() => window.prActionsFixture.reconnect());
    await expect.poll(async () => (await requests("AGENT_LOAD_SESSION")).filter(r => r.adoptOnly)).toHaveLength(1);
    if (!finishOffline) {
      await expect(page.locator("[data-transcript]")).toHaveAttribute("data-session-status", "streaming");
      await expect(page.locator("[data-transcript]")).toHaveAttribute("data-session-error", "");
      await page.evaluate(() => window.prActionsFixture.finishPrompt());
    }
    await expect(page.locator("[data-transcript]")).toHaveAttribute("data-session-status", "ready");
    await expect(page.locator("[data-transcript]")).toHaveAttribute("data-session-error", "");
    await expect(page.locator("[data-transcript]")).toContainText("Work continued while disconnected.");
    expect(await requests("AGENT_PROMPT")).toHaveLength(1);
    expect(await requests("AGENT_NEW_SESSION")).toHaveLength(1);
    check(`A Local turn ${finishOffline ? "completed offline" : "still running"} survives reconnect without replay and restores missed text`, true);
  }
  await page.goto(`${base}?holdPrompt=1`);
  await page.getByRole("button", { name: "Create PR", exact: true }).waitFor();
  await page.evaluate(() => window.prActionsFixture.prepareSession());
  await page.evaluate(() => {
    window.prActionsFixture.holdHistory(2);
    void window.prActionsFixture.reconcileHistory();
  });
  await expect.poll(() => page.evaluate(() => window.prActionsFixture.historyReads.length)).toBe(1);
  await page.getByRole("button", { name: "Create PR", exact: true }).click();
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
  await page.evaluate(() => window.prActionsFixture.stream());
  await expect(page.locator("[data-transcript]")).toContainText("Work started.");
  await page.evaluate(() => window.prActionsFixture.queueFollowup());
  await expect(page.locator("[data-transcript]")).toContainText("Queued follow-up");
  await page.evaluate(() => {
    window.prActionsFixture.disconnect();
    window.prActionsFixture.finishPrompt();
    window.prActionsFixture.reconnect();
  });
  await expect(page.locator("[data-transcript]")).toHaveAttribute("data-session-status", "ready");
  await page.evaluate(() => window.prActionsFixture.releaseHistory(0));
  await expect.poll(() => page.evaluate(() => window.prActionsFixture.historyReads.length)).toBe(2);
  expect(await requests("AGENT_PROMPT")).toHaveLength(1);
  await page.evaluate(() => window.prActionsFixture.releaseHistory(1));
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(2);
  expect(await page.evaluate(() => window.prActionsFixture.promptTranscripts[1]))
    .toContain("Work continued while disconnected.");
  expect(await requests("AGENT_NEW_SESSION")).toHaveLength(1);
  check("Recovery waits for a fresh transcript after a stale read before sending a queued follow-up", true);

  await page.goto(`${base}?holdPrompt=1`);
  await page.getByRole("button", { name: "Create PR", exact: true }).click();
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
  await page.evaluate(() => window.prActionsFixture.stream());
  await expect(page.locator("[data-transcript]")).toContainText("Work started.");
  await page.evaluate(() => window.prActionsFixture.queueFollowup());
  await page.evaluate(() => {
    window.prActionsFixture.disconnect();
    window.prActionsFixture.reconnect();
  });
  await expect.poll(async () => (await requests("AGENT_LOAD_SESSION")).filter(r => r.adoptOnly)).toHaveLength(1);
  await page.evaluate(() => {
    window.prActionsFixture.finishPrompt();
    window.prActionsFixture.disconnect();
  });
  await expect(page.locator("[data-transcript]")).toHaveAttribute("data-session-status", "ready");
  expect(await requests("AGENT_PROMPT")).toHaveLength(1);
  await page.evaluate(() => window.prActionsFixture.reconnect());
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(2);
  expect(await page.evaluate(() => window.prActionsFixture.promptTranscripts[1]))
    .toContain("Work continued while disconnected.");
  check("A second disconnect at completion keeps follow-ups queued until transcript recovery finishes", true);

  for (const action of ["create", "resolve"]) {
    await page.goto(`${base}?action=${action}`);
    const button = page.getByRole("button", {
      name: action === "create" ? "Create PR" : "Resolve",
      exact: true,
    });
    // Same-task clicks must share the action's synchronous claim.
    await button.evaluate((element) => {
      element.click();
      element.click();
    });
    await expect(
      page.locator(
        `[data-auto-action="${action === "create" ? "create-pr" : "resolve"}"]`,
      ),
    ).toBeVisible();
    expect(await requests("AGENT_NEW_SESSION")).toMatchObject([
      {
        chatId: "chat-a",
        agentId: "codex",
        cwd: "/pr-fixture",
        env: {
          OPENAI_MODEL: "gpt-6.2-astra",
          ZEROS_THINKING_EFFORT: "high",
          ZEROS_PERMISSION_MODE: "auto",
        },
      },
    ]);
    expect(await requests("AGENT_PROMPT")).toMatchObject([
      {
        sessionId: "execution-a",
        agentId: "codex",
        bubble: { autoAction: action === "create" ? "create-pr" : "resolve" },
      },
    ]);
    const [prompt] = await requests("AGENT_PROMPT");
    expect(prompt.prompt[0].text).toContain(
      action === "create" ? "The user requested a PR." : "resolve conflicts",
    );
    await expect(button).toBeEnabled();
    check(`${action} sends once to a chat whose agent has not started`, true);
    await button.click();
    await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(2);
    expect(await requests("AGENT_NEW_SESSION")).toHaveLength(1);
    check(
      `${action} reuses a running session on the next explicit click`,
      true,
    );

    for (const { label, workspacePath, chatFolder } of [
      {
        label: "workspace subfolder",
        workspacePath: "/pr-fixture",
        chatFolder: "/pr-fixture/packages/app",
      },
      {
        label: "macOS private path alias",
        workspacePath: "/var/folders/pr-fixture",
        chatFolder: "/private/var/folders/pr-fixture",
      },
      {
        label: "macOS plain path alias",
        workspacePath: "/private/tmp/pr-fixture",
        chatFolder: "/tmp/pr-fixture",
      },
      {
        label: "workspace trailing slash",
        workspacePath: "/pr-fixture/",
        chatFolder: "/pr-fixture",
      },
    ]) {
      await page.goto(
        `${base}?${new URLSearchParams({ action, workspacePath, chatFolder })}`,
      );
      await button.click();
      await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
      expect(await requests("AGENT_NEW_SESSION")).toMatchObject([
        { chatId: "chat-a", agentId: "codex", cwd: chatFolder },
      ]);
      await expect(
        page.locator(
          `[data-auto-action="${action === "create" ? "create-pr" : "resolve"}"]`,
        ),
      ).toBeVisible();
      await expect(button).toBeEnabled();
      await button.click();
      await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(2);
      expect(await requests("AGENT_NEW_SESSION")).toHaveLength(1);
      check(`${action} preserves the chat cwd for a ${label}`, true);
    }

    await page.goto(
      `${base}?${new URLSearchParams({ action, chatFolder: "/pr-fixture-other" })}`,
    );
    await button.click();
    await expect(
      page.getByText("Open or start a chat in this workspace first.", {
        exact: true,
      }),
    ).toBeVisible();
    expect(await requests("AGENT_NEW_SESSION")).toHaveLength(0);
    expect(await requests("AGENT_PROMPT")).toHaveLength(0);
    check(`${action} refuses a sibling with the same path prefix`, true);
  }

  const createButton = () => page.getByRole("button", { name: /Create PR$/ });
  const composer = () => page.locator('[data-slot="prompt-input"]:visible').locator("..").locator('[contenteditable="true"]');
  const draft = "Draft for the PR description";
  await page.goto(`${base}?composer=1&holdAdmission=1`);
  await composer().fill(draft);
  await createButton().click();
  await expect.poll(() => requests("AGENT_NEW_SESSION")).toHaveLength(1);
  await expect(composer()).toHaveText(draft);
  await page.evaluate(() => window.prActionsFixture.releaseAdmission());
  await expect(page.locator("[data-user-bubble]")).toHaveText(["Create a PR", draft]);
  await expect(composer()).toHaveText("");
  const [forwarded] = await requests("AGENT_PROMPT");
  expect(await requests("AGENT_PROMPT")).toHaveLength(1);
  expect(forwarded.prompt[0].text).toContain(draft);
  check("Create PR forwards one prompt and shows the draft in its own bubble", true);

  await page.goto(`${base}?composer=1&holdAdmission=1`);
  await composer().fill(draft);
  await createButton().click();
  await expect.poll(() => requests("AGENT_NEW_SESSION")).toHaveLength(1);
  await composer().fill("");
  await page.evaluate(() => window.prActionsFixture.releaseAdmission());
  await expect(page.locator("[data-user-bubble]")).toHaveText(["Create a PR"]);
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
  const [plain] = await requests("AGENT_PROMPT");
  expect(plain.prompt[0].text).not.toContain(draft);
  check("Clearing the live composer during admission sends only the PR action", true);

  const raceDraft = "Draft held during send preparation";
  const frameHint = page.locator("[data-composer-design-pill]");
  const waitForFrameRead = () => expect.poll(() => page.evaluate(() => window.prActionsFixture.requests
    .filter(request => request.op === "design.context.inspect").length)).toBe(1);
  const includesDesignFile = (prompt, filename) => prompt.some(block => block.text?.includes(filename));
  for (const [label, query, mounted, empty] of [
    ["Personal Local draft", "&composer=1", true, false],
    ["organization Local PR action with empty editor", "&composer=1&organization=1&emptyEditor=1", true, true],
    ["parked organization Local draft", "&organization=1", false, false],
  ]) {
    await page.goto(`${base}?draftRace=frame${query}`);
    if (mounted) {
      await expect(composer()).toHaveText(empty ? "" : raceDraft);
      await expect(frameHint).toHaveText("Frame");
    }
    await createButton().click();
    if (mounted) {
      await waitForFrameRead();
      expect(await requests("AGENT_PROMPT")).toHaveLength(0);
      await expect(composer()).toHaveText(empty ? "" : raceDraft);
    }
    await page.evaluate(() => window.prActionsFixture.releaseDraftPreparation());
    await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
    const [designPr] = await requests("AGENT_PROMPT");
    expect(designPr.bubble?.autoAction).toBe("create-pr");
    if (empty) expect(designPr.prompt[0].text).not.toContain(raceDraft);
    else expect(designPr.prompt[0].text).toContain(raceDraft);
    expect(includesDesignFile(designPr.prompt, "design-frame.html.md")).toBe(mounted);
    expect(includesDesignFile(designPr.prompt, "design-frame.html.png")).toBe(false);
    await expect.poll(() => page.evaluate(() => window.prActionsFixture.hasParkedDraft())).toBe(false);
    if (mounted) {
      await expect(composer()).toHaveText("");
      await expect(frameHint).toBeVisible();
    }
    check(`Create PR uses the visible Design selection for the ${label}`, true);
  }

  await page.goto(`${base}?composer=1&draftRace=frame&organization=1`);
  await expect(composer()).toHaveText(raceDraft);
  await expect(frameHint).toBeVisible();
  await page.getByRole("button", { name: "More PR options" }).click();
  await page.getByRole("menuitem", { name: "Create draft PR", exact: true }).click();
  await waitForFrameRead();
  await page.evaluate(() => window.prActionsFixture.hideDesignCanvas());
  await expect(frameHint).toHaveCount(0);
  await page.evaluate(() => window.prActionsFixture.releaseDraftPreparation());
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
  const [draftDesignPr] = await requests("AGENT_PROMPT");
  expect(draftDesignPr.bubble?.autoAction).toBe("create-draft-pr");
  expect(draftDesignPr.prompt[0].text).toContain(raceDraft);
  expect(includesDesignFile(draftDesignPr.prompt, "design-frame.html.md")).toBe(true);
  await expect(composer()).toHaveText("");
  check("Create draft PR freezes the visible selection before the Design tab closes", true);

  await page.goto(`${base}?composer=1&draftRace=frame`);
  await expect(frameHint).toBeVisible();
  await createButton().click();
  await waitForFrameRead();
  await composer().fill("Keep this newer draft");
  await page.evaluate(() => window.prActionsFixture.releaseDraftPreparation());
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
  const [supersededFramePr] = await requests("AGENT_PROMPT");
  expect(supersededFramePr.prompt[0].text).not.toContain(raceDraft);
  expect(includesDesignFile(supersededFramePr.prompt, "design-frame.html")).toBe(false);
  await expect(composer()).toHaveText("Keep this newer draft");
  check("Editing the draft during frame preparation sends only the PR action and preserves newer text", true);

  const draftForwards = {};
  for (const draftRace of ["frame", "image"]) {
    await page.goto(`${base}?composer=1&draftRace=${draftRace}`);
    await createButton().waitFor();
    await page.evaluate(() => window.prActionsFixture.prepareSession());
    await expect(composer()).toContainText(raceDraft);
    const waitForPreparation = (op) => expect.poll(() => page.evaluate(
      (op) => window.prActionsFixture.requests.some(request => request.op === op),
      op,
    )).toBe(true);
    if (draftRace === "frame") {
      await composer().press("Enter");
      await waitForPreparation("design.context.inspect");
      await createButton().click();
      await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
    } else {
      await createButton().click();
      await waitForPreparation("attachment.write");
      await composer().press("Enter");
      await expect(page.getByRole("button", { name: "Submitting", exact: true })).toBeDisabled();
    }
    await page.evaluate(() => window.prActionsFixture.releaseDraftPreparation());
    await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(2);
    const prompts = await requests("AGENT_PROMPT");
    const action = prompts.find(prompt => prompt.bubble?.autoAction === "create-pr");
    expect(action?.prompt[0].text).toContain("The user requested a PR.");
    const normal = prompts.find(prompt => !prompt.bubble?.autoAction);
    expect(normal?.prompt[0].text).toContain(raceDraft);
    draftForwards[draftRace] = action.prompt.some(block => block.text?.includes(raceDraft));
  }
  expect(draftForwards).toEqual({ frame: false, image: false });
  check("Enter before Create PR sends the draft once during Design frame capture", true);
  check("Create PR before Enter sends the draft once during image encoding", true);

  await page.goto(`${base}?holdAccess=1`);
  await createButton().click();
  await page.evaluate(() => window.prActionsFixture.selectOtherChat());
  await page.evaluate(() => window.prActionsFixture.releaseAccess());
  await expect.poll(() => requests("AGENT_PROMPT")).toHaveLength(1);
  expect(await requests("AGENT_NEW_SESSION")).toMatchObject([
    { chatId: "chat-a", cwd: "/pr-fixture" },
  ]);
  check(
    "PR preflight keeps the click's chat when another workspace becomes active",
    true,
  );

  await page.goto(`${base}?history=1&action=resolve`);
  await page.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(page.locator('[data-auto-action="resolve"]')).toBeVisible();
  await expect(page.getByText("Previous work", { exact: true })).toBeVisible();
  expect(await requests("AGENT_LOAD_SESSION")).toMatchObject([
    { chatId: "chat-a", agentId: "codex" },
  ]);
  expect(await requests("AGENT_NEW_SESSION")).toHaveLength(0);
  expect(await requests("AGENT_PROMPT")).toHaveLength(1);
  check("Resolve restores the existing conversation before sending", true);

  await page.goto(`${base}?holdAdmission=1`);
  await createButton().click();
  await expect.poll(() => requests("AGENT_NEW_SESSION")).toHaveLength(1);
  await expect(createButton()).toBeDisabled();
  await page.evaluate(() => window.prActionsFixture.archiveChat());
  await page.evaluate(() => window.prActionsFixture.releaseAdmission());
  await expect(
    page.getByText("Couldn't send to agent", { exact: true }),
  ).toBeVisible();
  await expect(createButton()).toBeEnabled();
  expect(await requests("AGENT_PROMPT")).toHaveLength(0);
  check(
    "Archiving the destination during admission cancels the PR send and releases the button",
    true,
  );

  await page.goto(`${base}?failAdmission=1`);
  await createButton().click();
  await expect(
    page.getByText("Couldn't send to agent", { exact: true }),
  ).toBeVisible();
  await expect(createButton()).toBeEnabled();
  expect(await requests("AGENT_PROMPT")).toHaveLength(0);
  check(
    "Session startup failure is visible and the PR action can be retried",
    true,
  );

  for (const invalid of ["terminal", "disconnected", "wrong-workspace"]) {
    await page.goto(`${base}?${invalid === "terminal" ? "terminal=1" : ""}`);
    if (invalid === "disconnected")
      await page.evaluate(() => window.prActionsFixture.disconnect());
    if (invalid === "wrong-workspace")
      await page.evaluate(() => window.prActionsFixture.selectOtherChat());
    await createButton().click();
    await expect(
      page.getByText("Couldn't send to agent", { exact: true }),
    ).toBeVisible();
    await expect(createButton()).toBeEnabled();
    expect(await requests("AGENT_NEW_SESSION")).toHaveLength(0);
    expect(await requests("AGENT_PROMPT")).toHaveLength(0);
    check(
      `PR send explains a ${invalid} destination without dropping or misrouting a prompt`,
      true,
    );
  }
}
