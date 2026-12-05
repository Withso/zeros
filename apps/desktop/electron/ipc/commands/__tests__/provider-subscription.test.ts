import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
const deps = vi.hoisted(() => ({
  read: vi.fn().mockResolvedValue({ state: "disconnected" }),
  login: vi.fn().mockResolvedValue({ state: "connected" }),
  emit: vi.fn(),
  accounts: vi.fn(() => ({ version: 1, method: "account", initialized: true, accounts: [] as unknown[], activeId: undefined as string | undefined })),
  writeTeam: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => "/fixture/native" },
  shell: { openExternal: vi.fn() },
}));
vi.mock("../../../sidecar", () => ({
  resolveClaudeCliPaths: () => ({ binary: null }),
  resolveCodexCliPaths: () => ({ binary: null }),
  pushProviderCredentialsToEngine: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../provider-account-store", () => ({
  readProviderAccounts: () => deps.accounts(),
  updateProviderAccounts: vi.fn(),
  publicProviderAccounts: () => [],
}));
vi.mock("../../../provider-subscription-drivers", () => ({
  createSubscriptionDriver: () => ({ read: deps.read, login: deps.login }),
  subscriptionEnvironment: () => ({}),
}));
vi.mock("../../../cursor-team-store", () => ({
  readCursorTeam: () => undefined,
  writeCursorTeam: deps.writeTeam,
}));
vi.mock("../../events", () => ({ emitEvent: deps.emit }));
vi.mock("../cursor-subscription", () => ({
  cursorSubscriptionController: {
    status: () => ({ state: "disconnected" }),
    cancel: vi.fn(),
  },
}));
import { pushProviderCredentialsToEngine } from "../../../sidecar";
import {
  providerSubscription,
  stopProviderSubscriptions,
} from "../provider-subscription";
const event = {} as IpcMainInvokeEvent;
afterEach(async () => {
  await stopProviderSubscriptions();
});

describe("native subscription IPC boundary", () => {
  it("rejects executable, environment, URL, and workspace injection without echoing values", () => {
    for (const extra of [
      { executable: "/untrusted" },
      { env: { HOME: "/untrusted" } },
      { url: "https://untrusted.test" },
      { cwd: "/untrusted" },
    ]) {
      expect(() =>
        providerSubscription(
          { provider: "claude", action: "connect", ...extra },
          event,
        ),
      ).toThrow("Invalid subscription connection request.");
    }
    expect(deps.login).not.toHaveBeenCalled();
  });
  it("requires matching attempts and rejects control characters or codes for other providers", () => {
    const attemptId = "00000000-0000-4000-8000-000000000001";
    for (const args of [
      { provider: "codex", action: "submit-code", attemptId, code: "sample" },
      {
        provider: "claude",
        action: "submit-code",
        attemptId,
        code: "sample\nnext-command",
      },
      { provider: "claude", action: "cancel" },
      { provider: "unknown", action: "connect" },
    ])
      expect(() => providerSubscription(args, event)).toThrow(
        "Invalid subscription connection request.",
      );
  });
  it("lets only the selected, connected Cursor login choose its team", async () => {
    const accountId = "00000000-0000-4000-8000-0000000000c1";
    const other = "00000000-0000-4000-8000-0000000000c2";
    const select = (teamId: number | null, id = accountId) =>
      providerSubscription({ provider: "cursor", action: "select-team", accountId: id, teamId }, event);
    deps.accounts.mockReturnValue({ version: 1, method: "account", initialized: true, activeId: accountId,
      accounts: [{ id: accountId, state: "connected" }, { id: other, state: "connected" }] });
    expect(() => select(9, other)).toThrow("The connection changed. Refresh to choose a team.");
    expect(deps.writeTeam).not.toHaveBeenCalled();
    await expect(select(9)).resolves.toEqual({ teamId: 9 });
    expect(deps.writeTeam).toHaveBeenCalledWith(accountId, 9, [accountId, other]);
    expect(pushProviderCredentialsToEngine).toHaveBeenCalled();
    await expect(select(null)).resolves.toEqual({ teamId: null });
    deps.accounts.mockReturnValue({ version: 1, method: "account", initialized: true, activeId: accountId,
      accounts: [{ id: accountId, state: "expired" }] });
    deps.writeTeam.mockClear();
    expect(() => select(9)).toThrow("The connection changed.");
    expect(deps.writeTeam).not.toHaveBeenCalled();
  });
  it("returns only native status and never starts an agent for a status request", async () => {
    expect(
      await providerSubscription(
        { provider: "codex", action: "status" },
        event,
      ),
    ).toMatchObject({ provider: "codex", state: "disconnected" });
    expect(deps.login).not.toHaveBeenCalled();
  });
});
