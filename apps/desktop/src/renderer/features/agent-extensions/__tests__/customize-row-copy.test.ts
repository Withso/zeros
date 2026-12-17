import { describe, expect, it } from "vitest";

import { importOfferText, memberUseLocked, removedToastText, rowDot, rowStatusText, showGatewayError } from "../customize/customize-redesign";
import { GATEWAY_PAUSED } from "../customize/mcp-view-sources";
import { attentionText, statusPill } from "../customize/mcp-drawer-model";
import { statusLine } from "../customize/mcp-server-drawer";
import type { McpConnectionView } from "../mcp-connection-view";
import type { RawServer } from "../mcp-server-model";

const http: RawServer = { name: "docs", transport: "http", url: "https://docs.example/mcp" };
const view = (tone: McpConnectionView["tone"], extra: Partial<McpConnectionView> = {}): McpConnectionView =>
  ({ label: "x", hint: "", tone, ...extra });
const row = (status: McpConnectionView, server: RawServer = http, toolCount?: number) =>
  ({ status, tone: status.tone, server, ...(toolCount ? { toolCount } : {}) });

describe("row and drawer copy (Cust-MCP-Signin #3, Set-Prop-customize-mcp)", () => {
  it("names each kind of problem once", () => {
    expect(attentionText(row(view("warning", { action: "connect" })))).toBe("Sign-in needed");
    expect(attentionText(row(view("error", { problem: "rejected" })))).toBe("API key rejected");
    expect(attentionText(row(view("error", { problem: "tools" })))).toBe("Connected, but tools didn’t load");
    expect(attentionText(row(view("error", { problem: "unreachable" })))).toBe("Couldn’t reach the server");
    expect(attentionText(row(view("error")))).toBe("Couldn’t reach the server");
  });

  it("names why a sign-in can't be used: expired, needs a client identity (D33), not allowed from the cloud (D34)", () => {
    expect(attentionText(row(view("warning", { action: "connect", signIn: "expired" })))).toBe("Sign-in expired");
    expect(attentionText(row(view("warning", { action: "connect", signIn: "client" })))).toBe("Needs a client identity");
    expect(attentionText(row(view("warning", { action: "connect", signIn: "redirect" })))).toBe("Sign-in not allowed from Zeros cloud");
    expect(rowStatusText(row(view("warning", { action: "connect", signIn: "expired" })))).toBe("Sign-in expired");
    expect(statusPill(row(view("warning", { action: "connect", signIn: "client" })))).toBe("Not signed in");
  });

  it("asks each member to sign in with their own account, and a moved server once for cloud chats (Cust-MCP-Scope #3, Roles #3, RunsIn #4)", () => {
    const connect = row(view("warning", { action: "connect" }));
    expect(attentionText({ ...connect, storage: "cloud", owner: "organization" })).toBe("Sign in with your account");
    expect(attentionText({ ...connect, storage: "cloud", owner: "user", movedToCloud: true })).toBe("Sign in once for cloud chats");
    // Myself without a move, and This computer, keep the plain words.
    expect(attentionText({ ...connect, storage: "cloud", owner: "user" })).toBe("Sign-in needed");
    expect(attentionText({ ...connect, storage: "local" })).toBe("Sign-in needed");
    expect(rowStatusText({ ...connect, storage: "cloud", owner: "organization" })).toBe("Sign in with your account");
  });

  it("says where a Zeros server works when this computer and the cloud differ (U1, Cust-MCP-Signin #3)", () => {
    const works = view("success", { label: "Connected" });
    const refused = view("error", { problem: "rejected" });
    const unreachable = view("error", { problem: "unreachable" });
    const place = (cloud: McpConnectionView, thisComputer?: McpConnectionView) =>
      ({ ...row(cloud), tone: [cloud, thisComputer].some((item) => item?.tone === "error") ? "error" as const : cloud.tone, storage: "cloud" as const, owner: "user" as const,
        ...(thisComputer ? { thisComputer } : {}) });
    expect(attentionText(place(refused, works))).toBe("Works on this computer · cloud: access refused");
    expect(rowStatusText(place(refused, works))).toBe("Works on this computer · cloud: access refused");
    expect(statusLine(place(refused, works))).toBe("Works on this computer · cloud: access refused");
    expect(attentionText(place(works, unreachable))).toBe("Works in the cloud · this computer: couldn’t reach the server");
    expect(attentionText(place(view("warning", { action: "connect", signIn: "expired" }), unreachable)))
      .toBe("This computer: couldn’t reach the server · cloud: sign-in expired");
    // The same problem in both places, or no data from this computer, reads as before.
    expect(attentionText(place(refused, refused))).toBe("API key rejected");
    expect(attentionText(place(refused))).toBe("API key rejected");
    expect(rowStatusText({ ...place(works, works), toolCount: 12 })).toBe("12 tools");
  });

  it("says a server is off in this repository (Cust-MCP-Repo-view #2, #3)", () => {
    const off = { ...row(view("success", { label: "Connected" })), notUsedHere: true };
    expect(statusLine(off)).toBe("Off in this repository");
    // A repository view's row follows its origin: "Acme · off in this repository".
    expect(rowStatusText(off)).toBe("off in this repository");
  });

  it("gives the drawer header a one or two word pill", () => {
    expect(statusPill(row(view("success")))).toBe("Connected");
    expect(statusPill(row(view("error", { problem: "protocol" })))).toBe("Error");
    expect(statusPill(row(view("warning", { action: "connect" })))).toBe("Not signed in");
    expect(statusPill(row(view("neutral"), { name: "fs", command: "npx" }))).toBe("Starts with each chat");
    expect(statusPill(row(view("neutral"), { ...http, enabled: false }))).toBe("Off");
  });

  it("says a command server starts with each chat, with its last tool count", () => {
    const stdio: RawServer = { name: "fs", command: "npx" };
    expect(rowStatusText(row(view("neutral"), stdio))).toBe("Starts with each chat");
    expect(rowStatusText(row(view("neutral"), stdio, 6))).toBe("6 tools · starts with each chat");
    expect(rowStatusText(row(view("warning", { action: "connect" })))).toBe("Sign-in needed");
    expect(rowStatusText(row(view("success", { label: "Connected" }), http, 1))).toBe("1 tool");
  });

  it("offers what other tools have on first run", () => {
    const found = (name: string, tool: string) => ({ server: { name }, source: `From ${tool}` });
    expect(importOfferText([found("figma", "Cursor"), found("sentry", "Claude Code"), found("postgres", "Cursor"), found("context7", "Claude Code")]))
      .toEqual({ title: "4 servers found in Cursor and Claude Code", names: "figma, sentry, postgres, context7" });
    expect(importOfferText([found("a", "Cursor")]).title).toBe("1 server found in Cursor");
  });

  it("says Off for you on an organization row your own off copy keeps off, its switch fixed (D57)", () => {
    expect(rowStatusText({ ...row(view("success")), memberOff: true })).toBe("Off for you");
    expect(memberUseLocked({ server: http, cloud: { required: false }, offByCopy: true })).toBe(true);
    expect(memberUseLocked({ server: http, cloud: { required: false } })).toBe(false);
    expect(memberUseLocked({ server: http, cloud: { required: true } })).toBe(true);
    expect(memberUseLocked({ server: { ...http, enabled: false }, cloud: {} })).toBe(true);
  });

  it("says where a removed server was removed from (Cust-MCP-Accounts #4)", () => {
    const server: RawServer = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
    expect(removedToastText({ server, storage: "cloud", owner: "user" }, "Acme")).toBe("Linear removed from all your computers and cloud chats");
    expect(removedToastText({ server, storage: "cloud", owner: "organization" }, "Acme")).toBe("Linear removed for everyone in Acme");
    expect(removedToastText({ server, storage: "cloud", owner: "user", repository: "acme/app" }, "Acme")).toBe("Linear removed from acme/app");
    expect(removedToastText({ server, storage: "local" }, "Acme")).toBe("Linear removed from this computer");
    expect(removedToastText({ server, storage: "local", repoRoot: "/src/app" }, "Acme")).toBe("Linear removed from this checkout");
    expect(removedToastText({ server: { name: "my-tool", command: "npx" }, storage: "local" }, null)).toBe("my-tool removed from this computer");
  });
});

describe("the status dot before every row's status (G1)", () => {
  it("is grey for a quiet row, found or inherited, and toned for the rest", () => {
    // Off, From Cursor, Needs connection, Starts with each chat: grey (Cust-MCP-Scope #2, Cust-MCP-Repos #3).
    expect(rowDot(row(view("neutral")))).toBe("bg-fg3");
    const found: Parameters<typeof rowDot>[0] & { storage: string } = { ...row(view("neutral")), storage: "found" };
    expect(rowDot(found)).toBe("bg-fg3");
    expect(rowDot(row(view("success")))).toBe("bg-green-text");
    expect(rowDot(row(view("warning")))).toBe("bg-yellow-text");
    expect(rowDot(row(view("error")))).toBe("bg-red-text");
  });

  it("is amber while a sign-in waits or the gateway is paused, and grey on saved settings", () => {
    expect(rowDot(row(view("neutral")), { waiting: true })).toBe("bg-yellow-text");
    expect(rowDot({ ...row(GATEWAY_PAUSED), status: GATEWAY_PAUSED })).toBe("bg-yellow-text");
    expect(rowDot(row(view("success")), { saved: true })).toBe("bg-fg3");
  });
});

describe("the gateway error row (Cust-MCP-Page-states #3)", () => {
  it("shows in This computer whenever the engine reports one, even with only command servers", () => {
    expect(showGatewayError("local", "listen EADDRINUSE")).toBe(true);
    expect(showGatewayError("local", null)).toBe(false);
    expect(showGatewayError("user", "listen EADDRINUSE")).toBe(false);
    expect(showGatewayError("repo:1", "listen EADDRINUSE")).toBe(false);
  });
});
