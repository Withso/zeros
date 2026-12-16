import { expect } from "@playwright/test";
import { runCloudRepositorySetupSmoke } from "./ui-smoke-cloud-repository-setup.mjs";

export async function runCloudEnvironmentSmoke({ page, check }) {
  const records = new Map(), writes = [], origin = new URL(page.url()).origin;
  const canary = "synthetic-browser-environment-canary";
  const multiline = `${canary}\n\n synthetic last line \n`;
  const pastedFile = "synthetic first line\r\n\r\n synthetic last line \r\n";
  const uploadedReplacement = "VALUE=synthetic replacement\r\n";
  const pastedVariable = "synthetic first line\r\nsynthetic second line";
  const editedVariable = "synthetic first line\n\r\nsynthetic second line";
  const endpoint = "https://api.example.test/v1/cloud-v2/organizations/*/environment/*";
  const handle = async route => {
    const request = route.request(), parts = new URL(request.url()).pathname.split("/"), repositoryId = parts.at(-1), organization = parts.at(-3);
    const key = `${organization}:${repositoryId}`;
    let row = records.get(key) ?? { repositoryId, revision: 0, versionId: null, updatedAt: null, variables: [], files: [] };
    if (request.method() === "PATCH") {
      const input = request.postDataJSON();
      if (input.expectedRevision !== row.revision) return route.fulfill({ status: 409, json: { error: { code: "cloud_environment_changed", message: "Changed elsewhere" } } });
      const variables = new Map(row.variables.map(item => [item.name, item])), files = new Map(row.files.map(item => [item.path, item]));
      for (const [name, value] of Object.entries(input.variables ?? {})) value === null ? variables.delete(name) : variables.set(name, { name, bytes: Buffer.byteLength(value) });
      for (const file of input.files ?? []) file.content === null ? files.delete(file.path) : files.set(file.path, { path: file.path, bytes: Buffer.byteLength(file.content) });
      row = { ...row, revision: row.revision + 1, variables: input.clear ? [] : [...variables.values()], files: input.clear ? [] : [...files.values()],
        versionId: input.clear ? null : "44444444-4444-4444-8444-444444444444", updatedAt: "2026-01-01T00:00:00Z" };
      records.set(key, row); writes.push({ key, names: Object.keys(input.variables ?? {}), paths: (input.files ?? []).map(file => file.path), clear: !!input.clear,
        preservedMultiline: input.variables?.APP_BROWSER === multiline,
        preservedEditedVariable: input.variables?.APP_BROWSER === editedVariable,
        preservedPastedFile: input.files?.some(file => file.content === pastedFile) === true,
        preservedUploadedReplacement: input.files?.some(file => file.content === uploadedReplacement) === true });
    }
    await route.fulfill({ json: { environment: row } });
  };
  await page.route(endpoint, handle);
  try {
    await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-cloud-environment.html`);
    await expect(page.getByRole("heading", { name: "Cloud environment", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
    const fieldColors = [];
    for (const theme of ["dark", "light"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await page.getByLabel("Variable name", { exact: true }).fill("APP_BROWSER");
      const value = page.getByLabel("New value", { exact: true });
      await value.fill(multiline);
      expect(await value.evaluate(element => !element.dispatchEvent(new DragEvent("dragstart", {
        bubbles: true, cancelable: true, dataTransfer: new DataTransfer(),
      })))).toBe(true);
      expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(canary);
      const fieldStyle = () => value.evaluate(element => {
        const style = getComputedStyle(element);
        const probe = document.createElement("span");
        probe.style.color = "var(--fg1)";
        element.parentElement.append(probe);
        const token = getComputedStyle(probe).color;
        probe.remove();
        return { masking: style.webkitTextSecurity, color: style.color, token };
      });
      await expect.poll(async () => {
        const { color, token } = await fieldStyle();
        return color === token;
      }).toBe(true);
      const { masking, color } = await fieldStyle();
      fieldColors.push(color);
      await page.getByRole("button", { name: "Save variable", exact: true }).click();
      await expect(page.getByRole("button", { name: "Replace APP_BROWSER", exact: true })).toBeVisible();
      expect(writes.at(-1)?.preservedMultiline).toBe(true);
      expect(masking).toBe("disc");
      await expect(value).toHaveValue("");
      expect(await page.locator("body").textContent()).not.toContain(canary);
      expect(await page.locator("body").evaluate(element => element.outerHTML)).not.toContain(canary);
      expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(canary);
      await value.evaluate((element, content) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", content);
        element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
      }, pastedFile);
      await expect(page.getByText("4 lines · stays hidden after saving", { exact: true })).toBeVisible();
      const path = page.getByLabel("Destination path", { exact: true });
      const destination = theme === "dark" ? "config/.env.local" : "config/.env.light";
      await page.getByRole("button", { name: "Save as env file", exact: true }).click();
      await expect(path).toBeFocused();
      await expect(path).toHaveValue(theme === "dark" ? ".env.local" : "config/.env.local");
      if (theme === "light") {
        const previousWrites = writes.length;
        await expect(page.getByText("A saved environment file already uses this path.", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Save file", exact: true }).click();
        const confirm = page.getByRole("dialog", { name: "Replace saved environment file?" });
        await expect(confirm).toBeVisible();
        expect(writes.length).toBe(previousWrites);
        await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      }
      await path.fill(destination);
      await page.getByRole("button", { name: "Save file", exact: true }).click();
      await expect(page.getByRole("button", { name: `Remove ${destination}`, exact: true })).toBeVisible();
      await expect.poll(() => writes.at(-1)?.preservedPastedFile).toBe(true);
      await expect(value).toHaveValue("");
      expect(await page.locator("body").textContent()).not.toContain("synthetic first line");
      expect(await page.locator("body").evaluate(element => element.outerHTML)).not.toContain("synthetic first line");
      expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("synthetic first line");
      await page.getByRole("button", { name: "Clear cloud defaults", exact: true }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByRole("button", { name: "Replace APP_BROWSER", exact: true })).toBeVisible();
      check(`Cloud environment keeps write-only values, selected files and clear confirmation in ${theme}`, true);
    }
    expect(fieldColors[0]).not.toBe(fieldColors[1]);
    const editedValue = page.getByLabel("New value", { exact: true });
    await page.getByLabel("Variable name", { exact: true }).fill("APP_BROWSER");
    await editedValue.evaluate((element, content) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", content);
      element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
      const beforeLineBreak = content.indexOf("\r");
      element.setSelectionRange(beforeLineBreak, beforeLineBreak);
    }, pastedVariable);
    await editedValue.press("Enter");
    await page.getByRole("button", { name: "Save variable", exact: true }).click();
    await expect.poll(() => writes.at(-1)?.preservedEditedVariable, { timeout: 2000 }).toBe(true);
    await page.getByLabel("New value", { exact: true }).fill(canary);
    await page.getByRole("button", { name: "Hide settings", exact: true }).click();
    await expect(page.getByLabel("New value", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Show settings", exact: true }).click();
    await expect(page.getByLabel("New value", { exact: true })).toHaveValue("");

    const filePath = page.getByLabel("Destination path", { exact: true });
    const fileInput = page.getByLabel("Choose file", { exact: true });
    const saveFile = page.getByRole("button", { name: "Save file", exact: true });
    await filePath.fill("config/.env.local");
    await fileInput.setInputFiles({ name: ".env.local", mimeType: "text/plain", buffer: Buffer.from(uploadedReplacement) });
    const beforeReplace = writes.length;
    await saveFile.click();
    const replacement = page.getByRole("dialog", { name: "Replace saved environment file?" });
    await expect(replacement).toBeVisible();
    expect(writes.length).toBe(beforeReplace);
    await replacement.getByRole("button", { name: "Replace file", exact: true }).click();
    await expect.poll(() => writes.length).toBe(beforeReplace + 1);
    expect(writes.at(-1)?.paths).toEqual(["config/.env.local"]);
    expect(writes.at(-1)?.preservedUploadedReplacement).toBe(true);
    await expect(replacement).toHaveCount(0);
    check("Uploaded environment files require confirmation and replace saved defaults with the exact bytes", true);

    await page.evaluate(() => {
      const original = File.prototype.text;
      File.prototype.text = function () { const file = this; return new Promise(resolve => { window.releaseEnvironmentFile = () => { File.prototype.text = original; void original.call(file).then(resolve); }; }); };
    });
    const before = writes.length;
    await page.getByLabel("Destination path", { exact: true }).fill(".env.local");
    await page.getByLabel("Choose file", { exact: true }).setInputFiles({ name: ".env.local", mimeType: "text/plain", buffer: Buffer.from(`VALUE=${canary}\n`) });
    await page.getByRole("button", { name: "Save file", exact: true }).click();
    await expect.poll(() => page.evaluate(() => typeof window.releaseEnvironmentFile)).toBe("function");
    await page.getByRole("button", { name: "Organization B", exact: true }).click();
    await expect(page.getByRole("button", { name: "Choose cloud repositories" })).toContainText("fixture/second");
    await page.evaluate(() => window.releaseEnvironmentFile());
    await expect(page.getByLabel("New value", { exact: true })).toHaveValue("");
    await page.getByRole("button", { name: "Organization A", exact: true }).click();
    await expect(page.getByRole("button", { name: "Choose cloud repositories" })).toContainText("fixture/first");
    expect(writes.length).toBe(before);
    await expect(page.getByRole("button", { name: "Replace APP_BROWSER", exact: true })).toBeVisible();
    check("Held cloud environment file reads cancel on owner change; A → B → A restores only exact-key metadata", true);

    const bulkValue = page.getByLabel("New value", { exact: true });
    await bulkValue.fill("APP_ONE=synthetic-one\nexport APP_TWO='synthetic two'\n# comment\nAPP_THREE=synthetic-three");
    await expect(page.getByRole("button", { name: "Save variable", exact: true })).toBeDisabled();
    const beforeBulk = writes.length;
    await page.getByRole("button", { name: "Add 3 variables", exact: true }).click();
    await expect.poll(() => writes.length).toBe(beforeBulk + 1);
    expect(writes.at(-1)?.names).toEqual(["APP_ONE", "APP_TWO", "APP_THREE"]);
    await expect(page.getByText("3 variables added", { exact: true })).toBeVisible();
    await expect(bulkValue).toHaveValue("");
    await expect(page.getByRole("button", { name: "Replace APP_TWO", exact: true })).toBeVisible();
    check("Pasted NAME=value lines save as separate variables in one write", true);

    await page.getByRole("button", { name: "Copy from this Mac", exact: true }).click();
    const copyDialog = page.getByRole("dialog", { name: "Copy from this Mac" });
    await expect(copyDialog).toBeVisible();
    await expect(copyDialog.getByRole("checkbox")).toHaveCount(4);
    await expect(copyDialog.getByRole("checkbox", { name: /^APP_API_KEY/ })).toBeChecked();
    await expect(copyDialog.getByRole("checkbox", { name: /^STRIPE_KEY/ })).toBeChecked();
    await expect(copyDialog.getByRole("checkbox", { name: "DATABASE_URL Points to localhost" })).not.toBeChecked();
    await expect(copyDialog.getByRole("checkbox", { name: "OPENAI_API_KEY Reserved in the cloud" })).toBeDisabled();
    const beforeCopy = writes.length;
    await copyDialog.getByRole("button", { name: "Save 2 variables", exact: true }).click();
    await expect(copyDialog).toHaveCount(0);
    expect(writes.length).toBe(beforeCopy + 1);
    expect(writes.at(-1)?.names).toEqual(["APP_API_KEY", "STRIPE_KEY"]);
    await expect(page.getByRole("button", { name: "Replace STRIPE_KEY", exact: true })).toBeVisible();
    check("Copy from this Mac lists Local names with notes and saves the ticked ones in one write", true);

    await page.getByRole("button", { name: "Clear cloud defaults", exact: true }).click();
    await page.getByRole("button", { name: "Clear defaults", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Replace APP_BROWSER", exact: true })).toHaveCount(0);
    const count = writes.length;
    await page.getByRole("tab", { name: "Local", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Cloud environment", exact: true })).toHaveCount(0);
    expect(writes.length).toBe(count);
    check("Clearing defaults changes future pins only; switching to Local never uploads its vault", true);
  } finally { await page.unroute(endpoint, handle); }
  await runCloudRepositorySetupSmoke({ page, check });
}
