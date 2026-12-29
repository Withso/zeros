// @vitest-environment jsdom
// The Bots page when the server refuses something: one repository, the whole organization, or the sign-in.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ACME = "33333333-3333-4333-8333-333333333333";
const HARBOR = "66666666-6666-4666-8666-666666666666";
const OWN = "99999999-9999-4999-8999-999999999999";
const SCOUT = "22222222-2222-4222-8222-222222222222";
const HERALD = "55555555-5555-4555-8555-555555555555";
const FILE = "77777777-7777-4777-8777-777777777777";
vi.hoisted(() => { Object.assign(import.meta.env, { VITE_CONTROL_PLANE_URL: "https://api.example.test" }); });
const client = vi.hoisted(() => ({
  sendBotMessage: vi.fn(), listBots: vi.fn(), getBot: vi.fn(), getBotMessages: vi.fn(), getBotFile: vi.fn(),
  performBotAction: vi.fn(), updateBot: vi.fn(), updateBotQueue: vi.fn(),
  getBotOptions: vi.fn(async () => ({ agents: [] })),
  watchBot: vi.fn(() => () => {}),
}));
vi.mock("../../../platform/cloud-bots", () => client);
vi.mock("../../team/team-sync", () => ({ requestTeamResync: vi.fn() }));

import type { BotHistory, BotSummary } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { AuthContext, type AuthContextValue } from "../../auth/auth-context";
import { setActiveOrganizationSelection } from "../../team/active-team";
import { ControlPlaneError, controlPlane, type Me, type OrganizationSummary } from "../../team/control-plane";
import { clearTeamStore, getActiveOrganizationIdSnapshot, refreshTeams } from "../../team/team-store";
import { AVATAR_COLORS } from "../avatar";
import { dropBotEdit, editBot, hasUnsavedEdits } from "../bot-edits";
import { forgetPendingSends, pendingSend, sendToBot } from "../bot-send";
import { botHistoryCache, botKey, botProfileCache, botsListCache, clearBotsScope, refreshBot, scopeKey } from "../bots-data";
import { botDraft, forgetBotsScope, openBot, setBotDraft } from "../bots-nav";
import { BotsPage, BotsSidebarSlot } from "../bots-page";

const scope = { userId: "user", organizationId: ACME };
const key = scopeKey(scope);
const scout = botKey(scope, SCOUT), herald = botKey(scope, HERALD);

const organization = (id: string, name: string, own = false): OrganizationSummary => ({
  id, name, slug: name.toLowerCase(), logo: null, role: own ? "owner" : "member", isPersonal: own, isDefault: own, defaultTeamId: null,
  workspaceCapabilities: { local: true, cloud: !own }, teamCapabilities: { multiple: false, canCreate: false },
});
const account = (...organizations: OrganizationSummary[]): Me => ({
  user: { id: "user", email: "ada@example.test", displayName: "Ada", staffRole: "developer" }, organizations, teams: organizations,
});
const own = organization(OWN, "Ada", true), acme = organization(ACME, "Acme"), harbor = organization(HARBOR, "Harbor");

/** Answers like the service does. */
const server = {
  signedOut: false,
  pro: true,
  /** Someone who isn't a member gets the same 404 as for Bots that don't exist. */
  member: true,
  /** Bots that have read from a repository the owner can't read any more. */
  refused: new Set<string>(),
  /** Bots bound to a project check its repositories on every read. */
  bound: new Set<string>(),
  bots: [] as BotSummary[],
  queue: [] as BotHistory["queue"],
};
const admit = () => {
  if (server.signedOut) throw new ControlPlaneError(401, "session_revoked", "This session was revoked.");
  if (!server.member) throw new ControlPlaneError(404, "not_found", "Bot not found");
};
const refuse = () => { throw new ControlPlaneError(403, "github_cloud_access_denied", "Your connected GitHub account no longer has the required repository access."); };
const needPro = () => { throw new ControlPlaneError(403, "pro_required", "Cloud workspaces need Pro. This workspace opens again when Pro is active."); };
const nameOf = (id: string) => server.bots.find((bot) => bot.id === id)!.name;
const bot = (id: string, name: string, patch: Partial<BotSummary> = {}): BotSummary => ({
  id, name, avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 1, updatedAt: "2026-12-18T10:00:00.000Z", lifecycle: "active", activity: "idle", ...patch,
});
const profileOf = (id: string) => ({
  ...server.bots.find((entry) => entry.id === id)!, organizationId: ACME, ownerUserId: "user", projectId: null, instructions: null,
  agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: "2026-12-18T10:00:00.000Z",
});
const historyOf = (id: string): BotHistory => {
  const { lifecycle, activity } = server.bots.find((entry) => entry.id === id)!;
  return {
    messages: [{ id: `${id}:reply`, role: "bot", text: `${nameOf(id)} found it in ledger.`, createdAt: "2026-12-18T10:00:00.000Z",
      results: [{ id: `${id}:session`, kind: "session", title: `Trace for ${nameOf(id)}`, repository: "acme/ledger" }], file: { id: FILE, name: "notes.md" } }],
    nextAfter: null, queue: id === SCOUT ? [...server.queue] : [], lifecycle, activity, recovery: null,
  } as BotHistory;
};

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.clearAllMocks();
  Object.assign(server, { signedOut: false, pro: true, member: true, refused: new Set(), bound: new Set(), bots: [bot(SCOUT, "Scout"), bot(HERALD, "Herald")], queue: [] });
  client.listBots.mockImplementation(async () => { admit(); return [...server.bots]; });
  client.getBot.mockImplementation(async (_org: string, id: string) => {
    admit();
    return server.bound.has(id) && server.refused.has(id) ? refuse() : profileOf(id);
  });
  client.getBotMessages.mockImplementation(async (_org: string, id: string) => {
    admit();
    return server.refused.has(id) ? refuse() : { ...historyOf(id), proRequired: !server.pro };
  });
  client.getBotFile.mockImplementation(async (_org: string, id: string) => { admit(); return server.refused.has(id) ? refuse() : { name: "notes.md", markdown: "# Notes" }; });
  client.performBotAction.mockImplementation(async () => {});
  client.updateBotQueue.mockImplementation(async () => {});
  forgetEverything();
  clearTeamStore({ resetSelection: true });
  vi.spyOn(controlPlane, "me").mockImplementation(async () => account(own, acme, harbor));
  await refreshTeams();
  setActiveOrganizationSelection(ACME, false);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  forgetEverything();
  clearTeamStore({ resetSelection: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function forgetEverything() {
  clearBotsScope(scope);
  forgetBotsScope(key);
  forgetPendingSends(key.slice(0, -1));
  for (const id of [scout, herald]) dropBotEdit(id);
}

const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const auth = { status: "authenticated", accounts: [], refreshAccounts: vi.fn(async () => {}) } as unknown as AuthContextValue;
const render = (active = true) => act(() => root.render(createElement(AuthContext.Provider, { value: auth },
  createElement(TooltipProvider, null, createElement(BotsSidebarSlot, { active }), createElement(BotsPage, { active })))));
const open = async (id = SCOUT) => {
  openBot(key, id);
  render();
  await wait(100);
};
/** Everything on screen is read again, with the one silent retry behind it. */
const readAgain = async (id = SCOUT) => { act(() => refreshBot(scope, id)); await wait(3_000); };
/** What the owner has written and not sent or saved, in both Bots. */
const write = async () => {
  client.sendBotMessage.mockRejectedValue(new ControlPlaneError(409, "bot_delivery_unavailable", "Unavailable"));
  await sendToBot(ACME, SCOUT, scout, "Unsent to Scout");
  await sendToBot(ACME, HERALD, herald, "Unsent to Herald");
  setBotDraft(scout, "Draft for Scout");
  setBotDraft(herald, "Draft for Herald");
  editBot(scout, "instructions", "", "Never push to main.");
  editBot(herald, "instructions", "", "Ask first.");
  client.sendBotMessage.mockClear();
};
const written = () => ({
  unsent: [pendingSend(scout)?.text, pendingSend(herald)?.text],
  drafts: [botDraft(scout), botDraft(herald)],
  unsaved: [hasUnsavedEdits(scout), hasUnsavedEdits(herald)],
});
const all = { unsent: ["Unsent to Scout", "Unsent to Herald"], drafts: ["Draft for Scout", "Draft for Herald"], unsaved: [true, true] };
const none = { unsent: [undefined, undefined], drafts: ["", ""], unsaved: [false, false] };
const REFUSED = "You don’t have access to a repository Scout has read from.";
const line = () => host.querySelector("[data-bot-view] [data-bot-retry]");
const input = () => host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!;
const message = () => host.querySelector("[data-bots-message]")?.textContent ?? null;
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((entry) => entry.textContent === label);

it("keeps a saved Bot quiet for an ordinary user and after staff access is revoked", async () => {
  const role = async (staffRole: "developer" | null) => {
    const me = account(own, acme, harbor);
    vi.mocked(controlPlane.me).mockResolvedValue({ ...me, user: { ...me.user, staffRole } });
    await act(async () => { await refreshTeams(); });
    await wait(100);
  };
  const denied = async () => {
    await wait(60_000);
    expect(host.textContent).not.toContain("Scout");
    expect(host.querySelector("[data-bot-input]")).toBeNull();
    for (const request of [client.listBots, client.getBot, client.getBotMessages, client.watchBot]) {
      expect(request).not.toHaveBeenCalled();
    }
  };
  await role(null);
  await open();
  await denied();
  await role("developer");
  expect(host.textContent).toContain("Scout found it in ledger.");
  vi.clearAllMocks();
  await role(null);
  await denied();
  await role("developer");
  expect(host.textContent).toContain("Scout found it in ledger.");
});

describe("a repository the owner can't read any more", () => {
  it("closes only the Bot that has read from it", async () => {
    await write();
    await open();
    expect(host.textContent).toContain("Scout found it in ledger.");
    server.refused.add(SCOUT);
    await readAgain();
    expect(message()).toBeNull();
    expect(line()?.textContent).toBe(`${REFUSED}Retry`);
    // Nothing read from there is left, neither on screen nor in memory.
    expect(host.textContent).not.toContain("ledger");
    expect(host.textContent).not.toContain("Trace for Scout");
    expect(host.querySelector("[data-bot-sessions]")).toBeNull();
    expect(JSON.stringify(botHistoryCache.peekSnapshot(scout).data) ?? "").not.toContain("ledger");
    // Every other Bot is as it was.
    expect([...host.querySelectorAll("[data-sidebar-bot]")].map((row) => row.textContent)).toEqual(["Scout", "Herald"]);
    act(() => openBot(key, HERALD));
    await wait(100);
    expect(host.textContent).toContain("Herald found it in ledger.");
    expect(host.textContent).toContain("Unsent to Herald");
    expect(input().value).toBe("Draft for Herald");
    expect(written()).toEqual(all);
  });

  it("closes a Bot whose first read is refused, and doesn't ask on and on", async () => {
    server.refused.add(SCOUT);
    await write();
    await open();
    await wait(3_000);
    expect(line()?.textContent).toBe(`${REFUSED}Retry`);
    const asked = client.getBotMessages.mock.calls.length;
    expect(asked).toBeLessThanOrEqual(2);
    await wait(60_000);
    expect(client.getBotMessages.mock.calls.length).toBe(asked);
    expect(written()).toEqual(all);
  });

  it("closes an older Bot bound to a project, whose profile is refused too", async () => {
    server.bound.add(SCOUT);
    await write();
    await open();
    server.refused.add(SCOUT);
    // The profile answers first: the conversation leaves at once, before it is read again.
    act(() => botProfileCache.invalidate(scout));
    await wait();
    expect(line()?.textContent).toBe(`${REFUSED}Retry`);
    expect(host.textContent).not.toContain("ledger");
    expect(botHistoryCache.peekSnapshot(scout).data).toBeNull();
    await readAgain();
    expect(line()?.textContent).toBe(`${REFUSED}Retry`);
    expect(message()).toBeNull();
    server.refused.clear();
    act(() => button("Retry", line()!)!.click());
    await wait(100);
    expect(host.textContent).toContain("Scout found it in ledger.");
    expect(written()).toEqual(all);
  });

  it("keeps the writing field closed, with its draft", async () => {
    await write();
    await open();
    server.refused.add(SCOUT);
    await readAgain();
    expect(input().value).toBe("Draft for Scout");
    expect(input().disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>("[data-bot-send]")!.disabled).toBe(true);
    act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await wait(100);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(botDraft(scout)).toBe("Draft for Scout");
  });

  it("shows everything again on Retry once access is back, with the unsent message", async () => {
    await write();
    await open();
    server.refused.add(SCOUT);
    await readAgain();
    act(() => button("Retry", line()!)!.click());
    await wait(3_000);
    expect(line()?.textContent).toBe(`${REFUSED}Retry`);
    server.refused.clear();
    act(() => button("Retry", line()!)!.click());
    await wait(100);
    expect(line()).toBeNull();
    expect(host.textContent).toContain("Scout found it in ledger.");
    expect(host.querySelector("[data-bot-sessions]")?.textContent).toContain("Trace for Scout");
    expect(host.textContent).toContain("Unsent to Scout");
    expect(input().value).toBe("Draft for Scout");
    expect(input().disabled).toBe(false);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(written()).toEqual(all);
  });

  it("keeps the text of a queued message that was being changed", async () => {
    server.queue = [{ id: "queued", text: "Check refunds", revision: 1, editing: false }];
    setBotDraft(scout, "Draft for Scout");
    await open();
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-queue-edit]")!.click());
    await wait(100);
    const typed = "Check refunds of last week";
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), typed);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    server.refused.add(SCOUT);
    await readAgain();
    expect(input().value).toBe(typed);
    // Back in time, the change goes on; after another Bot it joins the draft.
    server.refused.clear();
    act(() => button("Retry", line()!)!.click());
    await wait(100);
    expect(input().value).toBe(typed);
    expect(input().disabled).toBe(false);
    server.refused.add(SCOUT);
    await readAgain();
    act(() => openBot(key, HERALD));
    await wait(100);
    expect(botDraft(scout)).toBe(`Draft for Scout\n\n${typed}`);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  it("keeps General and Archive in reach", async () => {
    await open();
    server.refused.add(SCOUT);
    await readAgain();
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-gear]")!.click());
    await wait(100);
    const general = document.querySelector("[data-bot-general]")!;
    expect(general.textContent).toContain("Scout");
    act(() => general.querySelector<HTMLButtonElement>("[data-bot-general-archive]")!.click());
    await wait(100);
    act(() => document.querySelector<HTMLButtonElement>("[data-bot-confirm-action]")!.click());
    await wait(100);
    expect(client.performBotAction).toHaveBeenCalledWith(ACME, SCOUT, "archive", 1);
  });

  it("still offers Restore for an archived Bot", async () => {
    server.bots = [bot(SCOUT, "Scout", { lifecycle: "archived" }), bot(HERALD, "Herald")];
    server.refused.add(SCOUT);
    await open();
    await wait(3_000);
    expect(line()?.textContent).toBe(`${REFUSED}Retry`);
    expect(input()).toBeNull();
    act(() => button("Restore", host.querySelector("[data-bot-view]")!)!.click());
    await wait(100);
    expect(client.performBotAction).toHaveBeenCalledWith(ACME, SCOUT, "restore", 1);
  });

  it("can still stop what runs, which the service allows without access", async () => {
    server.bots = [bot(SCOUT, "Scout", { activity: "working" }), bot(HERALD, "Herald")];
    server.refused.add(SCOUT);
    await open();
    await wait(3_000);
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-stop]")!.click());
    await wait(100);
    expect(client.performBotAction).toHaveBeenCalledWith(ACME, SCOUT, "stop", 1);
    expect(host.textContent).not.toContain("Stop not confirmed");
    await wait(11_000);
    expect(host.textContent).toContain("Stop not confirmed");
    // The Bot itself says that nothing runs any more.
    server.bots = [bot(SCOUT, "Scout", { activity: "idle", revision: 2 }), bot(HERALD, "Herald")];
    await readAgain();
    expect(host.textContent).not.toContain("Stop not confirmed");
    expect(host.querySelector("[data-bot-stop]")).toBeNull();
    expect(client.performBotAction).toHaveBeenCalledTimes(1);
  });

  it("closes a file that is open, and opens none that arrives late", async () => {
    await open();
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-file] button")!.click());
    await wait(100);
    expect(document.querySelector("[role='dialog']")?.textContent).toContain("Notes");
    server.refused.add(SCOUT);
    await readAgain();
    expect(document.querySelector("[role='dialog']")).toBeNull();
    server.refused.clear();
    act(() => button("Retry", line()!)!.click());
    await wait(100);
    expect(document.querySelector("[role='dialog']")).toBeNull();

    let answer!: (file: { name: string; markdown: string }) => void;
    client.getBotFile.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-file] button")!.click());
    server.refused.add(SCOUT);
    await readAgain();
    await act(async () => answer({ name: "notes.md", markdown: "# Notes" }));
    server.refused.clear();
    act(() => button("Retry", line()!)!.click());
    await wait(100);
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });
});

describe("Pro that ended", () => {
  it("keeps answers and session labels without Pro, checking access before and after renewal", async () => {
    await write();
    await open();
    server.pro = false;
    await readAgain();
    expect(host.textContent).toContain("Scout found it in ledger.");
    expect(host.querySelector("[data-bot-session]")?.textContent).toContain("Trace for Scout");
    expect(host.querySelector("[data-bot-session] button")).toBeNull();
    expect(input()).toBeNull();
    expect(host.textContent).toContain("Unsent to Scout");
    server.refused.add(SCOUT);
    for (const pro of [false, true]) {
      server.pro = pro;
      await readAgain();
      expect(line()?.textContent).toBe(`${REFUSED}Retry`);
      expect(host.textContent).not.toContain("found it in ledger");
      expect(written()).toEqual(all);
    }
    server.refused.clear();
    await readAgain();
    expect(host.textContent).toContain("Scout found it in ledger.");
    expect(host.querySelector("[data-bot-session] button")).not.toBeNull();
    expect(input().value).toBe("Draft for Scout");
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(written()).toEqual(all);
  });

  it("clears stale replies when GitHub cannot verify access, then reads them again on Retry", async () => {
    await open();
    expect(host.textContent).toContain("Scout found it in ledger.");
    client.getBotMessages.mockRejectedValue(new ControlPlaneError(503, "bot_source_unverified", "Try again"));
    await readAgain();
    expect(host.textContent).not.toContain("found it in ledger");
    expect(host.textContent).not.toContain("Trace for Scout");
    expect(line()?.textContent).toContain("Couldn’t verify repository access");
    client.getBotMessages.mockResolvedValue(historyOf(SCOUT));
    act(() => button("Retry", line()!)!.click());
    await wait(100);
    expect(host.textContent).toContain("Scout found it in ledger.");
  });

  it("closes no Bot and marks no file when a read meets the end of Pro", async () => {
    await write();
    await open();
    client.getBotMessages.mockImplementation(async () => needPro());
    client.getBot.mockImplementation(async () => needPro());
    client.getBotFile.mockImplementation(async () => needPro());
    await readAgain();
    expect(line()?.textContent ?? "").not.toContain("You don’t have access");
    expect(message()).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-file] button")!.click());
    await wait(100);
    expect(host.querySelector("[data-bot-file-denied]")).toBeNull();
    expect(written()).toEqual(all);
  });
});

describe("Personal without Pro", () => {
  const NO_ACCESS = "You no longer have access to Bots";
  const BILLING = new RegExp(`organization=${ACME}&section=billing$`);
  const bar = () => host.querySelector("[data-bot-pro-ended]");
  const upgrade = () => bar()!.querySelector<HTMLButtonElement>("[data-bot-upgrade]")!;
  const waiting = () => host.querySelector("[data-bot-pending='queue']");
  let opened: ReturnType<typeof vi.spyOn>;
  /** The account's word on Pro, which is read less often than a Bot. */
  const seat = async (value: "free" | "pro", isPersonal = true) => {
    vi.mocked(controlPlane.me).mockImplementation(async () => account({ ...acme, isPersonal, isDefault: isPersonal, seat: value }, harbor));
    await act(async () => { await refreshTeams(); });
  };
  const end = async () => { server.pro = false; await seat("free"); await readAgain(); };
  const renew = async () => { server.pro = true; await seat("pro"); await readAgain(); };
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  beforeEach(async () => {
    opened = vi.spyOn(window, "open").mockReturnValue(null);
    await seat("pro");
  });

  it.each([403, 503])("shows the repository error alone while Pro is off (%i)", async status => {
    await open();
    await end();
    expect(bar()).not.toBeNull();
    if (status === 403) server.refused.add(SCOUT);
    else client.getBotMessages.mockRejectedValue(new ControlPlaneError(503, "bot_source_unverified", "Try again"));
    await readAgain();
    expect(line()?.textContent).toBe(status === 403 ? `${REFUSED}Retry` : "Couldn’t verify repository accessRetry");
    expect(bar()).toBeNull();
    expect(host.textContent).not.toContain("found it in ledger");
    // A closed conversation says nothing about the account's ability to create another Bot.
    act(() => host.querySelector<HTMLButtonElement>("[data-bots-sidebar] [data-bots-new]")!.click());
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("offers Upgrade where the writing field was, and brings the field back with its draft", async () => {
    server.queue = [{ id: "queued", text: "Check refunds", revision: 1, editing: false }];
    await write();
    await open();
    expect(bar()).toBeNull();
    await end();
    expect(bar()?.textContent).toBe(`${NO_ACCESS}Upgrade`);
    expect(host.querySelector("[data-bot-composer]")).toBeNull();
    // What waits stays above it, to read only.
    expect(waiting()?.textContent).toBe("2 queued messagesUnsent to ScoutCheck refunds");
    expect([...waiting()!.querySelectorAll("button")].map((entry) => entry.getAttribute("aria-label"))).toEqual(["Hide messages"]);
    expect(waiting()!.compareDocumentPosition(bar()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => upgrade().click());
    expect(opened).toHaveBeenCalledTimes(1);
    expect(String(opened.mock.calls[0]![0])).toMatch(BILLING);
    await renew();
    expect(bar()).toBeNull();
    expect(input().value).toBe("Draft for Scout");
    expect(host.textContent).toContain("Unsent to Scout");
    // Nothing starts by itself.
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(client.performBotAction).not.toHaveBeenCalled();
    expect(written()).toEqual(all);
  });

  it("never shows a writing field first when the account already says so", async () => {
    server.pro = false;
    await seat("free");
    client.getBotMessages.mockImplementation(() => new Promise(() => {}));
    await open();
    expect(input()).toBeNull();
    expect(bar()?.textContent).toBe(`${NO_ACCESS}Upgrade`);
    expect(host.textContent).not.toContain("What should Scout look into?");
  });

  it("asks for nothing in an empty conversation", async () => {
    client.getBotMessages.mockImplementation(async (_org: string, id: string) => ({ ...historyOf(id), messages: [], ...(server.pro ? {} : { proRequired: true }) }));
    await open();
    expect(host.textContent).toContain("What should Scout look into?");
    await end();
    expect(host.textContent).not.toContain("What should Scout look into?");
  });

  it("leads every New Bot there, and opens it again with Pro", async () => {
    await open();
    await end();
    const creator = () => document.querySelector("[data-bots-creator]");
    const press = (element: Element | null | undefined) => act(() => (element as HTMLButtonElement).click());
    press(host.querySelector("[data-bots-sidebar] [data-bots-new]"));
    press(host.querySelector("[data-bots-all-toggle]"));
    press(host.querySelector("[data-bots-all] [data-bots-new]"));
    server.bots = [];
    await readAgain();
    press(button("New Bot", host.querySelector("[data-bots-empty]")!));
    await wait(100);
    expect(opened.mock.calls.map((call: unknown[]) => BILLING.test(String(call[0])))).toEqual([true, true, true]);
    expect(creator()).toBeNull();
    await renew();
    press(button("New Bot", host.querySelector("[data-bots-empty]")!));
    await wait(100);
    expect(creator()).not.toBeNull();
    expect(opened).toHaveBeenCalledTimes(3);
  });

  it("believes the conversation when the account is behind, and asks the account again", async () => {
    await open();
    const plus = () => act(() => host.querySelector<HTMLButtonElement>("[data-bots-sidebar] [data-bots-new]")!.click());
    // Pro ended while the window stayed open: the account isn't read then.
    server.pro = false;
    vi.mocked(controlPlane.me).mockClear();
    vi.mocked(controlPlane.me).mockImplementation(async () => account({ ...acme, isPersonal: true, isDefault: true, seat: "free" }, harbor));
    await readAgain();
    expect(controlPlane.me).toHaveBeenCalledTimes(1);
    plus();
    expect(opened).toHaveBeenCalledTimes(1);
    act(() => host.querySelector<HTMLButtonElement>("[data-bots-all-toggle]")!.click());
    plus();
    expect(opened).toHaveBeenCalledTimes(2);
    act(() => host.querySelector<HTMLButtonElement>("[data-bots-all-toggle]")!.click());
    await wait(100);
    // And the other way round.
    server.pro = true;
    vi.mocked(controlPlane.me).mockClear();
    vi.mocked(controlPlane.me).mockImplementation(async () => account({ ...acme, isPersonal: true, isDefault: true, seat: "pro" }, harbor));
    await readAgain();
    expect(controlPlane.me).toHaveBeenCalledTimes(1);
    plus();
    await wait(100);
    expect(document.querySelector("[data-bots-creator]")).not.toBeNull();
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it("keeps an organization's Bots for a member on a free seat", async () => {
    await seat("free", false);
    const read = client.getBotMessages.getMockImplementation()!;
    client.getBotMessages.mockImplementation(() => new Promise(() => {}));
    await open();
    expect(bar()).toBeNull();
    client.getBotMessages.mockImplementation(read);
    await readAgain();
    expect(bar()).toBeNull();
    expect(input().disabled).toBe(false);
    act(() => host.querySelector<HTMLButtonElement>("[data-bots-all-toggle]")!.click());
    act(() => host.querySelector<HTMLButtonElement>("[data-bots-all] [data-bots-new]")!.click());
    await wait(100);
    expect(document.querySelector("[data-bots-creator]")).not.toBeNull();
    expect(opened).not.toHaveBeenCalled();
  });

  it("can still stop what runs, which the service allows without Pro", async () => {
    server.bots = [bot(SCOUT, "Scout", { activity: "working" }), bot(HERALD, "Herald")];
    await open();
    await end();
    expect(host.querySelector("[data-bot-composer]")).toBeNull();
    const stop = () => bar()!.querySelector<HTMLButtonElement>("[data-bot-stop]");
    act(() => stop()!.click());
    await wait(100);
    expect(client.performBotAction).toHaveBeenCalledWith(ACME, SCOUT, "stop", 1);
    await wait(11_000);
    expect(host.querySelector("[data-bot-pending='stop']")?.textContent).toContain("Stop not confirmedCheck again");
    expect(bar()?.textContent).toBe(`${NO_ACCESS}Upgrade`);
    expect(stop()).toBeNull();
    server.bots = [bot(SCOUT, "Scout", { activity: "idle", revision: 2 }), bot(HERALD, "Herald")];
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-pending-action='check']")!.click());
    await readAgain();
    expect(bar()?.textContent).toBe(`${NO_ACCESS}Upgrade`);
    expect(stop()).toBeNull();
  });

  it("keeps the text of a queued message that was being changed, without its buttons", async () => {
    server.queue = [{ id: "queued", text: "Check refunds", revision: 1, editing: false }, { id: "second", text: "Compare taxes", revision: 1, editing: false }];
    setBotDraft(scout, "Draft for Scout");
    await open();
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-queue-edit]")!.click());
    await wait(100);
    type("Check refunds of last week");
    await end();
    expect(waiting()?.textContent).toBe("2 queued messagesCheck refundsCompare taxes");
    expect(waiting()!.querySelectorAll("button")).toHaveLength(1);
    await renew();
    expect(input().value).toBe("Check refunds of last week");
    expect(waiting()?.textContent).toContain("save");
    await end();
    act(() => openBot(key, HERALD));
    client.updateBotQueue.mockImplementation(async () => needPro());
    await wait(100);
    expect(botDraft(scout)).toContain("Draft for Scout");
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  it("offers Upgrade instead of a Restore that would be refused", async () => {
    server.bots = [bot(SCOUT, "Scout", { lifecycle: "archived" }), bot(HERALD, "Herald")];
    await open();
    expect(host.querySelector("[data-bot-restore]")).not.toBeNull();
    await end();
    expect(host.querySelector("[data-bot-restore]")).toBeNull();
    expect(bar()?.textContent).toBe(`${NO_ACCESS}Upgrade`);
    await renew();
    expect(host.querySelector("[data-bot-restore]")).not.toBeNull();
  });
});

describe("someone who was removed from the organization", () => {
  const remove = () => {
    server.member = false;
    vi.mocked(controlPlane.me).mockImplementation(async () => account(own, harbor));
  };
  const cached = () => [botsListCache.peekSnapshot(key).data, botProfileCache.peekSnapshot(scout).data, botHistoryCache.peekSnapshot(scout).data];

  it("learns it from the Bots, which are only not found: the organization is asked", async () => {
    await write();
    await open();
    remove();
    await readAgain();
    expect(message()).toBe("You’re no longer in AcmeIts Bots and their history are hidden. Ask an admin to add you back.Switch organization");
    expect(host.textContent).not.toContain("Scout");
    expect(cached()).toEqual([undefined, undefined, undefined]);
    expect(written()).toEqual(none);
    const other = button("Switch organization")!;
    await act(async () => { other.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(document.querySelector("[data-organization-rows]")?.textContent).toContain("Harbor");
  });

  it("learns it from the organization first, and stays on that page although Zeros has moved on", async () => {
    await write();
    await open();
    remove();
    await act(async () => { await refreshTeams(); });
    await wait(3_000);
    expect(getActiveOrganizationIdSnapshot()).not.toBe(ACME);
    expect(message()).toContain("You’re no longer in Acme");
    expect(cached()).toEqual([undefined, undefined, undefined]);
    expect(written()).toEqual(none);
    // Choosing another organization ends it.
    server.member = true;
    act(() => setActiveOrganizationSelection(HARBOR, false));
    await wait(100);
    expect(message()).toBeNull();
    expect(host.querySelector("[data-bots-page]")).not.toBeNull();
  });

  it("isn't told so on a page that wasn't open, but nothing is kept", async () => {
    await write();
    await open();
    render(false);
    remove();
    await act(async () => { await refreshTeams(); });
    await wait(100);
    expect(cached()).toEqual([undefined, undefined, undefined]);
    expect(written()).toEqual(none);
    render(true);
    await wait(100);
    expect(message()).toContain("Bots need a Cloud organization");
  });

  it("is told once: leaving the page ends it", async () => {
    await open();
    remove();
    await readAgain();
    expect(message()).toContain("You’re no longer in Acme");
    render(false);
    render(true);
    await wait(100);
    expect(message()).toContain("Bots need a Cloud organization");
  });

  it("is told so although Personal, where Zeros moves on to, has Bots of its own", async () => {
    const ownCloud = { ...own, workspaceCapabilities: { local: true, cloud: true }, seat: "pro" as const };
    vi.mocked(controlPlane.me).mockImplementation(async () => account(ownCloud, acme, harbor));
    await act(async () => { await refreshTeams(); });
    await write();
    await open();
    vi.mocked(controlPlane.me).mockImplementation(async () => account(ownCloud, harbor));
    await act(async () => { await refreshTeams(); });
    await wait(3_000);
    expect(getActiveOrganizationIdSnapshot()).toBe(OWN);
    expect(message()).toContain("You’re no longer in Acme");
    expect(written()).toEqual(none);
    // Coming back later shows Personal's own Bots.
    render(false);
    render(true);
    await wait(100);
    expect(message()).toBeNull();
    expect(host.querySelector("[data-bots-page]")).not.toBeNull();
    clearBotsScope({ userId: "user", organizationId: OWN });
  });

  it("isn't assumed while the organization still lists them, and loses nothing", async () => {
    await write();
    await open();
    server.member = false;
    act(() => refreshBot(scope, SCOUT));
    await wait();
    await wait(3_000);
    expect(message()).toBe("Bots aren’t available here yetAcme’s Cloud doesn’t offer Bots.");
    expect(controlPlane.me).toHaveBeenCalledTimes(2);
    expect(written()).toEqual(all);
    server.member = true;
    await readAgain();
    expect(message()).toBeNull();
    expect(host.textContent).toContain("Scout found it in ledger.");
    expect(host.textContent).toContain("Unsent to Scout");
  });

  it("isn't told that Bots don't exist before the organization has answered", async () => {
    await open();
    server.member = false;
    let answer!: (me: Me) => void;
    vi.mocked(controlPlane.me).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await readAgain();
    expect(message()).toBeNull();
    expect(host.textContent).not.toContain("Scout");
    await act(async () => answer(account(own, harbor)));
    await wait(100);
    expect(message()).toContain("You’re no longer in Acme");
  });

  it("isn't assumed when the organization can't be asked, or its answer proves nothing", async () => {
    await write();
    await open();
    server.member = false;
    vi.mocked(controlPlane.me).mockRejectedValue(new TypeError("offline"));
    await readAgain();
    expect(message()).not.toContain("no longer in");
    expect(written()).toEqual(all);
    // An unfinished answer lists no organization at all.
    vi.mocked(controlPlane.me).mockImplementation(async () => account());
    await act(async () => { await refreshTeams(); });
    await wait(100);
    expect(message() ?? "").not.toContain("no longer in");
    expect(written()).toEqual(all);
  });
});

describe("a sign-in that ended", () => {
  it("throws nothing away and never says that the owner was removed", async () => {
    await write();
    await open();
    server.signedOut = true;
    await readAgain();
    await wait(60_000);
    expect(message()).toBeNull();
    expect(host.textContent).toContain("Scout found it in ledger.");
    expect(host.textContent).toContain("Unsent to Scout");
    expect(host.textContent).toContain("Couldn’t refresh");
    expect(written()).toEqual(all);
    server.signedOut = false;
    await readAgain();
    expect(host.textContent).not.toContain("Couldn’t refresh");
    expect(written()).toEqual(all);
  });

  it("keeps everything when the first read is refused, and through signing in again", async () => {
    await write();
    server.signedOut = true;
    await open();
    await wait(3_000);
    expect(message()).toBeNull();
    expect(host.textContent).toContain("Couldn’t load your Bots");
    act(() => clearTeamStore({ resetSelection: true }));
    await wait(100);
    server.signedOut = false;
    await act(async () => { await refreshTeams(); });
    act(() => setActiveOrganizationSelection(ACME, false));
    openBot(key, SCOUT);
    await wait(3_000);
    expect(host.textContent).toContain("Unsent to Scout");
    expect(written()).toEqual(all);
  });
});
