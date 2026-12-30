// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const wake = vi.hoisted(() => vi.fn());
vi.mock("../../platform/cloud-workspaces", async original => ({ ...await original<object>(), changeCloudWorkspaceLifecycle: wake }));

import { BLANK, useSessionsStore } from "../../features/agent/sessions-store";
import type { AgentSessionState } from "../../features/agent/use-agent-session";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";
import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog, manageCloudWorkspace } from "../../state/cloud-workspace-catalog";
import { subscribeCloudWorkspaceOpens } from "../../state/cloud-workspace-open-intent";
import { useCloudWake } from "../../state/use-cloud-wake";
import { CloudWakeRow, CloudWakeTab, PutToSleepMenu } from "../cloud-wake";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const FOLDER = `cloud://${target.organizationId}/${target.workspaceId}`;
const MINUTE = 60_000;
let root: Root, host: HTMLElement, version = 0;
const show = (folder: string) => act(async () => root.render(createElement(CloudWakeRow, { folder })));
const now = (status: string, more: Partial<CloudWorkspaceDocument> = {}) => act(async () => acceptCloudWorkspaceDocument({
  id: target.workspaceId, organizationId: target.organizationId, teamId: target.organizationId,
  createdBy: "33333333-3333-4333-8333-333333333333", name: "w-1", placement: "cloud", status, version: ++version,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z", deletedAt: null, error: null,
  capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
  repository: { forge: "github.com", owner: "acme", name: "shop", revision: "main" },
  generation: { number: 1, architecture: "linux/amd64", observedState: status, lastObservedAt: null,
    resources: { cpuMillicores: 4000, memoryMiB: 8192, storageMiB: 32768 } }, ...more,
}));
const button = () => host.querySelector("button");

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-28T10:00:00.000Z") });
  clearCloudWorkspaceCatalog();
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useSessionsStore.setState({ sessions: {} });
  document.body.replaceChildren(); clearCloudWorkspaceCatalog(); vi.useRealTimers();
});

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();

describe("above the message box", () => {
  it("shows the button once use no longer wakes it, by itself, and says what it waits for from the wake on", async () => {
    await now("stopped", { wakesOnUseUntil: inMinutes(10) });
    await show(FOLDER);
    expect(host.textContent).toBe("");
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * MINUTE - 1); });
    expect(host.textContent).toBe("");
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(button()?.textContent).toBe("Wake workspace");
    expect(vi.getTimerCount()).toBe(0);

    const opened = vi.fn(), off = subscribeCloudWorkspaceOpens(opened);
    button()!.click(); off();
    expect(opened.mock.calls.map(call => call[2])).toEqual(["button"]);

    wake.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => { void manageCloudWorkspace(target, "wake"); });
    expect([host.textContent, button()]).toEqual(["Waiting for workspace", null]);
    await now("waking", { wakesOnUseUntil: null });
    expect(host.textContent).toBe("Waiting for workspace");
    await now("ready", { wakesOnUseUntil: null });
    expect(host.textContent).toBe("");
  });

  it("waits from the moment a message is sent from any of its chats, and offers the button again when it wasn't", async () => {
    await now("stopped", { wakesOnUseUntil: null });
    await show(FOLDER);
    const chat = (cwd: string, cloudSendWait: AgentSessionState["cloudSendWait"]) => act(async () =>
      useSessionsStore.setState({ sessions: { "another-chat": { ...BLANK, cwd, cloudSendWait } } }));
    await chat(FOLDER.replace(/2222$/, "4444"), { state: "waiting", phase: "starting-workspace" });
    expect(button()?.textContent).toBe("Wake workspace");
    await chat(FOLDER, { state: "waiting", phase: "starting-workspace" });
    expect(host.textContent).toBe("Waiting for workspace");
    await chat(FOLDER, { state: "failed", message: "It didn't start in time." });
    expect(button()?.textContent).toBe("Wake workspace");
  });

  it("looks at the clock again after the Mac itself slept", async () => {
    await now("stopped", { wakesOnUseUntil: inMinutes(10) });
    await show(FOLDER);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(button()?.textContent).toBe("Wake workspace");
  });

  it.each([
    ["a server without the sleep rules", "stopped", {}],
    ["a new workspace", "provisioning", { wakesOnUseUntil: null }],
    ["an archived one", "archived", { wakesOnUseUntil: null }],
    ["one that is going to sleep", "stopping", { wakesOnUseUntil: null }],
    ["a reader", "stopped", { wakesOnUseUntil: null, capabilities: { canWrite: false, canManage: false, canStart: false, startUnavailableReason: null } }],
  ] satisfies [string, string, Partial<CloudWorkspaceDocument>][])("shows nothing for %s", async (_, status, more) => {
    await now(status, more);
    await show(FOLDER);
    expect(host.innerHTML).toBe("");
  });

  it.each(["/Users/maya/shop", "/Users/maya/organization/shop", "remote://studio/Users/maya/shop"])("never shows in %s, not even beside a sleeping cloud workspace", async folder => {
    await now("stopped", { wakesOnUseUntil: null });
    await show(folder);
    expect(host.innerHTML).toBe("");
  });
});

describe("when it couldn't start", () => {
  const error = { code: "worker_boot_timeout", message: "It didn't start in time. The work is kept. Wake it to try again." };
  const can = (more: Partial<CloudWorkspaceDocument["capabilities"]>) => ({ canWrite: true, canManage: true, canStart: true, startUnavailableReason: null, ...more });
  const reason = () => host.querySelector('[role="alert"]')?.textContent;

  it("says why over the button, which starts it again, and waits from that click on", async () => {
    await now("failed", { wakesOnUseUntil: null, error, capabilities: can({ recoverable: true }) });
    await show(FOLDER);
    expect([reason(), button()?.textContent]).toEqual(["It didn't start in time. The work is kept.", "Wake workspace"]);
    wake.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => button()!.click());
    expect(wake.mock.lastCall?.slice(0, 2)).toEqual([expect.objectContaining(target), "recover"]);
    expect([host.textContent, button()]).toEqual(["Waiting for workspace", null]);
  });

  it("says it for one that went back to sleep too, also while use still wakes it, and no longer once it runs", async () => {
    await now("stopped", { wakesOnUseUntil: inMinutes(10), error });
    await show(FOLDER);
    expect(reason()).toBe("It didn't start in time. The work is kept.");
    const opened = vi.fn(), off = subscribeCloudWorkspaceOpens(opened);
    button()!.click(); off();
    expect(opened.mock.calls.map(call => call[2])).toEqual(["button"]);
    await now("waking", { wakesOnUseUntil: null, error });
    expect(host.textContent).toBe("Waiting for workspace");
    await now("ready", { wakesOnUseUntil: null });
    expect(host.innerHTML).toBe("");
  });

  it("keeps a connection trouble from before an ordinary sleep out of the row and the tab", async () => {
    const trouble = { code: "live_connection_unavailable", message: "Zeros couldn't connect. The work is kept. Wake it to try again." };
    await now("stopped", { wakesOnUseUntil: inMinutes(10), error: trouble });
    const both = createElement("div", null, createElement(CloudWakeRow, { folder: FOLDER }), createElement(Tab));
    function Tab() {
      const state = useCloudWake(FOLDER);
      return state && createElement(CloudWakeTab, { icon: "i", folder: FOLDER, state });
    }
    await act(async () => root.render(both));
    expect([reason(), host.textContent]).toEqual([undefined, "The workspace is asleepWake workspace"]);
    await now("stopped", { wakesOnUseUntil: null, error: trouble });
    expect([reason(), host.textContent]).toEqual([undefined, "Wake workspaceThe workspace is asleepWake workspace"]);
    await now("failed", { wakesOnUseUntil: null, error: trouble, capabilities: can({ recoverable: true }) });
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(2);
  });

  it("leaves a failed start to the latest message card until the workspace sleeps", async () => {
    await now("failed", { wakesOnUseUntil: null, error, capabilities: can({ recoverable: true }) });
    await act(async () => root.render(createElement(CloudWakeRow, { folder: FOLDER, startFailureCard: true })));
    expect(host.innerHTML).toBe("");
    await now("stopped", { wakesOnUseUntil: null });
    expect(button()?.textContent).toBe("Wake workspace");
  });

  it("offers no button to somebody who can't start it, and leaves the reason to a message's own card", async () => {
    await now("failed", { wakesOnUseUntil: null, error, capabilities: can({ canStart: false }) });
    await show(FOLDER);
    expect([reason(), button()]).toEqual(["It didn't start in time. The work is kept.", null]);
    await now("failed", { wakesOnUseUntil: null, error, capabilities: can({ recoverable: true }) });
    await act(async () => root.render(createElement(CloudWakeRow, { folder: FOLDER, reasonShown: true })));
    expect([reason(), button()?.textContent]).toEqual([undefined, "Wake workspace"]);
  });

  it.each([
    ["a server without the sleep rules", { capabilities: can({ recoverable: true }) }],
    ["a reader", { wakesOnUseUntil: null, capabilities: can({ canWrite: false, canStart: false }) }],
  ] satisfies [string, Partial<CloudWorkspaceDocument>][])("shows nothing for %s", async (_, more) => {
    await now("failed", { error, ...more });
    await show(FOLDER);
    expect(host.innerHTML).toBe("");
  });

  it("has the same reason and button in an empty tab", async () => {
    await now("failed", { wakesOnUseUntil: null, error, capabilities: can({ recoverable: true }) });
    await act(async () => root.render(createElement(CloudWakeTab, { icon: "i", folder: FOLDER, state: "failed" })));
    expect(host.textContent).toBe("The workspace is asleepIt didn't start in time. The work is kept.Wake workspace");
    await now("failed", { wakesOnUseUntil: null, error, capabilities: can({ canStart: false }) });
    expect(button()).toBeNull();
  });
});

describe("when no memory is left", () => {
  const running = [
    { id: "key", name: "Rotate the signing key", gb: 32, working: true },
    { id: "search", name: "Faster product search", gb: 32, working: false },
  ];
  const open = async (onSleep: (id: string) => void) => {
    await act(async () => root.render(createElement(PutToSleepMenu, { full: { usedGb: 64, limitGb: 64, running, onSleep } })));
    await act(async () => button()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };
  const dialogButton = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find(found => found.textContent === label)!;

  it("lists the quiet ones first and puts one to sleep at once", async () => {
    const onSleep = vi.fn(), rows = await open(onSleep);
    expect(rows.map(row => row.textContent)).toEqual(["Faster product search32 GB", "Rotate the signing keyWorking · 32 GB"]);
    await act(async () => rows[0]!.click());
    expect(onSleep.mock.calls).toEqual([["search"]]);
  });

  it.each(["Cancel", "Put to sleep"])("asks before it stops one that works (%s)", async answer => {
    const onSleep = vi.fn(), rows = await open(onSleep);
    await act(async () => rows[1]!.click());
    expect(onSleep).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Rotate the signing key");
    await act(async () => dialogButton(answer).click());
    expect(onSleep.mock.calls).toEqual(answer === "Cancel" ? [] : [["key"]]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
