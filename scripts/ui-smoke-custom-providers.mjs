import { expect } from "@playwright/test";

export async function runCustomProvidersSmoke({ page, harnessBase, check }) {
  const open = async (query) =>
    page.goto(
      `${harnessBase}/harness-codex-runtime-ui.html?providers=${query}`,
    );
  for (const theme of ["dark", "light"]) {
    await open(`codex&theme=${theme}`);
    const section = page.getByRole("region", { name: "Custom providers" });
    const add = section.getByRole("button", { name: "Add provider" });
    await add.click();
    const sheet = page.locator('[data-slot="sheet-content"]');
    await expect(sheet.getByRole("button", { name: "Back" })).toHaveCount(0);
    const options = sheet.getByRole("button", {
      name: /Custom gateway|Amazon Bedrock|Vertex AI/,
    });
    await expect(options).toHaveCount(4);
    const widths = await options.evaluateAll((rows) =>
      rows.map((row) => Math.round(row.getBoundingClientRect().width)),
    );
    expect(new Set(widths).size).toBe(1);
    expect(widths[0]).toBeGreaterThan((await sheet.boundingBox()).width - 40);
    for (const [label, field] of [
      ["Amazon Bedrock (Mantle)", "AWS region"],
      ["Amazon Bedrock Runtime", "AWS region"],
      ["Google Cloud Vertex AI", "Project ID"],
    ]) {
      await sheet.getByRole("button", { name: label, exact: false }).click();
      await expect(sheet.getByLabel(field)).toBeVisible();
      await sheet
        .locator('[data-slot="sheet-header"]')
        .getByRole("button", { name: "Back" })
        .click();
      await expect(
        sheet.getByRole("button", { name: label, exact: false }),
      ).toBeFocused();
    }
    await sheet.getByRole("button", { name: /Custom gateway/ }).click();
    await sheet.getByLabel("Name", { exact: true }).fill("Design gateway");
    await sheet.getByLabel("Base URL").fill("https://design.example/v1");
    const footer = sheet.locator('[data-slot="sheet-footer"]');
    await expect(footer.getByRole("button", { name: "Cancel" })).toBeVisible();
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: viewport.width, height: 285 });
    try {
      await sheet.getByLabel("Default for new chats").scrollIntoViewIfNeeded();
      const footerBox = await footer.boundingBox();
      const sheetBox = await sheet.boundingBox();
      expect(
        Math.abs(footerBox.y + footerBox.height - sheetBox.y - sheetBox.height),
      ).toBeLessThan(2);
    } finally {
      await page.setViewportSize(viewport);
    }
    const variable = sheet.getByLabel("Environment variable", { exact: true });
    await variable.fill("sk-fixture-rejected");
    await expect(
      sheet.getByRole("button", { name: "Save provider" }),
    ).toBeDisabled();
    await variable.fill("DESIGN_GATEWAY_KEY");
    await sheet.getByRole("button", { name: "Save provider" }).click();
    await expect(section.getByText("Design gateway")).toBeVisible();
    await section
      .getByRole("button", { name: "Actions for Design gateway" })
      .click();
    await page.getByRole("menuitem", { name: "Set as default" }).click();
    await expect(section.getByText("Default for new chats")).toBeVisible();
    await open(`codex&populated&theme=${theme}`);
    await section
      .getByRole("button", { name: "Actions for Research gateway" })
      .click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const startDevice = sheet.getByRole("button", { name: "Start device sign-in" });
    await expect(startDevice).toHaveAttribute("type", "button");
    await startDevice.click();
    await expect(sheet.getByText("ZERO-CODE")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Back" })).toHaveCount(0);
    await expect(
      sheet.getByRole("button", { name: "Copy code" }),
    ).toBeVisible();
    await expect(
      sheet.getByRole("button", { name: "Open verification page" }),
    ).toBeVisible();
    await expect(sheet.getByRole("status")).toHaveAttribute(
      "aria-live",
      "polite",
    );
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await expect(sheet.getByText("ZERO-CODE")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(
      section.getByRole("button", { name: "Actions for Research gateway" }),
    ).toBeFocused();
    await section
      .getByRole("button", { name: "Actions for Amazon Bedrock" })
      .click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await expect(
      section.getByText("Amazon Bedrock", { exact: true }),
    ).toHaveCount(0);
    await open(`claude&theme=${theme}`);
    await expect(
      section.getByText(
        "Connect Amazon Bedrock or Google Cloud Vertex AI with credentials from this computer.",
      ),
    ).toBeVisible();
    await add.click();
    await expect(
      sheet.getByRole("button", { name: /gateway|Runtime/ }),
    ).toHaveCount(0);
    await sheet.getByRole("button", { name: /Vertex AI/ }).click();
    await expect(sheet.getByLabel("Project ID")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Copy command" })).toBeVisible();
    await sheet
      .locator('[data-slot="sheet-header"]')
      .getByRole("button", { name: "Back" })
      .click();
    await sheet.getByRole("button", { name: /Amazon Bedrock/ }).click();
    await expect(
      sheet.getByLabel("AWS profile", { exact: false }),
    ).toBeVisible();
    await expect(
      footer.getByRole("button", { name: "Save provider" }),
    ).toBeVisible();
    await footer.getByRole("button", { name: "Cancel" }).click();
    await expect(add).toBeFocused();
    await open("codex&older");
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(section).toHaveCount(0);
    await open("codex&cloud");
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(section).toHaveCount(0);
    check(
      `Provider forms, host and capability gating, default, device cancellation and keyboard return in ${theme}`,
      true,
    );
  }
}
