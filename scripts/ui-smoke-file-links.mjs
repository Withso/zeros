import { expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

/** Linking files between two Cloud workspaces: from a file's menu to the
 * workspace's details, over a Zeros that keeps the links in this script. */
export async function runFileLinksSmoke({ page, harnessBase, check }) {
  const base = `${new URL(harnessBase).origin}/apps/desktop/src/renderer/harnesses/harness-file-links.html`;
  const shots = process.env.ZEROS_SMOKE_SHOTS;
  if (shots) await mkdir(shots, { recursive: true });
  let links = [], refusal = null, sent = [];
  const endpoint = "https://api.example.test/v1/cloud-v2/file-links**";
  const handle = async route => {
    const request = route.request(), method = request.method(), [, id, action] = /file-links(?:\/([^/?]+))?(?:\/(\w+))?/.exec(request.url());
    if (method === "GET") return route.fulfill({ json: { links } });
    const body = request.postDataJSON() ?? {};
    sent.push([method, action ?? null, body]);
    if (refusal) return route.fulfill({ status: 409, json: { error: { code: refusal, message: "refused" } } });
    if (method === "DELETE") { links = links.filter(link => link.id !== id); return route.fulfill({ status: 204 }); }
    const link = links.find(link => link.id === id);
    if (action === "paths") {
      link.folders = link.folders.filter(folder => !(body.removeFolders ?? []).includes(folder.path));
      link.files = link.files.filter(file => !(body.remove ?? []).includes(file.path));
      for (const path of body.add ?? []) link.files.push({ path, status: "pending", reason: null });
    } else if (action) Object.assign(link, { state: action === "pause" ? "paused" : "active", stop: null });
    else {
      const made = await page.evaluate(({ source, destination, paths = [], folders = [] }) => ({ ...globalThis.__fileLinksFixture.fileLink(1, 0, 0),
        source: { ...source, repository: null }, destination: { ...destination, repository: null }, lastPassAt: null,
        files: paths.map(path => ({ path, status: "pending", reason: null })), folders: folders.map(path => ({ path, files: 0, pending: 0, reason: null })) }), body);
      links.push(made);
      return route.fulfill({ status: 201, json: made });
    }
    return route.fulfill({ json: link });
  };
  const open = async (theme, workspace = 7) => {
    await page.goto(`${base}?workspace=${workspace}&theme=${theme}`);
    await expect.poll(() => page.evaluate(() => globalThis.document.documentElement.dataset.theme)).toBe(theme);
    await expect(page.getByText("src/api", { exact: true })).toBeVisible();
  };
  const settled = () => page.evaluate(() => Promise.all(globalThis.document.getAnimations().filter(({ effect }) => effect?.getTiming().iterations !== Infinity).map(({ finished }) => finished.catch(() => {}))).then(() => {}));
  const shoot = async name => {
    if (!shots) return;
    await settled();
    await page.screenshot({ path: join(shots, `file-links-${name}.png`), clip: { x: 0, y: 0, width: 760, height: 640 } });
  };
  const make = (...args) => page.evaluate(([number, from, to, change]) => globalThis.__fileLinksFixture.fileLink(number, from, to, change), args);
  const details = async () => {
    await page.getByRole("button", { name: /Cloud workspace/ }).click();
    return page.getByRole("dialog", { name: "Cloud workspace details" });
  };
  await page.route(endpoint, handle);
  try {
    for (const theme of ["dark", "light"]) {
      links = []; sent = []; refusal = null;
      await open(theme);
      await page.getByText(".env", { exact: true }).click({ button: "right" });
      await expect(page.getByRole("menuitem", { name: "Copy relative path" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Link to workspace…" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.getByText("src/api", { exact: true }).click({ button: "right" });
      await expect(page.getByRole("menuitem", { name: "Link to workspace…" })).toBeVisible();
      await shoot(`menu-${theme}`);
      await page.getByRole("menuitem", { name: "Link to workspace…" }).click();
      const dialog = page.getByRole("dialog", { name: "Link src/api" });
      await expect(dialog.getByRole("button", { name: "Link" })).toBeDisabled();
      await shoot(`dialog-empty-${theme}`);
      await dialog.getByRole("combobox", { name: "Workspace" }).click();
      await shoot(`dialog-choice-${theme}`);
      await page.getByRole("option", { name: "w-9 · Fix export" }).click();
      await shoot(`dialog-${theme}`);
      refusal = "file_link_destination_in_use";
      links = [await make(2, 5, 9)];
      await dialog.getByRole("button", { name: "Link" }).click();
      await expect(dialog.getByText("w-9 already gets src/api from w-5.")).toBeVisible();
      await shoot(`dialog-refused-${theme}`);
      refusal = null; links = []; sent = [];
      await dialog.getByRole("button", { name: "Link" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText("Linked to w-9")).toBeVisible();
      expect(sent).toMatchObject([["POST", null, { folders: ["src/api"] }]]);
      // A second one goes to the link they have.
      await page.getByText("src/api/export.ts", { exact: true }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Link to workspace…" }).click();
      const second = page.getByRole("dialog", { name: "Link src/api/export.ts" });
      await expect(second.getByText(/Hidden files/)).toHaveCount(0);
      await second.getByRole("combobox", { name: "Workspace" }).click();
      await page.getByRole("option", { name: "w-9 · Fix export" }).click();
      await second.getByRole("button", { name: "Link" }).click();
      await expect(second).toHaveCount(0);
      expect(sent.at(-1)).toMatchObject(["POST", "paths", { add: ["src/api/export.ts"] }]);
      check(`A folder and a file are linked from their menus, a refusal stays in the dialog, and hidden files have no entry in ${theme}`, true);

      links = [await make(1, 7, 9), await make(2, 7, 12, { folders: [{ path: "src/api", files: 11, pending: 0, reason: null }, { path: "docs", files: 0, pending: 0, reason: "too_many_files" }],
        files: [{ path: "package.json", status: "skipped", reason: "conflict" }, { path: "README.md", status: "confirmed", reason: null }],
        skipped: [{ path: "src/api/routes/export.ts", reason: "conflict" }, { path: "src/api/logo.png", reason: "not_text" }] }),
      await make(3, 5, 7, { state: "stopped", stop: { code: "access_changed", path: null, end: "source" }, folders: [{ path: "docs/guides", files: 2, pending: 0, reason: null }] })];
      await open(theme);
      const popup = await details();
      const section = popup.getByRole("region", { name: "Linked files" });
      await expect(section.getByRole("listitem")).toHaveText(["To w-9 · Fix exportsrc/api · Up to date", "To w-12 · Pricing pagesrc/api and 3 more · 2 files changed in w-12",
        "From w-5 · Docsdocs/guides · Stopped. You no longer have access to w-5."]);
      if (shots) await settled().then(() => popup.screenshot({ path: join(shots, `file-links-section-${theme}.png`) }));
      await section.getByRole("button", { name: "More actions for To w-9 · Fix export" }).click();
      await expect(page.getByRole("menuitem")).toHaveText(["Show files…", "Pause", "Remove"]);
      await shoot(`row-menu-${theme}`);
      await page.getByRole("menuitem", { name: "Pause" }).click();
      await expect(section.getByText("src/api · Paused")).toBeVisible();
      await section.getByRole("button", { name: "More actions for From w-5 · Docs" }).click();
      await page.getByRole("menuitem", { name: "Remove" }).click();
      await expect(section.getByRole("listitem")).toHaveCount(2);
      await expect(page.getByText("Link removed. The files stay.")).toBeVisible();
      await section.getByRole("button", { name: "2 files changed in w-12" }).click();
      const list = page.getByRole("dialog", { name: "Linked files" });
      await expect(list.getByRole("region", { name: "Not copied" }).getByRole("listitem")).toHaveText(["docsMore than 500 files", "package.jsonChanged in w-12",
        "src/api/routes/export.tsChanged in w-12", "src/api/logo.pngNot a text file"]);
      await shoot(`files-${theme}`);
      await list.getByRole("button", { name: "Remove package.json" }).click();
      await expect(list.getByRole("button", { name: "Remove package.json" })).toHaveCount(0);
      expect(sent.at(-1)).toMatchObject(["POST", "paths", { remove: ["package.json"] }]);
      for (const name of ["src/api", "docs"]) await list.getByRole("button", { name: `Remove ${name}`, exact: true }).click();
      await list.getByRole("button", { name: "Remove README.md" }).click();
      // The last one takes the link along, and the details are back.
      await expect(list).toHaveCount(0);
      await expect(section.getByRole("listitem")).toHaveCount(1);
      check(`Links are paused, shown and removed from the workspace's details in ${theme}`, true);
    }
  } finally { await page.unroute(endpoint, handle); }
}
