// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AccountSessionsGroup, requestAccountSessions } from "../account-sessions-group";
import { controlPlane, ControlPlaneError, type AccountSession } from "../../team/control-plane";

vi.mock("../../team/control-plane", async (importOriginal) => ({
  ControlPlaneError: (await importOriginal<typeof import("../../team/control-plane")>()).ControlPlaneError,
  controlPlane: {
    listAccountSessions: vi.fn(),
    revokeAccountSession: vi.fn(),
    revokeOtherAccountSessions: vi.fn(),
  },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function row(id: string, name: string, isCurrent = false): AccountSession {
  return {
    id,
    name,
    isCurrent,
    kind: isCurrent ? "desktop" : "web",
    signedInAt: "2026-10-18T10:00:00Z",
    lastSeenAt: "2026-10-20T11:00:00Z",
  };
}

function pendingRead() {
  type Reply = { sessions: AccountSession[] };
  let resolve!: (reply: Reply) => void;
  const promise = new Promise<Reply>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("waits for the first device list before offering any sign-out action", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const held = pendingRead();
  vi.mocked(controlPlane.listAccountSessions).mockReturnValueOnce(held.promise);
  try {
    await act(() =>
      root.render(
        createElement(AccountSessionsGroup, {
          active: true,
          sessionKey: "new-account",
          signOut: vi.fn(),
          signOutEverywhere: vi.fn(),
        }),
      ),
    );
    expect(host.querySelector('[aria-label="Loading sessions"]')).toBeTruthy();
    expect(host.querySelector("button")).toBeNull();
    await act(async () => {
      held.resolve({
        sessions: [row("here", "Laptop", true), row("away", "Studio Mac")],
      });
    });
    expect(host.querySelectorAll("button")).toHaveLength(4);
    expect(host.querySelector('[aria-label="Sign out Studio Mac"]')).toBeTruthy();
    expect(host.textContent).toContain("Sign out other sessions");
    expect(host.textContent).toContain("Sign out everywhere");
  } finally {
    act(() => root.unmount());
  }
});

it("explains the one-minute limit and the bulk sign-out action after a 429", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const sessions = [row("here", "Studio Mac", true), row("away", "Safari")];
  vi.mocked(controlPlane.listAccountSessions).mockResolvedValueOnce({ sessions }).mockResolvedValueOnce({ sessions });
  vi.mocked(controlPlane.revokeAccountSession).mockRejectedValueOnce(
    new ControlPlaneError(429, "rate_limited", "Too many requests — slow down"),
  );
  try {
    await act(() => root.render(createElement(AccountSessionsGroup, {
      active: true, sessionKey: "rate-limited-account", signOut: vi.fn(), signOutEverywhere: vi.fn(),
    })));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Sign out Safari"]')!.click());
    const alert = host.querySelector('[role="alert"]')?.textContent;
    expect(alert).toMatch(/wait a minute/i);
    expect(alert).toContain("Sign out other sessions");
  } finally {
    act(() => root.unmount());
  }
});

it("reads on open and action only, retains confirmed rows and isolates sign-in switches", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const here = row("current", "Studio Mac", true),
    away = row("other", "Safari on macOS");
  const signOut = vi.fn(async () => {}),
    signOutEverywhere = vi.fn(async () => {});
  const read = vi.mocked(controlPlane.listAccountSessions);
  read.mockClear();
  const draw = async (
    active: boolean,
    sessionKey: string | null,
    placement = "local",
  ) => {
    await act(() =>
      root.render(
        createElement(
          "div",
          { "data-placement": placement },
          createElement(AccountSessionsGroup, {
            key: sessionKey,
            active,
            sessionKey,
            signOut,
            signOutEverywhere,
          }),
        ),
      ),
    );
  };
  const press = (name: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(
      (b) => (b.getAttribute("aria-label") ?? b.textContent)?.trim() === name,
    );
    expect(button).toBeDefined();
    return act(async () => {
      button!.click();
    });
  };
  try {
    await draw(true, null);
    expect(host.textContent).toBe("");
    await draw(false, "account-a");
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce({ sessions: [here, away] });
    await draw(true, "account-a");
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("This device");
    expect(host.textContent).toContain("Last seen");
    await draw(true, "account-a", "cloud");
    expect(read).toHaveBeenCalledTimes(1);
    const pending = pendingRead();
    read.mockReturnValueOnce(pending.promise);
    vi.mocked(controlPlane.revokeAccountSession).mockResolvedValueOnce({
      revoked: 1,
    });
    await press("Sign out Safari on macOS");
    expect(controlPlane.revokeAccountSession).toHaveBeenCalledWith(
      "account-a",
      away.id,
    );
    expect(host.textContent).toContain(away.name);
    expect(host.querySelector("button:enabled")).toBeNull();
    read.mockResolvedValueOnce({ sessions: [row("b", "Laptop B", true)] });
    await draw(true, "account-b", "cloud");
    await act(async () => pending.resolve({ sessions: [here] }));
    expect(host.textContent).toContain("Laptop B");
    expect(host.textContent).not.toContain(here.name);
    await press("Sign out on this device");
    expect(signOut).toHaveBeenCalledOnce();
    await press("Sign out everywhere");
    expect(signOutEverywhere).toHaveBeenCalledOnce();
    const held = pendingRead();
    read.mockReturnValueOnce(held.promise);
    await draw(true, "account-a");
    expect(host.textContent).toContain(here.name);
    expect(host.textContent).not.toContain(away.name);
    await act(async () => held.resolve({ sessions: [here, away] }));
    read.mockResolvedValueOnce({ sessions: [here] });
    vi.mocked(controlPlane.revokeOtherAccountSessions).mockResolvedValueOnce({
      revoked: 1,
    });
    await press("Sign out other sessions");
    expect(controlPlane.revokeOtherAccountSessions).toHaveBeenCalledWith(
      "account-a",
    );
    expect(host.textContent).not.toContain(away.name);
  } finally {
    act(() => root.unmount());
  }
});

it("keeps native sign-out available offline and refreshes after a partially failed action", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const read = vi.mocked(controlPlane.listAccountSessions);
  read.mockClear();
  read.mockRejectedValueOnce(new Error("Offline"));
  const here = row("here", "Desk Mac", true),
    other = row("other", "Android device");
  const button = (name: string) =>
    Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === name,
    )!;
  try {
    await act(() =>
      root.render(
        createElement(AccountSessionsGroup, {
          active: true,
          sessionKey: "offline-account",
          signOut: vi.fn(),
          signOutEverywhere: vi.fn(),
        }),
      ),
    );
    expect(host.querySelector('button:enabled[aria-label="Sign out on this device"]')).toBeTruthy();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn’t load sessions",
    );
    expect(read).toHaveBeenCalledTimes(1);
    const retry = pendingRead();
    read.mockReturnValueOnce(retry.promise);
    await act(async () => {
      button("Retry").click();
    });
    expect(host.querySelector("button")).toBeNull();
    await act(async () => retry.resolve({ sessions: [here, other] }));
    vi.mocked(controlPlane.revokeOtherAccountSessions).mockRejectedValueOnce(
      new Error("Could not finish signing out. Try again."),
    );
    read.mockResolvedValueOnce({ sessions: [here] });
    await act(async () => {
      button("Sign out other sessions").click();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "Try again",
    );
    expect(host.textContent).not.toContain(other.name);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
  }
});

it("opens a sign-in notification at the sessions list and refreshes the same account", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const scroll = vi.fn();
  const sessions = [row("here", "Mac", true)];
  vi.mocked(controlPlane.listAccountSessions).mockResolvedValueOnce({ sessions })
    .mockResolvedValueOnce({ sessions: [...sessions, row("away", "Studio")] });
  try {
    await act(() => root.render(createElement(AccountSessionsGroup, {
      active: true, sessionKey: "notice", signOut: vi.fn(), signOutEverywhere: vi.fn(),
    })));
    const group = host.querySelector<HTMLElement>('[aria-label="Sessions and devices"]')!;
    group.scrollIntoView = scroll;
    await act(() => requestAccountSessions("notice"));
    expect(scroll).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("Studio");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("calls a computer that may not be a Mac a computer, and leaves every other row as it was", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const desktop = (id: string, name: string, more = {}): AccountSession => ({ ...row(id, name), kind: "desktop", ...more });
  const sessions = [
    row("here", "Studio Mac", true),
    desktop("linux", "devinbox", { computer: true }),
    desktop("windows", "devin-box", { computer: true }),
    desktop("mac", "Apple Virtual Machine 1", { computer: true }),
    desktop("older-server", "Desk Mac"),
    desktop("nameless", "Mac app"),
    row("browser", "Safari on macOS"),
    { ...row("phone", "iPhone or iPad"), kind: "ios" as const },
  ];
  vi.mocked(controlPlane.listAccountSessions).mockResolvedValueOnce({ sessions });
  try {
    await act(() => root.render(createElement(AccountSessionsGroup, {
      active: true, sessionKey: "computers", signOut: vi.fn(), signOutEverywhere: vi.fn(),
    })));
    const words = Array.from(host.querySelectorAll("span.block"), (line) => line.textContent!)
      .filter((line) => line.includes("Signed in")).map((line) => line.split(" · ")[0]);
    expect(words).toEqual(["Mac", "Computer", "Computer", "Computer", "Mac", "Mac", "Web", "iOS"]);
    for (const { name } of sessions) expect(host.textContent).toContain(name);
    expect(host.querySelector('[aria-label="Sign out devin-box"]')).toBeTruthy();
  } finally {
    act(() => root.unmount());
  }
});
