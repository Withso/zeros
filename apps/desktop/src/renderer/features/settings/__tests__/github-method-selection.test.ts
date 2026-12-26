// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubSection } from "../github-section";
import { GithubAppNotifications } from "../../../platform/bridge/github-app-notifications";
import { toast } from "../../../shared/ui/primitives/elements";
import { ghAuthStatusCache } from "../../../state/read-caches";
import { githubAuthSnapshotKey } from "../github-auth-prefetch";

const adapters = vi.hoisted(() => ({
  account: undefined as { state: string; login?: string } | undefined,
  machines: null as { github?: { enabled: boolean; connected: boolean; login: string | null }; failed: boolean; set(on: boolean): Promise<void> } | null,
  machinesMoved: vi.fn(),
  localMethod: "pat",
  cloudMethod: null as "github-app" | "pat" | null,
  localPat: true,
  localApp: true,
  cliLogin: "",
  cloudError: false,
  localError: false,
  workspaceSelection: false,
  patConnect: vi.fn(async () => ({ login: "octocat", snapshot: { selectedMethod: "pat" } })),
  appConnected: new Set<(payload: { login: string; installationCount: number }) => void>(),
  appErrors: new Set<(payload: { reason: string }) => void>(),
  readAfterExchange: vi.fn(async () => ({ selectedMethod: "github-app", generation: "post-exchange", methods: { "github-app": { login: "octocat" } } })),
  changeAfterSave: vi.fn(async () => {}),
  cloudPatConfigured: true,
  empty: false,
  appHealth: "connected",
  patHealth: "invalid",
  hasCloudSnapshot: true,
  connectApp: vi.fn(async () => ({ flowKind: "oauth" })),
  cloud: vi.fn(async () => ({ generation: "post-save", methods: { pat: { login: "octocat" } } })),
  mac: vi.fn(async () => { throw new Error("Mac PAT revoked"); }),
  remove: vi.fn(async () => ({})),
  snapshot: vi.fn(async () => ({ selectedMethod: "pat", methods: {} })),
}));
vi.mock("../../../platform/git", async original => ({
  ...(await original<typeof import("../../../platform/git")>()),
  ghMethodSelect: adapters.mac,
  ghAuthSnapshot: adapters.snapshot,
  ghMethodDisconnect: adapters.remove,
  ghAppConnect: adapters.connectApp,
  ghPatConnect: adapters.patConnect,
  onGithubAppConnected: async (callback: (payload: { login: string; installationCount: number }) => void) => {
    adapters.appConnected.add(callback);
    return () => adapters.appConnected.delete(callback);
  },
  onGithubAppError: async (callback: (payload: { reason: string }) => void) => {
    adapters.appErrors.add(callback);
    return () => adapters.appErrors.delete(callback);
  },
}));
vi.mock("../../../platform/cloud-github-connection", async original => ({
  ...(await original<typeof import("../../../platform/cloud-github-connection")>()),
  readCloudGithubConnection: adapters.readAfterExchange,
  changeCloudGithubConnection: adapters.changeAfterSave,
}));
vi.mock("../../../state/use-recovering-read", () => ({
  useRecoveringRead: () => adapters.localError ? { data: undefined, readError: new Error("Local read failed") } : ({ data: { selectedMethod: adapters.localMethod,
    ...(adapters.account ? { account: adapters.account } : {}), methods: {
    pat: { configured: !adapters.empty && adapters.localPat, method: "pat", login: adapters.empty ? undefined : "octocat", health: adapters.patHealth },
    "github-app": { configured: !adapters.empty && adapters.localApp, method: "github-app", health: adapters.empty ? "not-connected" : adapters.appHealth, login: adapters.empty ? undefined : "octocat" },
    "gh-cli": { configured: !!adapters.cliLogin, login: adapters.cliLogin, method: "gh-cli", health: adapters.cliLogin ? "connected" : adapters.empty ? "not-connected" : "unavailable" },
  } } }),
}));
vi.mock("../machine-github-store", () => ({ useMachineGithub: () => adapters.machines, machineGithubMoved: adapters.machinesMoved }));
vi.mock("../inline-login-terminal", () => ({ InlineLoginTerminal: () => "CLI sign-in terminal" }));
vi.mock("../use-shared-github", () => ({
  useSharedGithub: () => ({ change: adapters.cloud, invalidate: () => {}, target: () => ({ userId: "a", organizationId: "o", expected: "c".repeat(64) }), read: { readError: adapters.cloudError, data: adapters.hasCloudSnapshot ? {
    selectedMethod: adapters.cloudMethod, workspaceSelection: adapters.workspaceSelection, methods: { pat: { configured: adapters.cloudPatConfigured, login: "octocat" }, "github-app": { configured: adapters.cloudMethod === "github-app" } },
  } : undefined } }),
}));

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView ??= vi.fn();
  vi.clearAllMocks();
  adapters.account = undefined;
  adapters.cloudPatConfigured = true;
  adapters.hasCloudSnapshot = true;
  adapters.empty = false;
  adapters.cloudError = false;
  adapters.localError = false;
  adapters.workspaceSelection = false;
  adapters.localMethod = "pat";
  adapters.machines = null;
  adapters.cloudMethod = null;
  adapters.localApp = true;
  adapters.localPat = true;
  adapters.cliLogin = "";
  adapters.appHealth = "connected";
  adapters.patHealth = "invalid";
});

it.each([
  ["missing", false, "Refresh the cloud GitHub connection and try again."],
  ["stale", true, "Your cloud GitHub connection changed."],
] as const)("removes the Mac PAT and reports unconfirmed Cloud removal with a %s snapshot", async (_name, hasSnapshot, reason) => {
  adapters.hasCloudSnapshot = hasSnapshot;
  adapters.cloudPatConfigured = false;
  adapters.cloud.mockRejectedValueOnce(new Error(reason));
  const error = vi.spyOn(toast, "error");
  const info = vi.spyOn(toast, "info");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(GitHubSection, {
      owner: { userId: "a", organizationId: "o", name: "Team" },
    })));
    const trigger = container.querySelector<HTMLElement>('[aria-label="More actions for Personal Access Token"]')!;
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const remove = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Remove token")!;
    await act(async () => remove.click());
    expect(adapters.remove).toHaveBeenCalledWith("pat", "a");
    expect(adapters.cloud).toHaveBeenCalledWith({ action: "disconnect", method: "pat" });
    expect(error).toHaveBeenCalledWith("Token removed from this Mac. Cloud removal is unconfirmed.", { description: reason });
    expect(info).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
    adapters.cloud.mockReset();
    error.mockRestore();
    info.mockRestore();
  }
});

it("asks for GitHub's state once more each time the window comes back to the front, only while it is shown", async () => {
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const leave = () => act(() => { focused.mockReturnValue(false); window.dispatchEvent(new Event("blur")); });
  const back = () => act(() => {
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    await act(async () => root.render(createElement(GitHubSection, { accountId: "a" })));
    expect(adapters.snapshot).not.toHaveBeenCalled();
    await leave();
    expect(adapters.snapshot).not.toHaveBeenCalled();
    await back();
    expect(adapters.snapshot).toHaveBeenCalledTimes(1);
    expect(adapters.snapshot).toHaveBeenCalledWith(expect.objectContaining({ userId: "a", recheckAccount: true }));
    await back();
    expect(adapters.snapshot).toHaveBeenCalledTimes(1);

    await act(async () => root.render(createElement(GitHubSection, { accountId: "a", surfaceActive: false })));
    await leave();
    await back();
    expect(adapters.snapshot).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    container.remove();
    focused.mockRestore();
  }
});

it("does not put back a token removed here while that question was under way", async () => {
  const key = githubAuthSnapshotKey("a"), seen = (login?: string) => ({ selectedMethod: "pat", methods: { pat: { login } } }) as never;
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    ghAuthStatusCache.setData(key, seen("octocat"));
    let answer!: (value: never) => void;
    adapters.snapshot.mockReturnValueOnce(new Promise<never>(resolve => { answer = resolve; })).mockResolvedValueOnce(seen());
    await act(async () => root.render(createElement(GitHubSection, { accountId: "a" })));
    act(() => { focused.mockReturnValue(true); window.dispatchEvent(new Event("focus")); });
    expect(adapters.snapshot).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    ghAuthStatusCache.setData(key, seen());
    await act(async () => answer(seen("octocat")));
    expect(ghAuthStatusCache.peekSnapshot(key).data).toEqual(seen());
    expect(adapters.snapshot).toHaveBeenCalledTimes(2);
    expect(adapters.snapshot).toHaveBeenLastCalledWith({ userId: "a" });
  } finally {
    act(() => root.unmount());
    container.remove();
    focused.mockRestore();
    vi.useRealTimers();
    ghAuthStatusCache.invalidateAll();
  }
});

it("invalidates a pending Cloud App exchange even when only the Mac has a saved App", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(GitHubSection, {
      owner: { userId: "a", organizationId: "o", name: "Team" },
    })));
    const trigger = container.querySelector('[aria-label="More actions for GitHub App"]') as HTMLElement;
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === "Disconnect");
    await act(async () => item!.click());
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(el => el.textContent === "Disconnect");
    await act(async () => confirm!.click());
    expect(adapters.cloud).toHaveBeenCalledWith({ action: "disconnect", method: "github-app" });
    expect(adapters.remove).toHaveBeenCalledWith("github-app", "a");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it.each(["Local CLI", "shared App"] as const)("preserves %s setup while removing a Mac-only PAT", async setup => {
  adapters.cloudPatConfigured = false;
  const owner = setup === "shared App" ? { userId: "a", organizationId: "o", name: "Team" } : undefined;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(GitHubSection, { owner })));
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(button => button.textContent?.includes(label))!;
      await act(async () => button.click());
    };
    if (owner) {
      await click("GitHub App");
      await click("Open GitHub");
    } else {
      await click("gh CLI auth");
      await click("Run gh auth login");
    }
    const expectedSetup = owner ? "Finish on GitHub" : "CLI sign-in terminal";
    expect(container.textContent).toContain(expectedSetup);
    const trigger = container.querySelector<HTMLElement>('[aria-label="More actions for Personal Access Token"]')!;
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const remove = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Remove token")!;
    await act(async () => remove.click());
    expect(adapters.remove).toHaveBeenCalledWith("pat", owner?.userId);
    expect(container.textContent).toContain(expectedSetup);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("selects a working Cloud PAT when the Mac already selected its own PAT", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(GitHubSection, {
      owner: { userId: "a", organizationId: "o", name: "Team" },
    })));
    const button = (text: string) => [...container.querySelectorAll("button")].find(el => el.textContent?.includes(text))!;
    await act(async () => button("gh CLI auth").click());
    await act(async () => button("Run gh auth login").click());
    expect(container.textContent).toContain("CLI sign-in terminal");
    const label = button("Personal Access Token");
    expect(label).toBeDefined();
    await act(async () => label!.click());
    expect(adapters.cloud).toHaveBeenCalledWith({ action: "select", method: "pat" });
    expect(adapters.mac).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("CLI sign-in terminal");
  } finally {
    act(() => root.unmount());
  }
});

const org = { userId: "a", organizationId: "o", name: "Team" };

async function savePat(container: HTMLElement) {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Personal access token"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "fixture-token-value");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = [...container.querySelectorAll("button")].find(button => button.textContent === "Validate & save")!;
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
}

async function workspacePage(owner?: typeof org, accountId?: string, personalCloud = false) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(createElement(GitHubSection, {
    workspaceIdentity: true, owner, accountId, personalCloud,
  })));
  const pick = async (place: string, method: string) => {
    const trigger = container.querySelector<HTMLElement>(`[aria-label="${place} method"]`)!;
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === method);
    expect(option).toBeTruthy();
    await act(async () => option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  };
  return { container, pick, close() { act(() => root.unmount()); container.remove(); } };
}

it.each([
  [undefined, undefined, false, false],
  [undefined, "a", false, false],
  [org, "a", true, true],
  [org, "a", false, true],
] as const)("shows the exact workspace controls for owner %j and account %s, personal=%s", async (owner, account, personal, cloud) => {
  const page = await workspacePage(owner, account, personal);
  try {
    expect(page.container.textContent).toContain("Workspace identity");
    expect(page.container.textContent).toContain("Authentication methods");
    expect(page.container.querySelector('[aria-label="Local method"]')).toBeTruthy();
    expect(!!page.container.querySelector('[aria-label="Cloud method"]')).toBe(cloud);
    expect(page.container.textContent?.includes("Cloud · Team")).toBe(cloud && !personal);
    expect(page.container.textContent?.includes("GitHub App")).toBe(!!account);
    expect(page.container.textContent).toContain("Local only");
    expect(page.container.querySelector('[aria-label^="Disconnect Local"], [aria-label^="Disconnect Cloud"]')).toBeNull();
  } finally { page.close(); }
});

it("selects a configured method only on the addressed workspace", async () => {
  const page = await workspacePage(org, "a");
  try {
    await page.pick("Cloud", "Personal access token");
    expect(adapters.cloud).toHaveBeenCalledWith({ action: "select", method: "pat" });
    expect(adapters.mac).not.toHaveBeenCalled();
    adapters.cloud.mockClear();
    await page.pick("Local", "GitHub App");
    expect(adapters.mac).toHaveBeenCalledWith("github-app", "a");
    expect(adapters.cloud).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it("opens missing Cloud PAT setup inline without selecting either workspace", async () => {
  adapters.cloudPatConfigured = false;
  const page = await workspacePage(org, "a");
  try {
    await page.pick("Cloud", "Personal access token");
    expect(page.container.querySelector('input[aria-label="Personal access token"]')).toBeTruthy();
    expect(page.container.textContent).not.toContain("selects it for Local and Cloud");
    expect(adapters.mac).not.toHaveBeenCalled();
    expect(adapters.cloud).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it("offers a single first-run action before showing shared setup", async () => {
  adapters.empty = true;
  adapters.patHealth = "not-connected";
  adapters.cloudPatConfigured = false;
  const page = await workspacePage(org, "a");
  try {
    const buttons = page.container.querySelectorAll("button");
    expect([...buttons].map(button => button.textContent?.trim())).toEqual(["Connect GitHub"]);
    await act(async () => buttons[0].click());
    expect(page.container.textContent).toContain("Open GitHub");
    expect(page.container.textContent).toContain("Personal access token");
    await act(async () => [...page.container.querySelectorAll("button")].find(b => b.textContent === "Open GitHub")!.click());
    expect(adapters.connectApp).toHaveBeenCalledExactlyOnceWith({
      installFlow: false, forceInstall: false, shared: { userId: "a", organizationId: "o", expected: "c".repeat(64) },
    });
  } finally { page.close(); }
});

it.each(["Local", "Cloud"])("saving a %s PAT leaves the peer credential bytes and selection unchanged", async target => {
  const local = { token: "existing-local-token", selected: "gh-cli" };
  const cloud = { token: "existing-cloud-token", selected: "github-app" };
  const before = JSON.stringify(target === "Cloud" ? local : cloud);
  adapters.cloudPatConfigured = target !== "Cloud";
  adapters.localPat = target !== "Local";
  adapters.localMethod = "gh-cli";
  adapters.cliLogin = "cli-user";
  adapters.cloudMethod = "github-app";
  adapters.patConnect.mockImplementation(async (...args: unknown[]) => {
    local.token = String(args[0]);
    local.selected = "pat";
    return { login: "octocat", snapshot: { selectedMethod: "pat" } };
  });
  adapters.cloud.mockImplementation(async (...args: unknown[]) => {
    const change = args[0] as { token: string };
    cloud.token = change.token;
    cloud.selected = "pat";
    return { generation: "post-save", methods: { pat: { login: "octocat" } } };
  });
  const page = await workspacePage(org, "a");
  try {
    await page.pick(target, "Personal access token");
    await savePat(page.container);
    expect(JSON.stringify(target === "Cloud" ? local : cloud)).toBe(before);
    expect(target === "Local" ? local : cloud).toEqual({ token: "fixture-token-value", selected: "pat" });
    expect(adapters.mac).not.toHaveBeenCalled();
    expect(adapters.changeAfterSave).not.toHaveBeenCalled();
  } finally { page.close(); adapters.patConnect.mockReset(); adapters.cloud.mockReset(); }
});

it("saves the Cloud PAT without selecting a method on an empty Mac", async () => {
  adapters.empty = true;
  adapters.localMethod = "gh-cli";
  adapters.patHealth = "not-connected";
  adapters.cloudMethod = "github-app";
  adapters.cloudPatConfigured = false;
  adapters.cloud.mockResolvedValueOnce({ generation: "post-save", methods: { pat: { login: "cloud-only" } } });
  const success = vi.spyOn(toast, "success");
  const page = await workspacePage(org, "a");
  try {
    await page.pick("Cloud", "Personal access token");
    await savePat(page.container);
    expect(adapters.cloud).toHaveBeenCalledOnce();
    expect(adapters.patConnect).not.toHaveBeenCalled();
    expect(page.container.querySelector('[aria-label="Local method"]')?.textContent).toContain("Choose method");
    expect(success).toHaveBeenCalledWith("Personal Access Token saved", { description: "Connected as @cloud-only." });
  } finally { page.close(); success.mockRestore(); }
});

it("opens a Local App handoff without changing an empty Cloud selection", async () => {
  adapters.localApp = false;
  const page = await workspacePage(org, "a");
  try {
    await page.pick("Local", "GitHub App");
    const open = [...page.container.querySelectorAll("button")].find(button => button.textContent === "Open GitHub")!;
    await act(async () => open.click());
    expect(adapters.connectApp).toHaveBeenCalledExactlyOnceWith({ installFlow: false, forceInstall: false });
  } finally { page.close(); }
});

it.each([false, true])("restores Cloud PAT after leaving Settings and a stale callback (restore fails=%s)", async fails => {
  adapters.localApp = false;
  adapters.cloudMethod = "pat";
  const error = vi.spyOn(toast, "error");
  if (fails) adapters.changeAfterSave.mockRejectedValueOnce(new Error("Cloud token was revoked"));
  const notifications = createRoot(document.createElement("div"));
  await act(async () => notifications.render(createElement(GithubAppNotifications)));
  const page = await workspacePage(org, "a");
  try {
    await page.pick("Local", "GitHub App");
    const open = [...page.container.querySelectorAll("button")].find(button => button.textContent === "Open GitHub")!;
    await act(async () => open.click());
    expect(adapters.changeAfterSave).not.toHaveBeenCalled();
  } finally { page.close(); }
  try {
    await act(async () => {
      for (const onError of adapters.appErrors) onError({ reason: "nonce_mismatch" });
      for (const connected of adapters.appConnected) connected({ login: "octocat", installationCount: 2 });
    });
    expect(adapters.readAfterExchange).toHaveBeenCalledWith("a", "o");
    expect(adapters.changeAfterSave).toHaveBeenCalledExactlyOnceWith("a", "o", "post-exchange", { action: "select", method: "pat" });
    if (fails) expect(error).toHaveBeenCalledWith(expect.stringContaining("couldn’t restore the Cloud method"), { description: "Cloud token was revoked" });
  } finally { act(() => notifications.unmount()); error.mockRestore(); }
});

it("selects a configured Cloud method while the Local snapshot is unavailable", async () => {
  adapters.localError = true;
  adapters.cloudMethod = "github-app";
  const page = await workspacePage(org, "a");
  try {
    expect(page.container.querySelector<HTMLButtonElement>('[aria-label="Local method"]')!.disabled).toBe(true);
    expect(page.container.querySelector<HTMLButtonElement>('[aria-label="Cloud method"]')!.disabled).toBe(false);
    await page.pick("Cloud", "Personal access token");
    expect(adapters.cloud).toHaveBeenCalledExactlyOnceWith({ action: "select", method: "pat" });
    expect(adapters.mac).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it.each([false, true])("disables only Cloud with an outstanding or failed connection read (error=%s)", async failed => {
  adapters.hasCloudSnapshot = false;
  adapters.cloudError = failed;
  const page = await workspacePage(org, "a");
  try {
    expect(page.container.querySelector<HTMLButtonElement>('[aria-label="Cloud method"]')!.disabled).toBe(true);
    expect(page.container.querySelector<HTMLButtonElement>('[aria-label="Local method"]')!.disabled).toBe(false);
  } finally { page.close(); }
});

it("shows the signed-in CLI account on its authentication row", async () => {
  adapters.cliLogin = "octo-cli";
  const page = await workspacePage(undefined, "a");
  try {
    expect(page.container.textContent).toContain("@octo-cli on this Mac");
  } finally { page.close(); }
});

it("keeps a failed credential probe visible when no method is configured", async () => {
  adapters.empty = true;
  adapters.patHealth = "unavailable";
  const page = await workspacePage(undefined, "a");
  try {
    expect(page.container.textContent).toContain("Couldn’t check this connection.");
  } finally { page.close(); }
});

it("reports revoked Local credentials even when a different method is selected", async () => {
  adapters.appHealth = "invalid";
  adapters.patHealth = "connected";
  const page = await workspacePage(org, "a");
  try {
    expect(page.container.textContent).toContain("GitHub revoked this connection.");
  } finally { page.close(); }
});

it("sets up a missing Cloud App through the shared exchange while preserving Local selection", async () => {
  const page = await workspacePage(org, "a");
  try {
    await page.pick("Cloud", "GitHub App");
    const open = [...page.container.querySelectorAll("button")].find(node => node.textContent?.trim() === "Open GitHub");
    await act(async () => open!.click());
    expect(adapters.connectApp).toHaveBeenCalledWith({
      installFlow: false, forceInstall: false, preserveSelectedMethod: true,
      shared: { userId: "a", organizationId: "o", expected: "c".repeat(64) },
    });
    expect(adapters.mac).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it("saves Cloud's App from a Local-started sign-in without selecting it when the control plane supports it", async () => {
  adapters.localApp = false;
  adapters.cloudMethod = "pat";
  adapters.workspaceSelection = true;
  const page = await workspacePage(org, "a");
  try {
    await page.pick("Local", "GitHub App");
    const open = [...page.container.querySelectorAll("button")].find(button => button.textContent === "Open GitHub")!;
    await act(async () => open.click());
    expect(adapters.connectApp).toHaveBeenCalledWith(expect.objectContaining({
      shared: { userId: "a", organizationId: "o", expected: "c".repeat(64), keepSelection: true } }));
    // No renderer-memory restore: the server keeps Cloud's PAT selected.
    await act(async () => { for (const connected of adapters.appConnected) connected({ login: "octocat", installationCount: 2 }); });
    expect(adapters.changeAfterSave).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it.each([true, false])("stops using GitHub in Cloud without deleting credentials (supported=%s)", async supported => {
  adapters.cloudMethod = "pat";
  adapters.workspaceSelection = supported;
  const page = await workspacePage(org, "a");
  try {
    const clear = page.container.querySelector<HTMLButtonElement>('[aria-label="Stop using GitHub in Cloud"]');
    if (!supported) { expect(clear).toBeNull(); return; }
    await act(async () => clear!.click());
    expect(adapters.cloud).toHaveBeenCalledExactlyOnceWith({ action: "deselect" });
    expect(adapters.remove).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it("stops using GitHub on this Mac by deselecting, not by removing a credential", async () => {
  adapters.localMethod = "pat";
  adapters.mac.mockResolvedValueOnce({ selectedMethod: "gh-cli", methods: {} } as never);
  adapters.remove.mockResolvedValueOnce({ snapshot: { selectedMethod: "gh-cli", methods: {} } } as never);
  const page = await workspacePage(org, "a");
  try {
    await act(async () => page.container.querySelector<HTMLButtonElement>('[aria-label="Stop using GitHub on this Mac"]')!.click());
    expect(adapters.mac).toHaveBeenCalledExactlyOnceWith("gh-cli", "a");
    // Only the borrowed CLI is marked unused; the saved PAT and App stay.
    expect(adapters.remove).toHaveBeenCalledExactlyOnceWith("gh-cli", "a");
  } finally { page.close(); }
});

describe("the Zeros account's GitHub App connection", () => {
  const buttons = (root: ParentNode, text: string) =>
    [...root.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent?.trim() === text);
  const openAppMenu = async (container: HTMLElement) => {
    const trigger = container.querySelector<HTMLElement>('[aria-label="More actions for GitHub App"]')!;
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };

  it.each([false, true])("offers the connection on a Mac that uses another method (workspace layout=%s)", async workspaceIdentity => {
    adapters.account = { state: "connected", login: "octocat" };
    adapters.localMethod = "pat";
    adapters.localApp = false;
    adapters.mac.mockResolvedValueOnce({ selectedMethod: "github-app", methods: {} } as never);
    const page = workspaceIdentity ? await workspacePage(undefined, "a")
      : await (async () => {
        const container = document.body.appendChild(document.createElement("div"));
        const root = createRoot(container);
        await act(async () => root.render(createElement(GitHubSection, { accountId: "a" })));
        return { container, close() { act(() => root.unmount()); container.remove(); } };
      })();
    try {
      expect(page.container.textContent).toContain("Connected to your Zeros account.");
      const use = buttons(page.container, "Use on this Mac");
      expect(use).toHaveLength(1);
      await act(async () => use[0]!.click());
      expect(adapters.mac).toHaveBeenCalledExactlyOnceWith("github-app", "a");
      expect(adapters.connectApp).not.toHaveBeenCalled();
    } finally { page.close(); }
  });

  it("asks to reconnect when the account connection ended", async () => {
    adapters.account = { state: "reconnect-required", login: "octocat" };
    adapters.localMethod = "github-app";
    adapters.localApp = false;
    const page = await workspacePage(undefined, "a");
    try {
      expect(page.container.textContent).toContain("Reconnect GitHub to continue.");
      await act(async () => buttons(page.container, "Reconnect")[0]!.click());
      expect(adapters.connectApp).toHaveBeenCalledTimes(1);
      expect(adapters.connectApp.mock.calls[0]).not.toContainEqual(expect.objectContaining({ switchAccount: true }));
      expect(page.container.textContent).toContain("Finish on GitHub");
    } finally { page.close(); }
  });

  it("says when it is still using the last token", async () => {
    adapters.account = { state: "unavailable", login: "octocat" };
    adapters.localMethod = "github-app";
    const page = await workspacePage(undefined, "a");
    try {
      expect(page.container.textContent).toContain("Zeros unreachable. Using the last token.");
    } finally { page.close(); }
  });

  it("does not claim a last token when this Mac has none", async () => {
    adapters.account = { state: "unavailable", login: "octocat" };
    adapters.localMethod = "github-app";
    adapters.localApp = false;
    const page = await workspacePage(undefined, "a");
    try {
      expect(page.container.textContent).not.toContain("Using the last token");
      expect(page.container.textContent).toContain("Zeros unreachable. Try again shortly.");
    } finally { page.close(); }
  });

  it("keeps the selected App's own problem visible beside the account status", async () => {
    adapters.account = { state: "unavailable", login: "octocat" };
    adapters.localMethod = "github-app";
    adapters.appHealth = "invalid";
    const page = await workspacePage(undefined, "a");
    try {
      expect(page.container.textContent).toContain("Zeros unreachable. Using the last token.");
      expect(page.container.textContent).toContain("GitHub revoked this connection. Reconnect to continue.");
    } finally { page.close(); }
  });

  it("keeps the menu for a saved App this Mac does not use", async () => {
    adapters.account = { state: "connected", login: "octocat" };
    adapters.localMethod = "pat";
    adapters.localApp = true;
    const page = await workspacePage(undefined, "a");
    try {
      expect(buttons(page.container, "Use on this Mac")).toHaveLength(1);
      const items = await openAppMenu(page.container);
      expect(items.map(item => item.textContent?.trim())).toEqual(expect.arrayContaining(["Switch GitHub account", "Disconnect"]));
    } finally { page.close(); }
  });

  it("connects a Personal Cloud target into the account connection", async () => {
    adapters.account = { state: "not-connected" };
    const page = await workspacePage(org, "a", true);
    try {
      await page.pick("Cloud", "GitHub App");
      const open = [...page.container.querySelectorAll("button")].find(node => node.textContent?.trim() === "Open GitHub");
      await act(async () => open!.click());
      expect(adapters.connectApp).toHaveBeenCalledWith(expect.objectContaining({
        shared: { userId: "a", organizationId: "o", expected: "c".repeat(64) }, personalCloud: true,
      }));
    } finally { page.close(); }
  });

  it("disconnects the account first and only then an organization's Cloud App", async () => {
    adapters.account = { state: "connected", login: "octocat" };
    adapters.localMethod = "github-app";
    adapters.cloudMethod = "github-app";
    const order: string[] = [];
    adapters.remove.mockImplementation(async () => { order.push("account"); return { snapshot: { selectedMethod: "gh-cli", methods: {} } }; });
    adapters.cloud.mockImplementation(async () => { order.push("cloud"); return { generation: "g", methods: { pat: { login: "octocat" } } }; });
    const page = await workspacePage(org, "a");
    try {
      const menu = await openAppMenu(page.container);
      await act(async () => menu.find(item => item.textContent?.trim() === "Disconnect")!.click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      await act(async () => buttons(dialog, "Everywhere")[0]!.click());
      expect(order).toEqual(["account", "cloud"]);
      expect(adapters.cloud).toHaveBeenCalledWith({ action: "disconnect", method: "github-app" });
    } finally {
      page.close();
      adapters.remove.mockReset();
      adapters.cloud.mockReset();
    }
  });

  it("leaves Cloud untouched when the account disconnect fails", async () => {
    adapters.account = { state: "connected", login: "octocat" };
    adapters.localMethod = "github-app";
    adapters.cloudMethod = "github-app";
    adapters.remove.mockRejectedValueOnce(new Error("offline"));
    const page = await workspacePage(org, "a");
    try {
      const menu = await openAppMenu(page.container);
      await act(async () => menu.find(item => item.textContent?.trim() === "Disconnect")!.click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      await act(async () => buttons(dialog, "Everywhere")[0]!.click());
      expect(adapters.cloud).not.toHaveBeenCalledWith({ action: "disconnect", method: "github-app" });
    } finally { page.close(); }
  });

  it("switches the GitHub account and disconnects this Mac or everywhere", async () => {
    adapters.account = { state: "connected", login: "octocat" };
    adapters.localMethod = "github-app";
    adapters.remove.mockResolvedValue({ snapshot: { selectedMethod: "gh-cli", methods: {} } } as never);
    const page = await workspacePage(undefined, "a");
    try {
      const items = await openAppMenu(page.container);
      expect(items.map(item => item.textContent?.trim())).not.toContain("Reconnect / replace");
      await act(async () => items.find(item => item.textContent?.trim() === "Switch GitHub account")!.click());
      expect(adapters.connectApp).toHaveBeenCalledWith(expect.objectContaining({ switchAccount: true }));

      for (const [label, scope] of [["This Mac", "this-mac"], ["Everywhere", "everywhere"]] as const) {
        const menu = await openAppMenu(page.container);
        await act(async () => menu.find(item => item.textContent?.trim() === "Disconnect")!.click());
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(buttons(dialog, "Disconnect")).toHaveLength(0);
        await act(async () => buttons(dialog, label)[0]!.click());
        expect(adapters.remove).toHaveBeenLastCalledWith("github-app", "a", scope);
      }
    } finally {
      page.close();
      adapters.remove.mockReset();
    }
  });

  it("keeps the legacy menu and dialog without an account connection", async () => {
    adapters.localMethod = "github-app";
    const page = await workspacePage(undefined, "a");
    try {
      const items = await openAppMenu(page.container);
      expect(items.map(item => item.textContent?.trim())).toContain("Reconnect / replace");
      expect(items.map(item => item.textContent?.trim())).not.toContain("Switch GitHub account");
      await act(async () => items.find(item => item.textContent?.trim() === "Disconnect")!.click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(buttons(dialog, "This Mac")).toHaveLength(0);
      expect(buttons(dialog, "Disconnect")).toHaveLength(1);
    } finally { page.close(); }
  });
});

describe("GitHub on the person's own computers", () => {
  const mount = async () => {
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
    const render = () => act(async () => root.render(createElement(GitHubSection, { workspaceIdentity: true, accountId: "a" })));
    await render();
    const trigger = () => container.querySelector<HTMLButtonElement>('[aria-label="Machines method"]');
    return { render, trigger, line: () => trigger()?.closest("[data-slot=settings-row]")?.textContent ?? container.textContent,
      stop: () => container.querySelector<HTMLButtonElement>('[aria-label="Stop using GitHub on your machines"]'),
      end: () => { act(() => root.unmount()); container.remove(); } };
  };

  it("has a row only while they have one, and says what is missing", async () => {
    const at = await mount();
    try {
      expect(at.trigger()).toBeNull();
      const row = async (github: { enabled: boolean; connected: boolean; login: string | null } | undefined, failed = false) => {
        adapters.machines = { github, failed, set: vi.fn() };
        await at.render();
        return [at.trigger()!.disabled, at.trigger()!.textContent, !!at.stop()];
      };
      expect(await row({ enabled: true, connected: true, login: "octocat" })).toEqual([false, "GitHub App", true]);
      expect(at.line()).toContain("@octocat");
      expect(await row({ enabled: false, connected: true, login: "octocat" })).toEqual([false, "Choose method", false]);
      expect(at.line()).toContain("No account in use");
      // Switched on or not: without the App nothing works there.
      for (const enabled of [true, false]) {
        expect(await row({ enabled, connected: false, login: null })).toEqual([true, "Choose method", false]);
        expect(at.line()).toContain("Connect the GitHub App to use GitHub on your machines.");
      }
      expect(await row(undefined)).toEqual([true, "Choose method", false]);
      expect(await row(undefined, true)).toEqual([true, "Choose method", false]);
      expect(at.line()).toContain("GitHub method unavailable");
    } finally { at.end(); }
  });

  it("switches it off for all of them, and says how long that takes", async () => {
    const info = vi.spyOn(toast, "info"), error = vi.spyOn(toast, "error"), set = vi.fn(async (_on: boolean) => {});
    adapters.machines = { github: { enabled: true, connected: true, login: "octocat" }, failed: false, set };
    const at = await mount();
    try {
      await act(async () => at.stop()!.click());
      expect(set.mock.calls).toEqual([[false]]);
      expect(info).toHaveBeenCalledExactlyOnceWith("Your computers lose access within a minute.");
      set.mockRejectedValueOnce(new Error("away"));
      await act(async () => at.stop()!.click());
      expect(error).toHaveBeenCalledExactlyOnceWith("Couldn’t stop using GitHub on your machines");
      expect(info).toHaveBeenCalledOnce();
      adapters.machinesMoved.mockClear();
      await act(async () => { for (const callback of adapters.appConnected) callback({ login: "octocat", installationCount: 1 }); });
      expect(adapters.machinesMoved).toHaveBeenCalled();
    } finally {
      at.end();
      info.mockRestore();
      error.mockRestore();
    }
  });
});
