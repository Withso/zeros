import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../../features/agent/use-agent-session";
import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";
import { sidebarPreviewChat, sidebarPreviewText, sidebarWorkspaceDisplayId } from "../sidebar-workspace-preview";

const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const chat = (id: string, folder: string, updatedAt: number, extra: Partial<ChatThread> = {}) =>
  ({ id, folder, updatedAt, title: id, ...extra }) as ChatThread;
const text = (value: string, extra = {}): AgentMessage =>
  ({ id: value, kind: "text", role: "agent", text: value, createdAt: 1, ...extra });

describe("sidebar workspace preview identity", () => {
  it.each([
    ["Personal", "/workspaces/local", null],
    ["organization Local", "/workspaces/org", "organization"],
    ["cloud", cloud, "11111111-1111-4111-8111-111111111111"],
  ])("selects the latest eligible chat for %s without crossing owners", (_name, path, organizationId) => {
    const workspace = { id: "workspace", path, organizationId } as Workspace;
    const latest = chat("latest", path!, 20);
    const rows = [chat("older", path!, 10), latest,
      chat("foreign", "/other", 100), chat("nested", `${path}/nested`, 100),
      chat("archived", path!, 100, { archived: true }),
      chat("terminal", path!, 100, { kind: "terminal" })];
    const ids = ["older", "latest", "foreign", "archived", "terminal"];
    expect(sidebarPreviewChat(workspace, ids, rows)).toBe(latest);
    expect(sidebarPreviewChat({ ...workspace, path: "/other-owner" }, ids, rows)).toBeNull();
    expect(sidebarPreviewChat(workspace, ids, rows)).toBe(latest);
  });

  it("skips Untitled chats only when the caller settles a cloud card", () => {
    const workspace = { id: "workspace", path: cloud, organizationId: "org" } as Workspace;
    const titled = chat("titled", cloud, 10, { title: "Fix the checks" });
    const rows = [titled, chat("untitled", cloud, 30, { title: "Untitled" }), chat("blank", cloud, 20, { title: "" })];
    const ids = ["titled", "untitled", "blank"];
    expect(sidebarPreviewChat(workspace, ids, rows)?.id).toBe("untitled");
    expect(sidebarPreviewChat(workspace, ids, rows, { skipUntitled: true })).toBe(titled);
    expect(sidebarPreviewChat(workspace, ["untitled"], rows, { skipUntitled: true })).toBeNull();
  });

  it("shows the workspace part of a cloud identity, never its owner or VM path", () => {
    expect(sidebarWorkspaceDisplayId({ id: cloud, path: cloud } as Workspace)).toBe("22222222");
    expect(sidebarWorkspaceDisplayId({ id: "W-234", path: "/local" } as Workspace)).toBe("W-234");
  });
});

describe("latest activity preview", () => {
  it("skips a saved Codex warning for all workspace transcripts", () => {
    expect(sidebarPreviewText([text("Useful reply"), {
      id: "notice-turn-warning-0", kind: "error_notice", severity: "warning",
      message: "Warning: Configured service tier ultrafast is not advertised.", recoverable: true, createdAt: 2,
    }])).toBe("Useful reply");
  });
  it("skips hidden reasoning, retracted output, child activity and unsent queued prompts", () => {
    expect(sidebarPreviewText([
      text("Confirmed\n\nreply"), text("thought", { role: "thought" }),
      text("withdrawn", { retracted: true }), text("child", { parentToolId: "parent" }),
      text("later prompt", { role: "user", queued: true }),
    ])).toBe("Confirmed reply");
  });

  it("keeps a ready native tool or failure as the latest activity", () => {
    const tool: AgentMessage = { id: "tool", kind: "tool", toolCallId: "tool", title: "Run workspace tests", toolKind: "execute", status: "in_progress", createdAt: 2, updatedAt: 2 };
    expect(sidebarPreviewText([text("Checking"), tool])).toBe("Run workspace tests");
    expect(sidebarPreviewText([text("Checking"), { ...tool, title: "Bash", rawInput: undefined }])).toBe("Checking");
    expect(sidebarPreviewText([tool, { id: "failure", kind: "error_notice", message: "Could not finish the check", severity: "error", recoverable: false, createdAt: 3 }])).toBe("Could not finish the check");
  });

  it("skips unfinished tool calls once the caller knows no turn is running", () => {
    const tool: AgentMessage = { id: "tool", kind: "tool", toolCallId: "tool", title: "Running python3 -m unittest discover", toolKind: "execute", status: "in_progress", createdAt: 2, updatedAt: 2 };
    const messages = [text("Ran the suite"), tool, { ...tool, id: "queued", toolCallId: "queued", status: "pending" as const }];
    expect(sidebarPreviewText(messages)).toBe("Running python3 -m unittest discover");
    expect(sidebarPreviewText(messages, { settled: true })).toBe("Ran the suite");
    expect(sidebarPreviewText([text("Ran the suite"), { ...tool, status: "completed" }], { settled: true }))
      .toBe("Running python3 -m unittest discover");
    expect(sidebarPreviewText([tool], { settled: true })).toBe("");
  });

  it("does not replace useful activity with native sleep bookkeeping", () => {
    const native = { type: "sleep", id: "native", durationMs: 1000 };
    expect(sidebarPreviewText([text("Reviewing changes"), {
      id: "sleep", kind: "tool", toolCallId: "sleep", nativeToolCallId: "native", title: "Sleep", toolKind: "other", status: "completed", rawInput: native, rawOutput: native, createdAt: 2, updatedAt: 3,
    }])).toBe("Reviewing changes");
  });

  it("bounds plain provider text without interpreting markup and returns an empty fallback", () => {
    expect(sidebarPreviewText([text("<script>example</script>")])).toBe("<script>example</script>");
    expect(sidebarPreviewText([text("x".repeat(20_000))])).toHaveLength(400);
    expect(sidebarPreviewText([])).toBe("");
  });
});

describe("saved questions and plans", () => {
  const tool = { id: "ask", kind: "tool", toolCallId: "ask", title: "AskUserQuestion",
    toolKind: "question", status: "completed", createdAt: 1, updatedAt: 2 } as const;

  it.each(["AskUserQuestion", "request_user_input"])("keeps the words of %s until the next message", title => {
    const answered = { ...tool, title, rawInput: { questions: [{ question: "Which\nAPI?" }, { question: "Next?" }] } };
    expect(sidebarPreviewText([answered], { settled: true })).toBe("Which API?");
    expect(sidebarPreviewText([answered, text("Continuing")])).toBe("Continuing");
  });

  it("uses the first heading or first line without rendering plan markup", () => {
    const plan = { ...tool, title: "ExitPlanMode", toolKind: "switch_mode" } as const;
    const preview = (body: string) => sidebarPreviewText([{ ...plan, rawInput: { plan: body } }]);
    expect(preview("Preface\n## Check **contrast** in [light](url) and `dark` ##\n# Later")).toBe("Check contrast in light and dark");
    expect(preview("\n  - **Add checks**\nNext")).toBe("Add checks");
    expect(sidebarPreviewText([{ ...plan, title: "Expand permissions" }])).toBe("Expand permissions");
  });

  it.each([
    ["Fix the login page.\n\n```bash\n# rm old build\n```", "Fix the login page."],
    ["---\n\nFix **login**.\nMore details", "Fix login."],
    ["```bash\npnpm build\npnpm test\n```", "pnpm build"],
    ["Preface\n\nRelease steps\n-------------\n\n## Later", "Release steps"],
    ["# Use <Button> for **login**", "Use <Button> for login"],
  ])("extracts a plain title from plan blocks in %s", (plan, title) => {
    const saved = { ...tool, title: "ExitPlanMode", toolKind: "switch_mode", rawInput: { plan } } as const;
    expect(sidebarPreviewText([saved])).toBe(title);
  });

  it("preserves the existing title of a connected tool approval", () => {
    const approval = { prompt: "Allow this?", presentation: "one_click_approval" };
    expect(sidebarPreviewText([{ ...tool, title: "Browser use", rawInput: { questions: [approval] } }])).toBe("Browser use");
  });

  it("skips incomplete internal names when older history lacks the input", () => {
    expect(sidebarPreviewText([text("Earlier"), tool])).toBe("Earlier");
    expect(sidebarPreviewText([text("Earlier"), { ...tool, title: "ExitPlanMode", toolKind: "switch_mode" }])).toBe("Earlier");
  });
});
