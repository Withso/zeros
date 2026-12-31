import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WORKSPACE = "22222222-2222-4222-8222-222222222222", ME = "33333333-3333-4333-8333-333333333333";
const CHATS = [["44444444-4444-4444-8444-444444444444", "Read the logs"], ["55555555-5555-4555-8555-555555555555", "Fix the login"]];

const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAIAAADbtmxLAAAAPklEQVR42u3VsQkAIAwAwczpTG4aSGetK9gEUhz8ANd9ZJ1RBRAQEBDQJ2jt2xoQEBAQEFA3yO2BgICAhvQADAd3YoluBF8AAAAASUVORK5CYII=", SHOWN = { attachmentId: "77777777-7777-4777-8777-777777777777", name: "login.png", mimeType: "image/png", size: 119 };

/** The app's real window, started again and again, with a stand-in for main and for a computer that answers when the test says so. */
export async function runRemoteReturnSmoke({ page, check, harnessBase }) {
  const errors = [], dir = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR;
  page.on("pageerror", error => errors.push(error.message));
  if (dir) await mkdir(dir, { recursive: true });
  const shot = name => dir && page.screenshot({ path: `${dir}/remote-return-${name}.png` });
  let allowed = true;
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
  await page.route("https://api.example.test/**", route => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (pathname === "/v1/me") return route.fulfill({ status: 200, headers, json: { user: { id: ME, email: "a@example.test", displayName: "Ada", staffRole: null }, capabilities: { createOrganization: false, ...(allowed && { remoteMachines: true }) }, teams: [],
      organizations: [{ id: ME.replace(/3/g, "6"), slug: "personal", name: "Personal", logo: null, role: "owner", isPersonal: true, isDefault: true, defaultTeamId: null, workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } }] } });
    return route.fulfill({ status: 404, headers, json: {} });
  });
  await page.addInitScript(({ HOST, WORKSPACE, ME, CHATS, PICTURE, SHOWN }) => {
    // How the next start goes: when the computer answers, if ever, and what this device kept of it.
    const plan = JSON.parse(globalThis.localStorage.getItem("test:plan") ?? '{"after":0,"kept":false}'), listeners = new Set();
    let connected = plan.after === 0, state = null, begun = false;
    const hosts = () => [{ hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, carrier: "relay", lastSeen: 1, repositoryLabels: { web: "web" }, connected, state, reconnects: true, savesHistory: true,
      grant: { repositories: { web: ["read", "edit", "run-agent"] } }, pairing: "a".repeat(32), organizationId: null }];
    const say = () => { for (const listener of listeners) listener({ kind: "hosts", enabled: true, hosts: hosts() }); };
    // From the app's first question on: how long the window itself takes to load doesn't count.
    const begin = () => {
      begun = true;
      if (plan.after > 0) setTimeout(() => { connected = true; say(); }, plan.after);
      if (plan.after < 0) setTimeout(() => { state = "unreachable"; say(); }, 1_500);
    };
    const ok = result => ({ ok: true, result }), repository = { repositoryId: "web", name: "web" }, row = { workspaceId: WORKSPACE, branch: "zeros/login", title: "Login page", status: "ready", repository };
    const chats = CHATS.map(([chatId, title], n) => ({ chatId, title, agentId: "codex", updatedAt: n + 1 }));
    const reads = {
      "workspace.list": () => ({ workspaces: [row] }), "workspace.get": () => row, "chats.list": () => ({ chats }),
      "messages.window": ({ chatId }) => ({ chatId, entries: plan.files ? [{ seq: 1, turnId: ME, recordedAt: 1, kind: "user", text: "Why does the button jump?", sender: { accountId: null, controllerId: HOST, operationId: ME, name: null } }, { seq: 2, turnId: ME, recordedAt: 2, kind: "done", stopReason: "end_turn" }] : [], hasOlder: false }),
      ...(plan.files && {
        "chats.attachments": ({ operationIds }) => ({ messages: operationIds.includes(ME) ? [{ operationId: ME, files: [SHOWN] }] : [] }),
        "chats.attachment": ({ attachmentId, offset, maxBytes }) => {
          const letters = attachmentId === SHOWN.attachmentId ? PICTURE : there()[attachmentId]?.base64, bytes = letters === undefined ? null : globalThis.atob(letters);
          return bytes && { attachmentId, digest: "d".repeat(64), size: bytes.length, offset, encoding: "base64", base64: globalThis.btoa(bytes.slice(offset, offset + maxBytes)) };
        },
      }),
      "session.operations": () => ({ operations: [...Object.keys(reads), "chats.upsert", ...(plan.files ? ["chats.attach", "chats.detach"] : [])].map(operation => ({ operation, revision: 1, state: "available" })) }),
      "agents.list": () => ({ checkedAt: 1, agents: [{ provider: "claude", installed: { version: "2.1.0", supported: true }, runtime: { source: "installed", version: "2.1.0", supported: true }, signIn: "signed-in", allowed: true, unavailable: [],
        models: [{ id: "opus", name: "Claude Opus 5.6" }], permissionModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] }] }),
    };
    // The files that came to the computer since.
    const there = () => JSON.parse(globalThis.sessionStorage.getItem("test:there") ?? "{}");
    const operate = ({ operation, params: { attachmentId, name, size, offset, base64 } }) => {
      if (operation !== "chats.attach") return { ok: false, reason: "not-available" };
      if (offset + globalThis.atob(base64).length < size) return ok({ attachmentId, state: "receiving", received: 0 });
      globalThis.sessionStorage.setItem("test:there", JSON.stringify({ ...there(), [attachmentId]: { name, base64 } }));
      return ok({ attachmentId, state: "attached" });
    };
    // The files main keeps of a message box, and brings there. Each is one piece here.
    const held = () => JSON.parse(globalThis.sessionStorage.getItem("test:held") ?? "{}"), hold = files => globalThis.sessionStorage.setItem("test:held", JSON.stringify(files));
    const files = ({ hostId, workspaceId, action }) => {
      const attachmentId = action.attachmentId ?? action.file?.attachmentId, one = held()[attachmentId];
      if (action.do === "begin" && !one) hold({ ...held(), [attachmentId]: { file: action.file } });
      if (action.do === "write") hold({ ...held(), [attachmentId]: { ...one, base64: action.base64 } });
      if (action.do === "finish") {
        operate({ operation: "chats.attach", params: { ...one.file, offset: 0, base64: one.base64 } });
        globalThis.setTimeout(() => { for (const listener of listeners) listener({ kind: "file", hostId, workspaceId, attachmentId }); });
      }
      if (action.do === "remove") { const rest = held(); delete rest[attachmentId]; hold(rest); }
      return ok(action.do === "read" ? { base64: one?.base64 ?? null, size: one?.file.size ?? 0 } : action.do === "begin" || action.do === "have" ? { here: !!one?.base64 } : {});
    };
    // What main keeps sealed.
    const sealed = JSON.parse(globalThis.sessionStorage.getItem("test:sealed") ?? "{}");
    const prompts = ({ chatId, action }) => {
      if (action.do === "draft") return { text: sealed[chatId]?.text ?? null, ...(sealed[chatId]?.files && { files: sealed[chatId].files }) };
      if (action.do !== "keep-draft") return { prompts: [], failed: [], deviceId: WORKSPACE };
      if (action.text || action.files) sealed[chatId] = { text: action.text, files: action.files };
      else delete sealed[chatId];
      globalThis.sessionStorage.setItem("test:sealed", JSON.stringify(sealed));
      return { text: null };
    };
    const scope = { placement: "remote", accountId: ME, owner: "personal", ownerId: ME, projectId: "web", repositoryId: "web", workspaceId: WORKSPACE, chatId: WORKSPACE, hostId: HOST, profileId: WORKSPACE, deviceId: WORKSPACE, grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1" };
    const kept = { list: { chats: [CHATS[1]].map(([chatId, title]) => ({ hostId: HOST, workspaceId: WORKSPACE, chatId, savedAt: 1, workspace: { title: "Login page", branch: "zeros/login", repository }, chat: { title, agentId: "codex", updatedAt: 2 }, github: null, organizationId: null })) },
      workspaces: { hosts: [{ hostId: HOST, organizationId: null, savedAt: 1, workspaces: [{ workspaceId: WORKSPACE, name: "Login page", repository, github: null, updatedAt: 2 }] }] } };
    const commands = {
      remote_hosts_feature: ({ enabled }) => { if (enabled) globalThis.setTimeout(say); return { enabled }; }, remote_hosts_list: () => { if (!begun) begin(); return { enabled: true, hosts: hosts() }; }, remote_hosts_mac_access: () => null,
      remote_hosts_connect: () => ({ ok: connected }), remote_hosts_open_workspace: () => connected ? ok({ scope }) : { ok: false, reason: "not-connected" },
      remote_hosts_read: ({ operation, params }) => {
        if (!connected || !reads[operation]) return { ok: false, reason: connected ? "not-available" : "not-connected" };
        const answer = reads[operation](params);
        return answer ? ok(answer) : { ok: false, reason: "failed" };
      },
      remote_hosts_operate: operate, remote_hosts_files: files,
      remote_hosts_history: ({ do: kind }) => kept[kind] && plan.kept ? ok(kept[kind]) : { ok: false, reason: "not-available" },
      remote_hosts_prompts: asked => ok(prompts(asked)), remote_hosts_pairings: () => ok({ pairings: [], pending: [] }), remote_hosts_resync: () => ok(), remote_hosts_pending: () => ok({ requests: [] }), remote_hosts_uncertain: () => ok({ sends: [], unreadable: 0, pairing: "a" }),
      keychain_get: () => null, app_info: () => ({ runtimeMode: "dev", channel: "dev", version: "0.1.0", platform: "darwin", arch: "arm64" }),
      auth_get_access_token: () => ({ access_token: "synthetic" }), auth_get_session_user: () => ({ sub: "fixture", accountId: ME, sessionId: "s", email: "a@example.test", name: "Ada", provider: "workos" }),
    };
    globalThis.__ZEROS_NATIVE__ = {
      on: (name, listener) => { if (name === "remote-hosts") listeners.add(listener); return () => listeners.delete(listener); },
      invoke: async (name, args = {}) => { if (!commands[name]) throw new Error(`${name} is unavailable`); return globalThis.structuredClone(commands[name](args) ?? null); },
    };
  }, { HOST, WORKSPACE, ME, CHATS, PICTURE, SHOWN });
  const plan = next => page.evaluate(plan => globalThis.localStorage.setItem("test:plan", JSON.stringify(plan)), next);
  const tab = page.locator("[data-title-bar] [role=tab]").first();

  await page.goto(`${harnessBase}/harness-app-window.html`, { timeout: 60_000 });
  await page.getByRole("button", { name: "Open workspace Login page, studio" }).click({ timeout: 30_000 });
  await expect(tab).toHaveText("Login page");
  await page.getByRole("button", { name: "Fix the login" }).click();
  await page.getByText("Read the logs").click();
  await expect(page.getByRole("button", { name: "Read the logs" })).toBeVisible();
  await shot("before");
  await page.waitForTimeout(600);
  const saved = await page.evaluate(() => JSON.stringify({ ...globalThis.localStorage }));
  check("No title and no name of another computer in the plain settings", !/Login page|Read the logs|Fix the login|studio/.test(saved));
  check("Which chat was open is kept", saved.includes(CHATS[0][0]));
  const seen = () => page.evaluate(() => { const tab = globalThis.document.querySelector("[data-title-bar] [role=tab]"), { x, width } = tab.getBoundingClientRect(); return { name: tab.textContent, selected: tab.ariaSelected, x, width, id: tab.dataset.shellTabId }; });
  const shown = await seen(), header = name => page.getByRole("button", { name, exact: true });

  await plan({ after: 5_000, kept: false });
  await page.reload();
  await expect(tab).toHaveText("Connecting…", { timeout: 20_000 });
  await expect(header("Chat")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Connecting…" }).first()).toBeVisible();
  const early = await seen();
  await shot("connecting");
  check("The tab stands at once, in its place and selected, and says that it connects", early.selected === "true" && early.id === shown.id && early.x === shown.x);
  await expect(tab).toHaveText("Login page", { timeout: 20_000 });
  await expect(header("Read the logs")).toBeVisible();
  await shot("answered");
  check("Once the computer answers it is the same chat, and no tab has moved", JSON.stringify({ ...(await seen()), name: "" }) === JSON.stringify({ ...early, name: "" }));

  await plan({ after: -1, kept: true });
  await page.reload();
  await expect(tab).toHaveText("Login page", { timeout: 20_000 });
  await expect(page.getByText("Offline. Connect to see this chat.")).toBeVisible();
  await shot("kept");
  await header("Chat").click();
  await expect(page.getByText("Fix the login")).toBeVisible();
  check("Without an answer the names come from what this device kept", true);
  await page.keyboard.press("Escape");

  await plan({ after: -1, kept: false });
  await page.reload();
  await expect(tab).toHaveText("Offline", { timeout: 20_000 });
  await shot("offline");
  check("Without either it says Offline", true);

  // What is written and not sent, for a chat that has begun and for one that its computer doesn't have yet.
  await plan({ after: 0, kept: false });
  await page.reload();
  await expect(header("Read the logs")).toBeVisible({ timeout: 20_000 });
  const box = page.getByRole("textbox", { name: "Message" }), text = "What fails there", first = "Look at the tests first";
  const kept = () => page.evaluate(() => Object.values(JSON.parse(globalThis.sessionStorage.getItem("test:sealed") ?? "{}")).map(({ text }) => text).sort());
  await box.click();
  await page.keyboard.type(text);
  await header("Read the logs").click();
  await page.locator("[data-session-new-parent]").click();
  await expect(box).toHaveText("");
  await box.click();
  await page.keyboard.type(first);
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button", { name: /Plan/ })).toBeVisible();
  await expect.poll(kept).toEqual([first, text]);
  await shot("draft-before");
  await page.reload();
  await expect(box).toHaveText(first, { timeout: 20_000 });
  await expect(page.getByRole("button", { name: /Plan/ })).toBeVisible();
  await shot("draft-after");
  const plain = await page.evaluate(() => JSON.stringify({ ...globalThis.localStorage }));
  check("A new chat comes back with its text and its mode, and neither text is in the plain settings", !plain.includes(text) && !plain.includes(first));
  await header("Untitled").click();
  await page.getByRole("menuitem", { name: "Read the logs" }).click();
  await expect(box).toHaveText(text);
  check("So does the text in the chat that had begun", true);
  await box.press("ControlOrMeta+a");
  await box.press("Backspace");
  await expect.poll(kept).toEqual([first]);
  await page.reload();
  await expect(header("Read the logs")).toBeVisible({ timeout: 20_000 });
  await expect(box).toHaveText("");
  check("What was taken out of the box doesn't come back", true);

  // Files: in a message that is there, and in the one that is being written.
  await plan({ after: 0, kept: false, files: true });
  await page.reload();
  const thumb = page.getByRole("button", { name: "Preview login.png", exact: true });
  await expect(thumb).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Open login.png" })).toBeVisible();
  await expect(header("Add attachment")).toBeVisible();
  await expect(tab).not.toHaveText(/Connecting|Offline/, { timeout: 20_000 });
  const chooser = await openAttachmentPicker(page, box);
  await chooser.setFiles([{ name: "plan.png", mimeType: "image/png", buffer: Buffer.from(PICTURE, "base64") }]);
  const pill = box.locator("[data-attachment-pill]");
  await expect(pill).toHaveText("plan.png");
  await page.keyboard.type("Like this");
  const written = () => page.evaluate(() => Object.values(JSON.parse(globalThis.sessionStorage.getItem("test:sealed") ?? "{}")).find(({ files }) => files));
  await expect.poll(written).toMatchObject({ text: expect.stringContaining("Like this"), files: [{ name: "plan.png" }] });
  await shot("files-before");
  await page.reload();
  await expect(pill).toHaveText("plan.png", { timeout: 20_000 });
  await expect(pill).not.toHaveAttribute("aria-busy", "true");
  await box.click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await expect.poll(written).toMatchObject({ text: expect.stringContaining("Like this!"), files: [{ name: "plan.png" }] });
  await page.reload();
  await expect(pill).toHaveText("plan.png", { timeout: 20_000 });
  await expect(box).toContainText("Like this!");
  check("A file in the box is still there after the app was closed, one more letter, and closed again", true);
  await thumb.click();
  const picture = page.getByRole("dialog").getByRole("img");
  await expect(picture).toBeVisible();
  await shot("files-preview");
  check("A picture that came with a message is shown in the chat, and opens large", await picture.evaluate(image => image.naturalWidth) === 48);
  await page.keyboard.press("Escape");
  await expect(picture).toHaveCount(0);
  await pill.getByRole("button", { name: "Open plan.png" }).click();
  const opened = page.getByRole("img", { name: "plan.png" });
  await expect(opened).toBeVisible();
  await shot("files-open");
  check("A file in the box opens beside the chat", await opened.evaluate(image => image.naturalWidth) === 48);
  allowed = false;
  await page.reload();
  await expect(tab).not.toHaveText(/Connecting|Offline|Login/, { timeout: 20_000 });
  await expect.poll(() => page.evaluate(host => JSON.stringify({ ...globalThis.localStorage }).includes(host), HOST)).toBe(false);
  await shot("refused");
  check("An account that may no longer use other computers sees and keeps nothing of them", true);
  check("No errors in the window", !errors.length);
}

export async function openAttachmentPicker(page, box) {
  // Playwright enables file dialog interception asynchronously. Give Chromium
  // the existing focus click to process that request before the shortcut.
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    box.click().then(() => page.keyboard.press("Meta+U")),
  ]);
  return chooser;
}
