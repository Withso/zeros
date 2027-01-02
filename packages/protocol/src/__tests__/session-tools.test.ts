import { describe, expect, it } from "vitest";
import { readSessionTools, sessionServerToolAllowed, sessionServerTools, SessionToolsSchema, type SessionTools } from "../session-tools";

const EVERY: SessionTools = {
  servers: [
    { server: "4f0c1a52-1111-4c0e-9a6e-000000000001", name: "Tracker", tools: "read" },
    { server: "handbook", tools: ["search"] },
    { server: "billing", tools: "all" },
  ],
  zeros: {
    notify: "only_when_something",
    openPullRequests: { in: { own: true, also: ["acme/docs", "acme/invoice-mailer"] }, as: "draft" },
    commentOnPullRequests: { on: "any", in: { own: false, also: ["acme/docs"] } },
    drive: "read_and_write",
    startSessions: 3,
  },
};

describe("a session's tools", () => {
  it("takes every choice of the editor, and reads it back unchanged", () => {
    expect(SessionToolsSchema.parse(EVERY)).toEqual(EVERY);
    expect(readSessionTools(JSON.parse(JSON.stringify(EVERY)))).toEqual(EVERY);
    for (const zeros of [
      { notify: "after_every_run" }, { commentOnPullRequests: { on: "starter" } }, { drive: "read" }, { startSessions: 10 },
      { openPullRequests: { in: { own: true, also: [] }, as: "ready" } },
    ]) expect(readSessionTools({ servers: [], zeros })).toEqual({ servers: [], zeros });
  });

  it.each([
    ["an unknown field", { ...EVERY, plugins: [] }],
    ["a server twice", { servers: [{ server: "tracker", tools: "read" }, { server: "tracker", tools: "all" }], zeros: {} }],
    ["no repository", { servers: [], zeros: { openPullRequests: { in: { own: false, also: [] }, as: "draft" } } }],
    ["a repository twice", { servers: [], zeros: { openPullRequests: { in: { own: true, also: ["acme/docs", "Acme/Docs"] }, as: "draft" } } }],
    ["a repository without its owner", { servers: [], zeros: { openPullRequests: { in: { own: true, also: ["docs"] }, as: "draft" } } }],
    ["no sessions at all", { servers: [], zeros: { startSessions: 0 } }],
  ])("isn't saved with %s", (_what, value) => {
    expect(SessionToolsSchema.safeParse(value).success).toBe(false);
  });

  it("leaves out only the tools an older reader doesn't understand", () => {
    expect(readSessionTools({
      servers: [
        { server: "tracker", tools: "only_mine" },
        { server: "ledger", tools: "all", except: ["delete_all"] },
        { server: "handbook", tools: ["search"] },
      ],
      zeros: {
        notify: "weekly",
        openPullRequests: { in: { own: true, also: [] }, as: "draft", label: "robot" },
        commentOnPullRequests: { on: "author", in: { own: true, also: [] } },
        startSessions: 50,
        sendMail: "anybody",
        drive: "read",
      },
    })).toEqual({ servers: [{ server: "handbook", tools: ["search"] }], zeros: { drive: "read" } });
  });

  it.each([undefined, null, "", "{}", [], {}, { servers: [] }, { zeros: {} }, { ...EVERY, except: ["billing"] }, { servers: { billing: "all" }, zeros: {} }])(
    "reads %j as a list without tools, never as no list", value => {
      expect(readSessionTools(value)).toEqual({ servers: [], zeros: {} });
    });

  it("takes no tool from an object's own machinery", () => {
    const value = JSON.parse('{"servers":[],"zeros":{"__proto__":{"drive":"read_and_write"}}}') as unknown;
    expect(readSessionTools(value).zeros.drive).toBeUndefined();
  });

  it("gives a server's tools by its ID, and nothing of a server it doesn't name once", () => {
    expect(sessionServerTools(EVERY, "4f0c1a52-1111-4c0e-9a6e-000000000001")).toBe("read");
    expect(sessionServerTools(EVERY, "Tracker")).toBeNull();
    expect(sessionServerTools(readSessionTools({ servers: [{ server: "tracker", tools: "read" }, { server: "tracker", tools: "all" }], zeros: {} }), "tracker")).toBeNull();
  });

  it("counts a tool as reading only when its server says so", () => {
    expect(sessionServerToolAllowed("all", "create", false)).toBe(true);
    expect(sessionServerToolAllowed("read", "list", true)).toBe(true);
    expect(sessionServerToolAllowed("read", "create", false)).toBe(false);
    expect(sessionServerToolAllowed(["create"], "create", false)).toBe(true);
    expect(sessionServerToolAllowed(["create"], "list", true)).toBe(false);
    expect(sessionServerToolAllowed([], "list", true)).toBe(false);
  });
});
