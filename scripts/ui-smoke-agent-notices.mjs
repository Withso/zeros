import { expect } from "@playwright/test";

export async function runAgentNoticesSmoke({ page, check }) {
  const fixture = page.locator("#agent-notice-fixture");
  const card = fixture.locator("[data-turn-failure-card]").first();
  const retry = card.getByRole("button", { name: "Retry", exact: true });
  const freshRetry = card.getByRole("button", { name: "Retry in new chat" });
  await expect(card.getByText(/You've hit your usage limit/)).toBeVisible();
  await expect(retry).toBeVisible();
  await expect(freshRetry).toBeVisible();
  await expect(card.getByRole("link")).toHaveAttribute(
    "href",
    "https://example.com/usage",
  );
  await expect(fixture.locator("[data-agent-notice]")).toHaveCount(4);
  const verification = fixture.locator("[data-provider-notice]");
  await expect(verification).toHaveCount(1);
  await expect(verification).toHaveText("Verifying response…");
  await expect(verification.locator("[data-agent-notice]")).toHaveCount(0);
  await expect(fixture.getByText(/Configured service tier ultrafast/)).toHaveCount(0);
  const geometry = await fixture
    .locator("[data-agent-notice]")
    .evaluateAll((notices) =>
      notices.every((notice) => {
        const style = getComputedStyle(notice);
        const text = getComputedStyle(notice.firstElementChild);
        const buttons = [...notice.querySelectorAll("button")];
        const actions = buttons.map(
          (button) => button.parentElement === notice ? button : button.parentElement,
        );
        // The hover wash gets 6px side padding while the first label stays
        // aligned with the message text.
        const textLeft = notice.firstElementChild.getBoundingClientRect().left;
        const firstLabelLeft = buttons[0]
          ? buttons[0].getBoundingClientRect().left + parseFloat(getComputedStyle(buttons[0]).paddingLeft)
          : textLeft;
        return (
          !/mono/i.test(text.fontFamily) &&
          style.borderRadius === "12px" &&
          style.padding === "8px 12px" &&
          actions.every((action) => getComputedStyle(action).marginTop === "4px") &&
          buttons.every((button) => {
            const { paddingLeft, paddingRight } = getComputedStyle(button);
            return paddingLeft === "6px" && paddingRight === "6px";
          }) &&
          Math.abs(firstLabelLeft - textLeft) < 0.5
        );
      }),
    );
  check(
    "Notices match the sent message's sans text, 12px corners and 8px/12px padding with padded actions 4px below, aligned to the text",
    geometry,
  );
  const spacing = await page.evaluate(() => {
    const margin = (element) => getComputedStyle(element).margin;
    const notices = document.querySelector("#agent-notice-fixture");
    return {
      lane: margin(
        document.querySelector("#failed-turn-transcript [data-turn-failure-card]"),
      ),
      firstInLane: margin(notices.querySelector("[data-turn-failure-card]")),
      gapManaged: [
        ...notices.querySelectorAll("[data-agent-notice]:not([data-turn-failure-card])"),
      ].map(margin),
    };
  });
  check(
    "Failure cards keep 8px margins in the gapless turn lane, without one above as its first child; other notices rely on container gaps",
    spacing.lane === "8px 0px" &&
      spacing.firstInLane === "0px 0px 8px" &&
      spacing.gapManaged.length === 1 &&
      spacing.gapManaged.every((value) => value === "0px"),
    JSON.stringify(spacing),
  );
  const originalTheme = await page.locator("html").getAttribute("data-theme");
  const originalViewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 420, height: 800 });
    for (const theme of ["dark", "light"]) {
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme,
      );
      const readable = await fixture
        .locator("[data-agent-notice]")
        .evaluateAll((notices) =>
          notices.every((notice) => {
            const probe = document.createElement("span");
            probe.style.backgroundColor = "var(--accent-bg)";
            probe.style.color = "var(--fg1)";
            notice.appendChild(probe);
            const expected = getComputedStyle(probe);
            const actual = getComputedStyle(notice);
            const matches =
              actual.backgroundColor === expected.backgroundColor &&
              actual.color === expected.color;
            probe.remove();
            return matches && notice.scrollWidth <= notice.clientWidth;
          }),
        );
      check(
        `Blocking failures and sign-in notices use blue without overflow in ${theme} mode`,
        readable,
      );
      const quietStatus = await verification.evaluate((element) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--fg2)";
        element.appendChild(probe);
        const expectedColor = getComputedStyle(probe).color;
        probe.remove();
        const actual = getComputedStyle(element);
        return actual.color === expectedColor &&
          actual.backgroundColor === "rgba(0, 0, 0, 0)" &&
          actual.paddingLeft === "0px" && actual.paddingRight === "0px" &&
          element.scrollWidth <= element.clientWidth;
      });
      check(`Nonblocking provider notices stay plain, readable status in ${theme} mode`, quietStatus);
      const hover = await card.evaluate((element) => {
        const probe = document.createElement("span");
        element.appendChild(probe);
        probe.style.color = "var(--agent-notice-action-hover)";
        const popped = getComputedStyle(probe).color;
        probe.style.color = "var(--accent-on-bg)";
        const rest = getComputedStyle(probe).color;
        probe.remove();
        const luma = (color) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 1;
          const context = canvas.getContext("2d");
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        return { popped, rest, lift: luma(popped) - luma(rest) };
      });
      await retry.hover();
      await expect(retry).toHaveCSS("color", hover.popped);
      await expect(retry.locator("svg")).toHaveCSS("color", hover.popped);
      await expect(retry).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      // "Pop" means more contrast: lighter on dark, deeper on Light.
      check(
        `Notice actions pop their label and icon on hover without a fill in ${theme} mode`,
        theme === "dark" ? hover.lift > 0 : hover.lift < 0,
        JSON.stringify(hover),
      );
      await page.mouse.move(0, 0);
    }
  } finally {
    await page.evaluate((value) => {
      if (value === null)
        document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", value);
    }, originalTheme);
    if (originalViewport) await page.setViewportSize(originalViewport);
  }

  // Keyboard intent warms the source context, and activation stays explicit.
  await freshRetry.focus();
  await expect(fixture.locator("#agent-notice-actions")).toContainText(
    '"warmups":1',
  );
  await freshRetry.press("Enter");
  await expect(fixture.locator("#agent-notice-actions")).toContainText(
    '"freshRetries":1',
  );
  await retry.click();
  await expect(fixture.locator("#agent-notice-actions")).toContainText(
    '"retries":1',
  );
  await expect(card.getByRole("alert")).toContainText("Retry failed.");
  await expect(card.getByRole("alert").getByRole("link")).toHaveAttribute(
    "href",
    "https://example.com/support",
  );
  await expect(retry).toBeEnabled();
  await expect(freshRetry).toBeEnabled();
  const auth = fixture.locator("[data-authentication-notice]");
  await expect(auth.getByRole("button")).toHaveCount(1);
  await auth.getByRole("button", { name: "Sign in" }).click();
  await expect(fixture.locator("#agent-notice-actions")).toContainText(
    '"signIns":1',
  );
  check(
    "Usage-limit recovery supports both retry destinations, keyboard intent and visible retry failures",
    true,
  );
  for (const kind of ["verification-required", "cloud-credentials-unavailable"]) {
    const setup = fixture.locator(`[data-setup-failure="${kind}"]`);
    const action = setup.getByRole("button", { name: "Retry", exact: true });
    await expect(setup.getByRole("button")).toHaveCount(1);
    await expect(action).toBeVisible();
    await action.focus();
    await action.press("Enter");
    await expect(action).toBeEnabled();
  }
  await expect(fixture.locator("#agent-notice-actions")).toContainText('"setupRetries":2');
  await expect(fixture.locator('[data-setup-failure="verification-required"]').getByRole("link")).toHaveAttribute("href", "https://example.com/verify");
  await expect(fixture.locator("#agent-notice-actions")).toContainText('"freshRetries":1');
  await expect(fixture.locator("#agent-notice-actions")).toContainText('"signIns":1');
  check("Verification and cloud credential cards preserve provider links and offer only explicit same-chat retry", true);

  for (const provider of ["Claude", "Codex", "Cursor"]) {
    const transcript = page.locator(`[data-failure-provider="${provider}"]`);
    await expect(transcript.getByText(`${provider}: Selected model is at capacity.`, { exact: true })).toHaveCount(1);
    await expect(transcript.locator(".zeros-working-feed [data-agent-notice]")).toHaveCount(0);
    await expect(transcript.locator("[data-turn-failure-card]")).toHaveCount(0);
    await transcript.getByRole("button", { name: `Settle ${provider} turn` }).click();
    for (const reloaded of [false, true]) {
      if (reloaded) await transcript.getByRole("button", { name: `Reload ${provider} history` }).click();
      const failure = transcript.locator("[data-turn-failure-card]");
      await expect(failure).toBeVisible();
      await expect(failure.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
      await expect(failure.getByRole("button", { name: "Retry in new chat" })).toBeEnabled();
      // One call is a row, not a group.
      await expect(transcript.locator("[data-working-group]")).toHaveCount(0);
      await expect(transcript.getByText("Selected model is at capacity.", { exact: true })).toHaveCount(1);
      await expect(transcript.getByText(`${provider}: Selected model is at capacity.`, { exact: true })).toHaveCount(0);
      await expect(transcript.locator(".zeros-working-feed [data-agent-notice]")).toHaveCount(0);
      const verify = transcript.getByRole("button", { name: /pnpm verify/ });
      if (await verify.getAttribute("aria-expanded") === "false") await verify.click();
      await expect(verify).toHaveAttribute("aria-expanded", "true");
      await expect(transcript.getByText("Verification failed", { exact: true })).toBeVisible();
    }
  }
  check("Claude, Codex and Cursor keep one failure card outside expanded activity after settlement and reload, retaining failed tool details", true);

  const binaryCard = page.locator("#custom-binary-failure [data-turn-failure-card]");
  const binaryNote = binaryCard.getByText(
    "This chat used a custom Claude binary (1.0.10), older than the bundled 1.0.40.",
    { exact: true },
  );
  await expect(binaryNote).toBeVisible();
  await expect(binaryCard.getByRole("button")).toHaveCount(2);
  const binarySettings = binaryCard.getByRole("button", { name: "Open Claude settings" });
  await binarySettings.focus();
  await binarySettings.press("Enter");
  await expect(page.locator("#custom-binary-settings")).toHaveText("claude");
  const quietBinary = await binaryNote.evaluate((element) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--fg2)";
    element.appendChild(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    const card = element.closest("[data-turn-failure-card]");
    return getComputedStyle(element).color === expected && card.scrollWidth <= card.clientWidth;
  });
  check("An older custom binary adds one quiet line and a keyboard-reachable provider Settings action", quietBinary);

  for (const [provider, company, statusPage] of [
    ["claude", "Claude", "https://status.claude.com"],
    ["codex", "OpenAI", "https://status.openai.com"],
    ["cursor", "Cursor", "https://status.cursor.com"],
  ]) {
    for (const place of ["local", "cloud"]) {
      const outage = page.locator(`[data-outage="${place}-${provider}"] [data-turn-failure-card]`);
      const link = outage.getByRole("link");
      // Claude's own words in Local already hold its link.
      await expect(link).toHaveCount(1);
      await expect(link).toHaveAttribute("href", statusPage);
      await expect(link).toHaveAttribute("target", "_blank");
      if (place === "cloud" || provider !== "claude") {
        await expect(link).toHaveAccessibleName(`Check ${company}’s status`);
        await link.focus();
        await expect(link).toBeFocused();
      }
      await expect(outage.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
      if (place === "cloud") {
        const agent = provider === "codex" ? "Codex" : company;
        await expect(outage.getByText(`${agent} could not be reached or is temporarily unavailable. Try again later.`)).toBeVisible();
      }
    }
  }
  const outageLayout = await page.locator("#provider-outage-failures [data-turn-failure-card]").evaluateAll((cards) =>
    cards.every((card) => {
      const action = [...card.querySelectorAll("a")].find((link) => link.textContent.startsWith("Check "));
      const retry = card.querySelector("button");
      return card.scrollWidth <= card.clientWidth &&
        (!action || (getComputedStyle(action).color === getComputedStyle(retry).color &&
          Math.abs(action.getBoundingClientRect().top - retry.getBoundingClientRect().top) < 1));
    }));
  check("An agent that is down names its company and has one status page link beside Retry, in Local and Cloud", outageLayout);

  for (const place of ["local", "cloud"]) {
    const limited = page.locator(`[data-usage-limit="${place}"] [data-turn-failure-card]`);
    const resume = limited.getByRole("button", { name: /^Resume at / });
    await expect(resume).toBeVisible();
    await expect(limited.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
    await resume.focus();
    await page.keyboard.press("Enter");
    await expect(limited.getByText(/^Resumes at .+\. Keep Zeros open\.$/)).toBeVisible();
    await expect(limited.getByRole("button")).toHaveText(["Cancel"]);
    await limited.getByRole("button", { name: "Cancel" }).click();
    await expect(resume).toBeVisible();
  }
  check("A chat stopped at a usage limit offers Resume at the reset instead of Retry, then only Cancel, in Local and Cloud",
    await page.locator("#usage-limit-sent").textContent() === "" &&
    await page.locator("#usage-limit-failures [data-turn-failure-card]").evaluateAll((cards) => cards.every((card) => card.scrollWidth <= card.clientWidth)));
}
