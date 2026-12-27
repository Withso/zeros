// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "33333333-3333-4333-8333-333333333333";
const BOT = "11111111-1111-4111-8111-111111111111";
const client = vi.hoisted(() => ({
  getBot: vi.fn(), updateBot: vi.fn(), performBotAction: vi.fn(), listBots: vi.fn(),
}));
vi.mock("../../../platform/cloud-bots", () => client);
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements")>(), toast,
}));

import type { BotProfile } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS, GLOW_COLORS } from "../avatar/avatar-config";
import { BotGeneral } from "../bot-general";
import { botEdits } from "../bot-edits";
import { botKey, clearBotsScope } from "../bots-data";

const scope = { userId: "user", organizationId: ORG };
const key = botKey(scope, BOT);
const cog = { version: 1 as const, type: "cog", color: AVATAR_COLORS[0], shading: "plastic", glowColor: GLOW_COLORS[0] };

/** Behaves like the service: every write names the revision it was made on, an
 * archived Bot takes no edits, and each change makes the next revision. */
let server: BotProfile;
type Fault = { status: number; code?: string } | "offline" | "answer lost";
let faults: Fault[];
const stale = () => new ControlPlaneError(409, "bot_revision_conflict", "This Bot changed. Reload it before saving.");
const elsewhere = (patch: Partial<BotProfile>) => { server = { ...server, ...patch, revision: server.revision + 1 }; };
function write<T>(apply: () => T): T {
  const fault = faults.shift();
  if (fault === "offline") throw new TypeError("Failed to fetch");
  if (fault === "answer lost") { apply(); throw new TypeError("Failed to fetch"); }
  if (fault) throw new ControlPlaneError(fault.status, fault.code ?? "internal", "The service said no");
  return apply();
}

/** Holds the next save's answer until the test lets it go. */
function holdNextSave() {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const real = client.updateBot.getMockImplementation()!;
  client.updateBot.mockImplementationOnce(async (...args: unknown[]) => { await held; return real(...args); });
  return () => release();
}

let host: HTMLDivElement;
let root: Root;
let shown: string | null;
const onDeleted = vi.fn();
const settle = () => act(async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  clearBotsScope(scope);
  faults = [];
  server = {
    id: BOT, organizationId: ORG, ownerUserId: scope.userId, projectId: null, name: "Scout", avatar: cog, instructions: "Cite paths.",
    agent: "claude", model: "opus", effort: "high", fast: false, revision: 3, lifecycle: "active", activity: "idle",
    updatedAt: "2026-12-27T00:00:00.000Z", createdAt: "2026-12-26T00:00:00.000Z",
  };
  onDeleted.mockReset();
  toast.error.mockReset();
  client.getBot.mockReset().mockImplementation(async () => server);
  client.listBots.mockReset().mockImplementation(async () => [server]);
  client.updateBot.mockReset().mockImplementation(async (_org: string, _id: string, patch: { expectedRevision: number }) => write(() => {
    const { expectedRevision, ...edit } = patch;
    if (expectedRevision !== server.revision || server.lifecycle === "archived") throw stale();
    elsewhere(edit);
    return server;
  }));
  client.performBotAction.mockReset().mockImplementation(async (_org: string, _id: string, action: string, revision: number) => write(() => {
    if (revision !== server.revision) throw stale();
    if (action !== "delete") elsewhere({ lifecycle: action === "pause" ? "paused" : action === "archive" ? "archived" : "active" });
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function show(botId: string | null) {
  shown = botId;
  act(() => root.render(createElement(TooltipProvider, null, createElement(BotGeneral, {
    scope, botId, onDeleted: (id: string) => { onDeleted(id); show(null); }, onOpenChange: (open: boolean) => { if (!open) show(null); },
  }))));
}
async function open() {
  show(BOT);
  await settle();
}
const find = <E extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<E>(selector);
const field = () => find<HTMLTextAreaElement>("[data-bot-instructions]")!;
const footer = () => find("[data-bot-general-footer]")?.textContent ?? null;
const button = (label: string, within = "[data-bot-general]") =>
  [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find((el) => el.textContent === label || el.getAttribute("aria-label") === label)!;
/** A press moves focus first, as in a browser. */
const click = async (element: HTMLElement) => {
  act(() => { element.focus(); });
  act(() => { element.click(); });
  await settle();
};
function type(element: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => { element.focus(); });
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, text);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const press = async (name: string) => {
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
  await settle();
};
const rename = async (name: string) => {
  if (!find("[data-bot-rename-input]")) await click(find("[data-bot-rename]")!);
  type(find<HTMLInputElement>("[data-bot-rename-input]")!, name);
};

describe("General keeps what the owner typed", () => {
  it("saves the instructions when Esc closes General while the owner is still typing", async () => {
    await open();
    type(field(), "Cite paths and line numbers.");
    await press("Escape");
    expect(server.instructions).toBe("Cite paths and line numbers.");
    expect(client.updateBot).toHaveBeenCalledTimes(1);
    expect(shown).toBeNull();
  });

  it("closes at once and saves nothing when nothing changed", async () => {
    await open();
    act(() => field().focus());
    await press("Escape");
    expect(shown).toBeNull();
    expect(client.updateBot).not.toHaveBeenCalled();
  });

  it("stays open with the edits when the save on closing fails, and Retry saves and closes", async () => {
    await open();
    faults = ["offline"];
    type(field(), "Never push to main.");
    await click(button("Close"));
    expect(shown).toBe(BOT);
    expect(field().value).toBe("Never push to main.");
    expect(footer()).toBe("Couldn’t save your changesDiscardRetry");
    expect(toast.error).not.toHaveBeenCalled();
    await click(button("Retry"));
    expect(server.instructions).toBe("Never push to main.");
    expect(shown).toBeNull();
  });

  it("Discard gives the edits up, sends nothing and finishes closing", async () => {
    await open();
    faults = [{ status: 500 }];
    type(field(), "Never push to main.");
    await press("Escape");
    const sent = client.updateBot.mock.calls.length;
    await click(button("Discard"));
    expect(shown).toBeNull();
    expect(client.updateBot).toHaveBeenCalledTimes(sent);
    expect(server.instructions).toBe("Cite paths.");
    await open();
    expect(field().value).toBe("Cite paths.");
  });

  it("stays open after Retry when only leaving the field had failed", async () => {
    await open();
    faults = [{ status: 500 }];
    type(field(), "Never push to main.");
    act(() => field().blur());
    await settle();
    expect(footer()).toContain("Couldn’t save your changes");
    await click(button("Retry"));
    expect(server.instructions).toBe("Never push to main.");
    expect(shown).toBe(BOT);
    expect(footer()).toBeNull();
  });

  it("doesn't call a save failed when only its answer was lost", async () => {
    await open();
    faults = ["answer lost"];
    type(field(), "Never push to main.");
    await press("Escape");
    expect(server.instructions).toBe("Never push to main.");
    expect(client.updateBot).toHaveBeenCalledTimes(1);
    expect(shown).toBeNull();
  });

  it("saves what is typed while an earlier save is still on its way", async () => {
    await open();
    const answer = holdNextSave();
    type(field(), "Never push.");
    act(() => field().blur());
    type(field(), "Never push to main.");
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(shown).toBe(BOT);
    answer();
    await settle();
    expect(server.instructions).toBe("Never push to main.");
    expect(shown).toBeNull();
  });

  it("closes only once the save is confirmed", async () => {
    await open();
    const answer = holdNextSave();
    type(field(), "Never push to main.");
    await press("Escape");
    await press("Escape");
    expect(shown).toBe(BOT);
    expect(field().value).toBe("Never push to main.");
    answer();
    await settle();
    expect(shown).toBeNull();
    expect(client.updateBot).toHaveBeenCalledTimes(1);
  });

  it("saves when another page takes General away, and has the text again when that fails", async () => {
    await open();
    type(field(), "Never push to main.");
    show(null);
    await settle();
    expect(server.instructions).toBe("Never push to main.");
    await open();
    faults = ["offline"];
    type(field(), "Never push, ask first.");
    show(null);
    await settle();
    expect(toast.error).toHaveBeenCalledWith("Couldn’t save your changes");
    await open();
    expect(field().value).toBe("Never push, ask first.");
    expect(footer()).toContain("Couldn’t save your changes");
  });

  it("shows why it stays when it was closed from Appearance", async () => {
    await open();
    faults = [{ status: 500 }, { status: 500 }];
    type(field(), "Never push to main.");
    await click(find("[data-bot-general-avatar]")!);
    expect(find("[data-bot-general-appearance]")).not.toBeNull();
    await click(button("Close"));
    expect(shown).toBe(BOT);
    expect(footer()).toBe("Couldn’t save your changesDiscardRetry");
    expect(field().value).toBe("Never push to main.");
  });

  it("Esc in the name gives the new name up and leaves General open", async () => {
    await open();
    await rename("Beacon");
    await press("Escape");
    expect(shown).toBe(BOT);
    expect(find("[data-bot-name]")?.textContent).toBe("Scout");
    expect(client.updateBot).not.toHaveBeenCalled();
  });

});

describe("an archived Bot is only for reading", () => {
  const archiveElsewhere = () => elsewhere({ lifecycle: "archived" });

  it("offers no way to change its name, instructions or avatar, and says nothing more", async () => {
    server = { ...server, lifecycle: "archived" };
    await open();
    expect(find("[data-bot-name]")?.textContent).toBe("Scout");
    expect(find("[data-bot-rename]")).toBeNull();
    expect(find("[data-bot-general-avatar]")).toBeNull();
    expect(field().readOnly).toBe(true);
    expect(field().value).toBe("Cite paths.");
    expect(footer()).toBeNull();
    expect(find("[data-bot-general-restore]")).not.toBeNull();
    act(() => field().focus());
    await press("Escape");
    expect(shown).toBeNull();
    expect(client.updateBot).not.toHaveBeenCalled();
  });

  it("invites no typing into empty instructions", async () => {
    server = { ...server, lifecycle: "archived", instructions: null };
    await open();
    expect(field().placeholder).toBe("");
    expect(field().value).toBe("");
  });

  it("keeps the text typed while another device archived it, with Discard only", async () => {
    await open();
    type(field(), "Never push to main.");
    archiveElsewhere();
    await press("Escape");
    expect(shown).toBe(BOT);
    expect(field().value).toBe("Never push to main.");
    expect(field().readOnly).toBe(true);
    expect(footer()).toBe("Couldn’t save your changesDiscard");

    // Closing now closes, asks nothing of the service and keeps the text.
    const asked = client.updateBot.mock.calls.length;
    await press("Escape");
    expect(shown).toBeNull();
    await open();
    expect(field().value).toBe("Never push to main.");
    expect(footer()).toBe("Couldn’t save your changesDiscard");
    show(null);
    await settle();
    expect(client.updateBot).toHaveBeenCalledTimes(asked);
    expect(toast.error).not.toHaveBeenCalled();

    await open();
    await click(button("Discard"));
    expect(field().value).toBe("Cite paths.");
    expect(footer()).toBeNull();
    expect(shown).toBe(BOT);
    expect(server.instructions).toBe("Cite paths.");
  });

  it("keeps an unsaved name and avatar in sight too", async () => {
    await open();
    faults = [{ status: 500 }, { status: 500 }];
    await click(find("[data-bot-general-avatar]")!);
    await click(find("[data-bot-general-appearance] [role='radio'][aria-checked='false']")!);
    await click(button("Done", "[data-bot-general-appearance]"));
    await rename("Beacon");
    await press("Enter");
    archiveElsewhere();
    await click(button("Retry"));
    expect(find("[data-bot-name]")?.textContent).toBe("Beacon");
    expect(find("[data-bot-general-avatar]")).toBeNull();
    expect(footer()).toBe("Couldn’t save your changesDiscard");
    await click(button("Discard"));
    expect(find("[data-bot-name]")?.textContent).toBe("Scout");
    expect(footer()).toBeNull();
  });

  it("asks for no choice between two versions it can't save", async () => {
    await open();
    type(field(), "Never push to main.");
    elsewhere({ instructions: "Ask first." });
    archiveElsewhere();
    await press("Escape");
    expect(find("[data-bot-conflict]")).toBeNull();
    expect(footer()).toBe("Couldn’t save your changesDiscard");
    expect(field().value).toBe("Never push to main.");
  });

  it("saves the kept text after Restore, on Retry", async () => {
    await open();
    type(field(), "Never push to main.");
    archiveElsewhere();
    await press("Escape");
    const asked = client.updateBot.mock.calls.length;
    await click(find("[data-bot-general-restore]")!);
    expect(client.updateBot).toHaveBeenCalledTimes(asked);
    expect(server.lifecycle).toBe("active");
    expect(server.instructions).toBe("Cite paths.");
    expect(field().readOnly).toBe(false);
    expect(field().value).toBe("Never push to main.");
    expect(footer()).toBe("Couldn’t save your changesDiscardRetry");
    await click(button("Retry"));
    expect(server.instructions).toBe("Never push to main.");
    expect(footer()).toBeNull();
  });
});

describe("a Bot changed on another device", () => {
  it("goes on quietly when the other device changed something else", async () => {
    await open();
    type(field(), "Never push to main.");
    elsewhere({ name: "Beacon" });
    await press("Escape");
    expect(server).toMatchObject({ name: "Beacon", instructions: "Never push to main." });
    expect(shown).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("asks before writing over the same value and shows both", async () => {
    await open();
    type(field(), "Never push to main.");
    elsewhere({ instructions: "Ask first." });
    await press("Escape");
    expect(shown).toBe(BOT);
    expect(server.instructions).toBe("Ask first.");
    const card = find("[data-bot-conflict]")!;
    expect(card.textContent).toContain("Scout changed on another device");
    expect(card.textContent).toContain("Your edits are kept. Review the latest before saving again.");
    expect(card.querySelector("dt")?.textContent).toBe("Instr.");
    expect(card.querySelector("[data-bot-mine]")?.textContent).toBe("Never push to main.· yours");
    expect(card.querySelector("[data-bot-latest]")?.textContent).toBe("Ask first.· latest");
    expect(field().value).toBe("Never push to main.");
    expect(client.updateBot).toHaveBeenCalledTimes(1);
  });

  it("Save mine writes over the latest and finishes closing", async () => {
    await open();
    type(field(), "Never push to main.");
    elsewhere({ instructions: "Ask first." });
    await press("Escape");
    await click(button("Save mine"));
    expect(server.instructions).toBe("Never push to main.");
    expect(shown).toBeNull();
  });

  it("Save mine asks again when the Bot changed once more since", async () => {
    await open();
    type(field(), "Never push to main.");
    elsewhere({ instructions: "Ask first." });
    await press("Escape");
    elsewhere({ instructions: "Ask twice." });
    await click(button("Save mine"));
    expect(server.instructions).toBe("Ask twice.");
    expect(find("[data-bot-latest]")?.textContent).toBe("Ask twice.· latest");
  });

  it("Use latest keeps the other device's value and still saves the owner's other edit", async () => {
    await open();
    type(field(), "Never push to main.");
    elsewhere({ instructions: "Ask first." });
    act(() => field().blur());
    await settle();
    await rename("Beacon");
    await press("Enter");
    expect(server.name).toBe("Scout");
    await click(button("Use latest"));
    expect(server).toMatchObject({ name: "Beacon", instructions: "Ask first." });
    expect(field().value).toBe("Ask first.");
    expect(find("[data-bot-conflict]")).toBeNull();
    expect(shown).toBe(BOT);
  });

  it("shows a name and an avatar that both devices changed", async () => {
    await open();
    await rename("Beacon");
    elsewhere({ name: "Pathfinder", avatar: { ...cog, color: AVATAR_COLORS[3] } });
    await press("Enter");
    expect(find("[data-bot-conflict]")?.textContent).toContain("Pathfinder changed on another device");
    expect(find("[data-bot-mine]")?.textContent).toBe("Beacon· yours");
    expect(server.name).toBe("Pathfinder");
  });

  it("never mistakes the owner's own save for another device", async () => {
    await open();
    faults = ["answer lost"];
    client.getBot.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    type(field(), "Never push.");
    act(() => field().blur());
    await settle();
    expect(footer()).toContain("Couldn’t save your changes");
    type(field(), "Never push to main.");
    await click(button("Retry"));
    expect(find("[data-bot-conflict]")).toBeNull();
    expect(server.instructions).toBe("Never push to main.");
  });
});

describe("changes that fail in General", () => {
  const recolor = async () => {
    await click(find("[data-bot-general-avatar]")!);
    await click(find("[data-bot-general-appearance] [role='radio'][aria-checked='false']")!);
    await click([...document.querySelectorAll<HTMLButtonElement>("[data-bot-general-appearance] button")].filter((el) => el.textContent === "Done").at(-1)!);
  };

  it("an avatar that isn't saved leaves the last confirmed one, with Discard and Retry", async () => {
    await open();
    faults = [{ status: 500 }];
    await recolor();
    expect(find("[data-bot-general-appearance]")).toBeNull();
    expect(footer()).toBe("Couldn’t save the avatarDiscardRetry");
    expect(server.avatar).toEqual(cog);
    await click(button("Retry"));
    expect(server.avatar).not.toEqual(cog);
    expect(footer()).toBeNull();
  });

  it("a failed Pause says so with Retry and leaves the Bot active", async () => {
    await open();
    faults = [{ status: 500 }];
    await click(find("[data-bot-general-pause='pause']")!);
    expect(footer()).toBe("Couldn’t pause ScoutRetry");
    expect(find("[data-bot-general-pause='pause']")).not.toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    await click(button("Retry"));
    expect(server.lifecycle).toBe("paused");
    expect(footer()).toBeNull();
    expect(find("[data-bot-general-pause='resume']")).not.toBeNull();
  });

  it("a Pause whose answer was lost shows what is true instead of an error", async () => {
    await open();
    faults = ["answer lost"];
    await click(find("[data-bot-general-pause='pause']")!);
    expect(footer()).toBeNull();
    expect(find("[data-bot-general-pause='resume']")).not.toBeNull();
  });

  it("a failed Restore says so with Retry", async () => {
    server = { ...server, lifecycle: "archived" };
    await open();
    faults = ["offline"];
    await click(find("[data-bot-general-restore]")!);
    expect(footer()).toBe("Couldn’t restore ScoutRetry");
    expect(server.lifecycle).toBe("archived");
  });

  it("a failed Delete removes nothing; one that happened is not called failed", async () => {
    await open();
    faults = [{ status: 500 }];
    await click(find("[data-bot-general-delete]")!);
    await click(find("[data-bot-confirm-action]")!);
    expect(footer()).toBe("Couldn’t delete ScoutRetry");
    expect(onDeleted).not.toHaveBeenCalled();
    faults = ["answer lost"];
    client.getBot.mockRejectedValue(new ControlPlaneError(404, "not_found", "Not found"));
    await click(button("Retry"));
    expect(onDeleted).toHaveBeenCalledWith(BOT);
    expect(shown).toBeNull();
  });

  it("asks to look again, without Retry, when the Bot changed first", async () => {
    await open();
    elsewhere({ name: "Beacon" });
    await click(find("[data-bot-general-pause='pause']")!);
    expect(toast.error).toHaveBeenCalledWith("Scout changed. Check it and try again.");
    expect(footer()).toBeNull();
    expect(server.lifecycle).toBe("active");
  });

  it("pauses right after typing: the text is saved first and doesn't get in the way", async () => {
    await open();
    type(field(), "Never push to main.");
    await click(find("[data-bot-general-pause='pause']")!);
    expect(server).toMatchObject({ instructions: "Never push to main.", lifecycle: "paused" });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("doesn't archive over instructions that couldn't be saved", async () => {
    await open();
    faults = [{ status: 500 }, { status: 500 }];
    type(field(), "Never push to main.");
    await click(find("[data-bot-general-archive]")!);
    await click(find("[data-bot-confirm-action]")!);
    expect(client.performBotAction).not.toHaveBeenCalled();
    expect(footer()).toContain("Couldn’t save your changes");
    expect(botEdits(key)?.fields.instructions?.mine).toBe("Never push to main.");
  });
});
