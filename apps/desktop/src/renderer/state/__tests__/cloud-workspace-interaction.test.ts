import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import path from "node:path";

const organizationId = "11111111-1111-4111-8111-111111111111";
const a = `cloud://${organizationId}/22222222-2222-4222-8222-222222222222`;
const b = `cloud://${organizationId}/33333333-3333-4333-8333-333333333333`;
let browser: Browser, source: string;

beforeAll(async () => {
  const root = path.resolve("apps/desktop/src/renderer");
  const mocks: Record<string, string> = {
    "platform/runtime": `export const isLocalDevelopment = () => true; export const isNativeRuntime = () => false;
      export const isExpectedElectron = () => false; export const isElectron = () => false; export const nativeInvoke = async () => null; export const nativeListen = async () => () => {};`,
    "features/auth/auth-token": `export const getAuthAccessToken = async () => null;`,
    "features/auth/auth-store": `export const getSession = async () => null; export const getStoredAuthUser = () => null;
      export const onAuthStateChange = () => () => {}; export const onStoredIdentityChange = () => () => {};`,
    "features/team/team-store": `export const getTeamStoreState = () => ({ me: null }); export const getActiveOrganizationIdSnapshot = () => null; export const subscribeOrganizationSnapshots = () => () => {};`,
    "features/team/cloud-workspace-account-access": `export const hasCloudWorkspaceAccountAccess = () => window.cloudWake.access;`,
    "features/team/control-plane": `export class ControlPlaneError extends Error {}`,
    "platform/cloud-capability": `export const cloudWorkspaceCapability = async () => ({ enabled: true });`,
    "state/use-projects": `export const notifyProjectsChanged = () => {}; export const notifyWorkspacesChanged = () => {};
      export const pruneCloudWorkspaceCollections = () => {};`,
    "state/first-organization": `export const watchFirstOrganization = () => () => {};`,
    "state/pending-workspaces": `export const clearWorkspaceSettling = () => {};`,
    "features/agent/sessions-store": `export const useSessionsStore = { getState: () => ({ removeSession: () => {} }) };`,
    "state/cloud-workspace-warmup": `export const warmCloudWorkspaceDestination = async () => {};`,
    "state/workbench-availability": `export const clearWorkbenchConnectionFailure = () => {};
      export const recordWorkbenchConnectionFailure = (...args) => window.cloudWake.failures.push(args);`,
    "state/store": `import { useSyncExternalStore } from "react";
      const f = window.cloudWake;
      const subscribe = cb => { f.selections.add(cb); return () => f.selections.delete(cb); };
      export const selectActiveFolder = state => state.folder;
      export const useWorkspaceStore = Object.assign(selector => useSyncExternalStore(subscribe, () => selector(f.state)),
        { getState: () => f.state, subscribe });`,
    "state/cloud-workspace-catalog": `const f = window.cloudWake;
      const key = t => "cloud://" + t.organizationId + "/" + t.workspaceId;
      export const cloudWorkspaceDocument = t => f.docs[key(t)];
      export const cloudCatalogGeneration = () => f.account;
      export const cloudWorkspaceOwnerGeneration = t => f.docs[key(t)]?.owner;
      export const cloudWorkspaceStopVersion = t => f.docs[key(t)]?.stopVersion ?? 0;
      export const cloudWorkspaceLifecycleTask = (t, op) => f.docs[key(t)]?.operation === op ? new Promise(() => {}) : undefined;
      export const canReadCloudWorkspace = d => !!d && !["deleting", "deleted"].includes(d.status);
      export const getCloudWorkspaceDocuments = () => Object.values(f.docs);
      export const subscribeCloudWorkspaces = cb => { f.catalog.add(cb); return () => f.catalog.delete(cb); };
      export const subscribeCloudWorkspaceRows = () => () => {};
      export const cloudWorkspaceCatalogConfirmed = () => true;
      export const subscribeCloudWorkspaceRefresh = () => () => {};
      export const cloudCatalogNeedsFastRefresh = () => false;
      export const refreshCloudWorkspaceCatalog = async () => {}; export const setCloudWorkspaceListsRead = () => {}; export const setCloudWorkspaceListsFailed = () => {};
      export const refreshCloudWorkspaceStreamSnapshot = async () => ({ complete: true });
      export const isCloudWorkspaceLifecyclePending = d => ["stopping", "waking"].includes(d?.status);
      export const manageCloudWorkspace = async () => {}; export const refreshCloudWorkspace = async () => {};`,
  };
  const result = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React, { useEffect, useRef } from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { EditorView } from "@codemirror/view";
      import { sentCloudDraft } from "./state/cloud-draft-wakes";
      import { CloudWorkspaceLifecycle } from "./state/cloud-workspace-lifecycle";
      import { requestCloudWorkspaceOpen } from "./state/cloud-workspace-open-intent";
      import { useWorkspaceStore } from "./state/store";
      import { WorkspaceRuntimeClient } from "./platform/bridge/workspace-runtime-client";
      import { setActiveBridge } from "./platform/bridge/active-bridge";
      const f = window.cloudWake;
      const key = t => "cloud://" + t.organizationId + "/" + t.workspaceId;
      const bridge = new WorkspaceRuntimeClient({ workspaces: () => [], canAccess: t => !!f.docs[key(t)],
        identity: t => f.account + ":" + f.docs[key(t)]?.owner,
        canReuseForWork: t => f.docs[key(t)]?.status === "ready",
        open: (target, options) => new Promise((resolve, reject) => {
          const call = { key: key(target), options, resolve, reject }; f.opens.push(call);
          call.finish = () => resolve({ scope: { ...target, root: "/workspace/repo", engineWorkspaceId: target.workspaceId },
            release: () => f.released.push(call.key), client: { status: "connected", on: () => () => {}, onStatusChange: () => () => {},
              request: async message => ({ type: "WORKSPACE_RESPONSE", op: message.op, result: { chats: [] } }) } });
        }) });
      setActiveBridge(bridge);
      const insert = () => requestCloudWorkspaceOpen(f.state.folder, { draft: "chat" });
      f.attach = insert;
      f.sent = () => sentCloudDraft(f.state.folder, "chat");
      function Fixture() {
        const state = useWorkspaceStore(s => s), editor = useRef(null);
        useEffect(() => {
          const view = new EditorView({ parent: editor.current });
          view.contentDOM.addEventListener("keydown", event => event.stopPropagation());
          return () => view.destroy();
        }, []);
        return <><CloudWorkspaceLifecycle /><button id="outside">Outside workspace</button>
          <div id="surface" data-cloud-workspace-surface={state.folder} aria-hidden={!state.active}>
            <textarea id="composer" data-workspace-use="chat" aria-label="Composer" onInput={event => {
              if (event.isTrusted && event.nativeEvent.inputType?.startsWith("insert")) insert();
            }} onKeyDown={event => event.stopPropagation()} />
            <div id="files" data-workspace-use="tab" ref={editor} /><div id="empty" style={{ height: 50 }} />
            <div data-find-bar=""><input id="find" aria-label="Find" /><button id="find-next">Next match</button></div>
            <div aria-hidden="true"><button id="retained">Retained hidden surface</button></div>
          </div></>;
      }
      const app = createRoot(document.querySelector("#app"));
      flushSync(() => app.render(<Fixture />));
      f.select = (folder, activePage = "workspace", active = true) => flushSync(() => {
        f.state = { folder, activePage, active }; for (const cb of f.selections) cb();
      });
      f.change = (folder, patch) => { Object.assign(f.docs[folder], patch); for (const cb of f.catalog) cb(); };
      f.navigate = folder => { f.select(folder); requestCloudWorkspaceOpen(folder); };
      f.wake = folder => requestCloudWorkspaceOpen(folder, "button");
      f.retireAccount = () => { f.account++; for (const cb of f.catalog) cb(); };
      f.close = () => { flushSync(() => app.unmount()); bridge.dispose(); };
    ` }, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"VITE_ZEROS_CHANNEL":"alpha"}' },
    plugins: [{ name: "cloud-runtime-boundaries", setup(builder) {
      builder.onResolve({ filter: /^\.\.?\// }, args => {
        const relative = path.relative(root, path.resolve(args.resolveDir, args.path)).replace(/\.tsx?$/, "");
        return mocks[relative] ? { path: relative, namespace: "cloud-runtime-boundaries" } : undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: "cloud-runtime-boundaries" }, args => ({ contents: mocks[args.path], loader: "ts", resolveDir: root }));
    } }], logLevel: "silent",
  });
  source = result.outputFiles[0].text;
  browser = await chromium.launch();
});
afterAll(async () => { await browser?.close(); });

/** `useMinutes`: how long use still wakes A, null for never; without it the server sends no sleep rules. */
async function fixture(folder = a, useMinutes?: number | null): Promise<Page> {
  const page = await browser.newPage();
  await page.route("http://localhost/cloud-wake", route => route.fulfill({ contentType: "text/html", body: '<div id="app"></div>' }));
  await page.goto("http://localhost/cloud-wake");
  await page.evaluate(({ a, b, folder, useMinutes }) => {
    const rules = useMinutes === undefined ? {} : { wakesOnUseUntil: useMinutes === null ? null : new Date(Date.now() + useMinutes * 60_000).toISOString() };
    const doc = (owner: number) => ({ owner, status: "stopped", stopVersion: 0, capabilities: { canWrite: true, canStart: true }, generation: { number: 1 }, ...rules });
    (window as any).cloudWake = { state: { folder, activePage: "workspace", active: true }, account: 1, access: true,
      docs: { [a]: doc(1), [b]: doc(2) }, selections: new Set(), catalog: new Set(), opens: [], failures: [], released: [] };
  }, { a, b, folder, useMinutes });
  await page.addScriptTag({ content: source });
  return page;
}
const calls = (page: Page) => page.evaluate(() => (window as any).cloudWake.opens.map((call: any) => ({ key: call.key, wake: call.options.wake, reason: call.options.reason, aborted: call.options.signal.aborted })));

it.each(["#composer", ".cm-content", "#empty"])("wakes immediately on a pointer press in %s and joins subsequent input", async selector => {
  const page = await fixture();
  try {
    await page.locator(selector).click();
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
    await page.locator("#composer").press("a");
    await page.locator(".cm-content").press("b");
    expect(await calls(page)).toHaveLength(1);
    expect(await page.locator(".cm-content").innerText()).toContain("b");
  } finally { await page.close(); }
});

it.each(["#composer", ".cm-content"])("captures typing in %s even when the child stops key propagation", async selector => {
  const page = await fixture();
  try {
    await page.locator("#outside").click();
    await page.keyboard.press("Tab");
    if (selector === ".cm-content") await page.keyboard.press("Tab");
    // Start a fresh stopped lifetime after focus entered through the workspace.
    await page.evaluate(() => { const f = (window as any).cloudWake; for (const call of f.opens) call.finish(); f.opens.length = 0; });
    await page.keyboard.press("x");
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
  } finally { await page.close(); }
});

it.each(["/personal/project", "/organization/project"])("leaves Local input alone in %s", async folder => {
  const page = await fixture(folder);
  try { await page.locator("#composer").fill("local draft"); await page.locator("#empty").click(); expect(await calls(page)).toEqual([]); }
  finally { await page.close(); }
});

it("does not wake for hover, synthetic input, outside input, hidden children or a retained workspace", async () => {
  const page = await fixture();
  try {
    await page.locator("#empty").hover();
    await page.locator("#empty").dispatchEvent("pointerdown");
    await page.locator("#composer").dispatchEvent("keydown", { key: "x" });
    await page.locator("#outside").click(); await page.keyboard.press("a");
    await page.locator("#retained").click();
    await page.evaluate(a => (window as any).cloudWake.select(a, "home", false), a);
    await page.locator("#empty").click();
    expect(await calls(page)).toEqual([]);
  } finally { await page.close(); }
});

it("does not wake for words typed in a find bar or its buttons", async () => {
  const page = await fixture();
  try {
    await page.locator("#find").click();
    await page.keyboard.type("cookie");
    await page.keyboard.press("Enter");
    await page.locator("#find-next").click();
    expect(await page.locator("#find").inputValue()).toBe("cookie");
    expect(await calls(page)).toEqual([]);
  } finally { await page.close(); }
});

// Run 13: a stopped workspace woke as the app quit. A shortcut or a bare modifier is not work in the workspace; text it
// edits (typing, paste, cut, undo) and send still are.
it("does not wake for an app shortcut or a bare modifier key, and still wakes for a key that edits text", async () => {
  const page = await fixture();
  try {
    await page.locator("#outside").click();
    await page.keyboard.press("Tab");
    await page.evaluate(() => { const f = (window as any).cloudWake; for (const call of f.opens) call.finish(); f.opens.length = 0; });
    for (const key of ["Meta+q", "Meta+w", "Meta+Comma", "Meta+Shift+BracketRight", "Meta", "Shift", "Alt", "Control", "CapsLock", "Escape"])
      await page.keyboard.press(key);
    expect(await calls(page)).toEqual([]);
    await page.keyboard.press("Meta+v");
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
  } finally { await page.close(); }
});

// Cmd-S saves a file into the VM: a restored draft saved with no other input must still wake the workspace.
it("wakes for the save shortcut", async () => {
  const page = await fixture();
  try {
    await page.locator("#outside").click();
    await page.keyboard.press("Tab");
    await page.evaluate(() => { const f = (window as any).cloudWake; for (const call of f.opens) call.finish(); f.opens.length = 0; });
    await page.keyboard.press("Meta+s");
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
  } finally { await page.close(); }
});

it.each(["stopping", "archiving", "archived", "deleting", "deleted", "failed", "error", "stop", "archive", "delete"])("ignores interaction and navigation while %s owns the lifecycle", async status => {
  const page = await fixture();
  try {
    await page.evaluate(({ a, status }) => {
      const f = (window as any).cloudWake;
      f.change(a, ["stop", "archive", "delete"].includes(status) ? { operation: status } : { status });
    }, { a, status });
    await page.locator("#empty").click();
    await page.evaluate(a => (window as any).cloudWake.navigate(a), a);
    expect(await calls(page)).toEqual([]);
  } finally { await page.close(); }
});

it("retires pending input on A → B → A and account changes before another explicit interaction", async () => {
  const page = await fixture();
  try {
    await page.locator("#empty").click();
    await page.evaluate(({ a, b }) => { const f = (window as any).cloudWake; f.select(b); f.select(a); }, { a, b });
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: true }]);
    await page.locator("#empty").click();
    await page.evaluate(() => (window as any).cloudWake.retireAccount());
    expect((await calls(page)).every((call: { aborted: boolean }) => call.aborted)).toBe(true);
    await page.locator("#empty").click();
    expect((await calls(page)).at(-1)).toEqual({ key: a, wake: true, reason: "interaction", aborted: false });
    expect(await calls(page)).toHaveLength(3);
  } finally { await page.close(); }
});

it("keeps an explicit workspace open as a single navigation intent", async () => {
  const page = await fixture("/personal/project");
  try {
    await page.evaluate(a => (window as any).cloudWake.navigate(a), a);
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: undefined, aborted: false }]);
    await page.locator("#empty").click();
    expect(await calls(page)).toHaveLength(1);
  } finally { await page.close(); }
});

// Conductor's keep-alive starts only the selected workspace of a focused window. An open that arrives while the window
// is not focused (a relaunch or a link handled in the background) waits for focus, and is dropped if the view changes.
it("starts a workspace opened in an unfocused window only when the window gets focus, and only if it is still selected", async () => {
  const page = await fixture();
  try {
    const focus = (focused: boolean) => page.evaluate(focused => {
      document.hasFocus = () => focused;
      if (focused) window.dispatchEvent(new Event("focus"));
    }, focused);
    await focus(false);
    await page.evaluate(a => (window as any).cloudWake.navigate(a), a);
    expect(await calls(page)).toEqual([]);
    await focus(true);
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: undefined, aborted: false }]);
    await page.evaluate(() => { const f = (window as any).cloudWake; for (const call of f.opens) call.finish(); f.opens.length = 0; });
    await focus(false);
    await page.evaluate(b => (window as any).cloudWake.navigate(b), b);
    await page.evaluate(a => (window as any).cloudWake.select(a), a);
    await focus(true);
    expect(await calls(page)).toEqual([]);
  } finally { await page.close(); }
});

// Sleep rules (CLOUD_V2_SLEEP_RULES_ENABLED): the server's `wakesOnUseUntil` decides what wakes a sleeping workspace.
describe("with the sleep rules", () => {
  const sleep = (page: Page, minutes: number | null) => page.evaluate(({ a, minutes }) => {
    (window as any).cloudWake.change(a, { wakesOnUseUntil: minutes === null ? null : new Date(Date.now() + minutes * 60_000).toISOString() });
  }, { a, minutes });

  it("does not wake when the app starts on a sleeping workspace", async () => {
    const page = await fixture(a, 10);
    try {
      await page.waitForTimeout(300);
      expect(await calls(page)).toEqual([]);
    } finally { await page.close(); }
  });

  it("does not wake when the window comes to the front, not even for a workspace opened while it was behind", async () => {
    const page = await fixture(a, 10);
    try {
      const focus = (focused: boolean) => page.evaluate(focused => {
        document.hasFocus = () => focused;
        window.dispatchEvent(new Event(focused ? "focus" : "blur"));
        document.dispatchEvent(new Event("visibilitychange"));
      }, focused);
      await focus(false); await focus(true);
      await focus(false);
      await page.evaluate(a => (window as any).cloudWake.navigate(a), a);
      await focus(true);
      expect(await calls(page)).toEqual([]);
    } finally { await page.close(); }
  });

  it("still asks to connect on a key in a focused chat listed as running", async () => {
    const page = await fixture(a, null);
    try {
      await page.evaluate(a => (window as any).cloudWake.change(a, { status: "ready" }), a);
      await page.locator("#composer").focus();
      expect(await calls(page)).toEqual([]);
      await page.keyboard.press("x");
      expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
    } finally { await page.close(); }
  });

  it("does not wake when a chat is restored with the cursor in its box, and wakes at the first real key", async () => {
    const page = await fixture(a, 10);
    try {
      await page.evaluate(() => document.querySelector<HTMLElement>("#composer")!.focus());
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("composer");
      expect(await calls(page)).toEqual([]);
      await page.keyboard.press("x");
      expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
    } finally { await page.close(); }
  });

  it.each([10, null])("does not wake a sleeping workspace that is only opened or read (%s minutes left)", async minutes => {
    const page = await fixture("/personal/project", minutes);
    try {
      await page.evaluate(a => (window as any).cloudWake.navigate(a), a);
      await page.locator("#empty").click();
      expect(await calls(page)).toEqual([]);
    } finally { await page.close(); }
  });

  it.each(["#composer", ".cm-content"])("wakes at a click in %s while use still wakes it, and never afterwards", async selector => {
    const page = await fixture(a, null);
    try {
      await page.locator(selector).click();
      if (selector !== "#composer") await page.keyboard.press("x");
      expect(await calls(page)).toEqual([]);
      await sleep(page, -1);
      await page.locator(selector).click();
      if (selector !== "#composer") await page.keyboard.press("x");
      expect(await calls(page)).toEqual([]);
      await sleep(page, 10);
      await page.locator(selector).click();
      expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
    } finally { await page.close(); }
  });

  it("wakes at the first insertion after eleven minutes, saving one wake even for an emptied draft", async () => {
    const page = await fixture(a, -1);
    try {
      const box = page.locator("#composer");
      await box.evaluate((element: HTMLTextAreaElement) => {
        element.value = "restored";
        element.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "restored", bubbles: true }));
      });
      await box.click();
      await box.press("End");
      await box.press("Backspace");
      expect(await calls(page)).toEqual([]);
      await page.keyboard.type("abcdefghij");
      expect(await calls(page)).toHaveLength(1);
      expect(await box.inputValue()).toBe("restoreabcdefghij");
      expect(await box.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(17);
      await page.evaluate(() => { const f = (window as any).cloudWake; f.opens[0].finish(); });
      const now = await page.evaluate(() => Date.now());
      await page.clock.setFixedTime(now + 59 * 60_000);
      await box.press("Control+a"); await box.press("Backspace"); await page.keyboard.insertText("another");
      expect(await calls(page)).toHaveLength(1);
      await page.clock.setFixedTime(now + 61 * 60_000);
      await page.keyboard.insertText(" word");
      expect(await calls(page)).toHaveLength(2);
    } finally { await page.close(); }
  });

  it("reports a refusal once, keeps typing, and allows a fresh draft after sending", async () => {
    const page = await fixture(a, -1);
    try {
      const box = page.locator("#composer");
      await box.press("a");
      await page.evaluate(() => (window as any).cloudWake.opens[0].reject(new Error("No room")));
      await page.waitForFunction(() => (window as any).cloudWake.failures.length === 1);
      await page.keyboard.type("bcdefghij");
      expect(await calls(page)).toHaveLength(1);
      expect(await box.inputValue()).toBe("abcdefghij");
      await page.evaluate(() => (window as any).cloudWake.sent());
      await page.keyboard.press("x");
      expect(await calls(page)).toHaveLength(2);
    } finally { await page.close(); }
  });

  it("uses the same draft gate for attachments, respects access and never retries a failed start", async () => {
    const page = await fixture(a, -1);
    try {
      const attach = () => page.evaluate(() => (window as any).cloudWake.attach());
      const update = (patch: object) => page.evaluate(({ a, patch }) => (window as any).cloudWake.change(a, patch), { a, patch });
      await update({ capabilities: { canWrite: true, canStart: false } }); await attach();
      await update({ capabilities: { canWrite: false, canStart: true } }); await attach();
      await update({ capabilities: { canWrite: true, canStart: true }, status: "failed" }); await attach();
      await update({ status: "stopped", error: { code: "worker_boot_timeout" } }); await attach();
      expect(await calls(page)).toEqual([]);
      await update({ error: null }); await attach();
      expect(await calls(page)).toHaveLength(1);
    } finally { await page.close(); }
  });

  it("does not lose a click that comes just as the time runs out", async () => {
    const page = await fixture(a, 10);
    try {
      const until = await page.evaluate(a => Date.parse((window as any).cloudWake.docs[a].wakesOnUseUntil), a);
      await page.clock.setFixedTime(until + 1_000);
      await page.locator("#composer").click();
      expect(await calls(page)).toHaveLength(1);
    } finally { await page.close(); }
  });

  it("wakes at its button and at a file's save, however long it has slept", async () => {
    const page = await fixture(a, null);
    try {
      await page.evaluate(a => (window as any).cloudWake.wake(a), a);
      expect(await calls(page)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
      await page.evaluate(() => { const f = (window as any).cloudWake; for (const call of f.opens) call.finish(); f.opens.length = 0; });
      await page.locator("#composer").press("Meta+s");
      expect(await calls(page)).toEqual([]);
      for (const save of ["Meta+s", "Control+s"]) {
        await page.locator(".cm-content").press(save);
        expect(await calls(page)).toHaveLength(1);
        await page.evaluate(() => { const f = (window as any).cloudWake; for (const call of f.opens) call.finish(); f.opens.length = 0; });
      }
    } finally { await page.close(); }
  });

  it("starts a new workspace at once when it is opened, as before", async () => {
    const page = await fixture(a, null);
    try {
      await page.evaluate(a => { const f = (window as any).cloudWake; f.change(a, { status: "provisioning" }); f.navigate(a); }, a);
      expect(await calls(page)).toHaveLength(1);
    } finally { await page.close(); }
  });
});

it("goes on waking by opening and by any click when the server sends no sleep rules", async () => {
  const page = await fixture("/personal/project");
  try {
    await page.evaluate(a => (window as any).cloudWake.navigate(a), a);
    expect(await calls(page)).toEqual([{ key: a, wake: true, reason: undefined, aborted: false }]);
  } finally { await page.close(); }
  const second = await fixture();
  try {
    await second.locator("#empty").click();
    expect(await calls(second)).toEqual([{ key: a, wake: true, reason: "interaction", aborted: false }]);
  } finally { await second.close(); }
});
