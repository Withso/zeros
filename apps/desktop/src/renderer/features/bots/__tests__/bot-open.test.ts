// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  getBotResult: vi.fn(),
  shellOpenUrl: vi.fn(async () => {}),
  openLocalLink: vi.fn(),
  resolveLocalLinkScheme: vi.fn(async () => "zeros"),
}));
vi.mock("../../../platform/cloud-bots", () => ({ getBotResult: io.getBotResult }));
vi.mock("../../../platform/app", () => ({ shellOpenUrl: io.shellOpenUrl }));
vi.mock("../../../platform/local-links", () => ({ openLocalLink: io.openLocalLink, resolveLocalLinkScheme: io.resolveLocalLinkScheme }));

import { openBotResult, useCurrentGate } from "../bot-open";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  for (const fn of Object.values(io)) fn.mockClear();
});

describe("openBotResult", () => {
  it("opens a session through the passive in-app route", async () => {
    io.getBotResult.mockResolvedValue({ kind: "session", workspaceId: WORKSPACE, chatId: "c1" });
    await expect(openBotResult("org", "bot", { id: "r1" }, () => true)).resolves.toBe(true);
    expect(io.openLocalLink).toHaveBeenCalledWith({ scheme: "zeros", kind: "cloud-workspace", organizationId: "org", workspaceId: WORKSPACE, chatId: "c1" });
  });

  it("opens nothing when the owner left before the result or the scheme resolved", async () => {
    io.getBotResult.mockResolvedValue({ kind: "git", url: "https://github.com/acme/ledger/commit/" + "a".repeat(40) });
    await expect(openBotResult("org", "bot", { id: "r1" }, () => false)).resolves.toBe(false);
    expect(io.shellOpenUrl).not.toHaveBeenCalled();

    io.getBotResult.mockResolvedValue({ kind: "session", workspaceId: WORKSPACE, chatId: "c1" });
    let current = true;
    io.resolveLocalLinkScheme.mockImplementationOnce(async () => { current = false; return "zeros"; });
    await expect(openBotResult("org", "bot", { id: "r1" }, () => current)).resolves.toBe(false);
    expect(io.openLocalLink).not.toHaveBeenCalled();
  });
});

describe("useCurrentGate", () => {
  let host: HTMLDivElement;
  let root: Root;
  let gate: () => () => boolean = () => () => true;
  function Probe({ active, bot }: { active: boolean; bot: string }) {
    gate = useCurrentGate(active, "user", "org", bot);
    return null;
  }
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("stays current only while the same Bot stays on the active page", () => {
    act(() => root.render(createElement(Probe, { active: true, bot: "a" })));
    const sameBot = gate();
    expect(sameBot()).toBe(true);
    act(() => root.render(createElement(Probe, { active: true, bot: "b" })));
    expect(sameBot()).toBe(false);

    const leaving = gate();
    act(() => root.render(createElement(Probe, { active: false, bot: "b" })));
    expect(leaving()).toBe(false);

    act(() => root.render(createElement(Probe, { active: true, bot: "b" })));
    const unmounting = gate();
    act(() => root.unmount());
    expect(unmounting()).toBe(false);
  });
});
