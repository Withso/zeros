// Pure-function coverage for the permission card's request → copy mapping
// Path-aware permission copy.
//
// The card renders ONE detail row: [icon] [tool label] [detail]. For file
// tools we want the file path (the "file ref") in the detail — shown
// workspace-relative (Claude's file_path is absolute) and fg2/truncated by
// the JSX. These tests lock in:
//   - relativizePath: absolute → repo-relative, with the tricky edge cases
//   - describePermission: Read/Write now yield the path (+ file icon); Bash,
//     Codex edits, and no-path tools are unchanged (no cross-agent regression)
//   - multi-file approvals (Codex applies one patch across several files in a
//     single gate): a count summary — "Apply changes to N files?" / "Edit N
//     files" — replaces a misleading single path; one file keeps the path row

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import { FilePen, FileText, Terminal, Wrench } from "lucide-react";

import {
  describePermission,
  PermissionCard,
  providerRejectOption,
  relativizePath,
} from "../permission-card";
import type { RequestPermissionRequest } from "../../../platform/bridge/agent-events";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { browserConfirmationToPermissionRequest } from "../../browser/browser-confirmation-store";
import { claudeAutoUncheckedGate } from "@zeros/protocol/claude-auto-mode";
import { goOnAskRequest } from "../../../../engine/agents/gateway/tool-approvals";
import { mapApprovalToCanonical } from "../../../../engine/agents/adapters/codex/app-server-adapter";

const CWD = "/Users/x/repos/ws-feverfew";

/** Minimal permission request — only the fields describePermission reads. */
const req = (
  kind: string | null,
  title: string,
  rawInput: Record<string, unknown>,
): RequestPermissionRequest =>
  ({
    sessionId: "s",
    toolCall: { toolCallId: "t", title, kind, status: "pending", rawInput },
    options: [],
  }) as unknown as RequestPermissionRequest;

describe("when a permission runs out", () => {
  const show = (change: Partial<RequestPermissionRequest>, expiryStops?: boolean) => renderToStaticMarkup(createElement(TooltipProvider, null,
    createElement(PermissionCard, { request: { ...req("execute", "Shell", { command: "pnpm test" }), ...change }, expiryStops, onRespond: () => {} })));
  const soon = { expiresAt: Date.now() + 252_000 };
  const mcpTool = { server: "Issues", tool: "create_issue", readOnly: false };

  it.each([["a command", {}], ["a connected tool", { mcpTool }]])("says in the last five minutes what happens then, for %s", (_, change) => {
    expect(show({ ...soon, ...change }, true)).toMatch(/role="timer"[^>]*>.*Stops in 4:1[12]</);
    expect(show({ ...soon, ...change })).toMatch(/role="timer"[^>]*>.*Denies in 4:1[12]</);
  });

  it("shows no time before that, and none where it waits for its answer", () => {
    expect(show({ expiresAt: Date.now() + 15 * 60_000 }, true)).not.toContain("timer");
    expect(show({}, true)).not.toContain("timer");
  });
});

describe("what a remembered approval covers", () => {
  const show = (request: RequestPermissionRequest, project = false) =>
    renderToStaticMarkup(createElement(PermissionCard, {
      request: { ...request, options: [
        { optionId: "chat", name: "Allow for this chat", kind: "allow_always" },
        ...(project ? [{ optionId: "project", name: "Allow for this project: pnpm vitest *", kind: "allow_always_project" as const }] : []),
      ] },
      onRespond: () => {},
    }));

  it.each([true, false])("names the whole Bash scope and shows the complete command once (project %s)", project => {
    const command = "pnpm vitest " + "a".repeat(500) + "\necho done";
    const html = show(req("other", "Bash", { command, description: "Run the tests" }), project);
    expect(html).toContain(">Allow all commands in this chat</span>");
    expect(html.split(command)).toHaveLength(2);
    expect(html).toContain(command + "</pre>");
    expect(html).toContain("overflow-auto");
    expect(html.includes("Allow for this project: pnpm vitest *")).toBe(project);
    expect(html).not.toContain("truncate");
  });

  it("keeps later commands visible across blank lines without changing the request", () => {
    const command = "echo done" + "\n".repeat(61) + "echo next\n \n\t\n  echo last";
    const request = req("other", "Bash", { command });
    expect(show(request)).toContain("echo done\n\necho next\n\n  echo last</pre>");
    expect(request.toolCall.rawInput).toEqual({ command });
  });

  it("wraps at word boundaries before breaking a long argument", () => {
    const html = show(req("other", "Bash", { command: "pnpm vitest --bail=1" }));
    expect(html).toMatch(/<pre[^>]*\bwrap-anywhere\b/);
    expect(html).not.toContain("break-all");
  });

  it.each(["Bash", "PowerShell", "Shell"])("names the all-command scope for %s", title => {
    expect(show(req("other", title, { command: "echo done" }))).toContain(">Allow all commands in this chat</span>");
  });

  it("does not promise all commands for a connected tool with a command argument", () => {
    const html = show(req("other", "mcp__ssh__exec", { command: "echo done" }));
    expect(html).toContain(">Allow for this chat</span>");
    expect(html).not.toContain("Allow all commands");
  });

  it("keeps the chat wording for non-command tools", () => {
    expect(show(req("other", "WebFetch", { url: "https://example.com" }))).toContain(">Allow for this chat</span>");
  });

  it("names only the saved title of a legacy command approval", () => {
    const command = "pnpm test " + "a".repeat(80);
    const title = command.slice(0, 59) + "…";
    const html = show(req("execute", "Run: " + title, { command }));
    expect(html).toContain("Yes, and don&#x27;t ask again for: " + title + "</span>");
    expect(html).not.toContain("Allow all commands");
  });
});

describe("a question of the browser", () => {
  const card = (category: "download" | "external-submit") =>
    renderToStaticMarkup(createElement(PermissionCard, {
      request: browserConfirmationToPermissionRequest({
        id: "confirmation-1", browserSessionId: "browser-1", workspaceId: "workspace-1", conversationId: "chat-1", category, createdAt: 1,
        origin: "https://accounts.google.com.signin.security.check.evil.example", url: "https://accounts.google.com.signin.security.check.evil.example/",
        label: "Download “report.csv” from …signin.security.check.evil.example",
      }),
      onRespond: () => {},
      cwd: CWD,
    }));

  it("shows a download's words whole, and the end of its site beside them", () => {
    const line = /<span class="([^"]*)">Download “report\.csv”/.exec(card("download"))![1]!;
    expect(line).toContain("wrap-anywhere");
    expect(line).not.toContain("truncate");
    expect(card("download")).toContain(">…\u2060signin.security.check.evil.example</span>");
    expect(/<span class="([^"]*)">Download “report\.csv”/.exec(card("external-submit"))![1]).toContain("truncate");
  });
});

describe("relativizePath", () => {
  it("strips the cwd prefix to reveal the in-repo path", () => {
    expect(
      relativizePath(`${CWD}/apps/desktop/src/engine/adapter.ts`, CWD),
    ).toBe("apps/desktop/src/engine/adapter.ts");
  });

  it("tolerates a trailing slash on the cwd", () => {
    expect(relativizePath(`${CWD}/src/a.ts`, `${CWD}/`)).toBe("src/a.ts");
  });

  it("leaves a path that is exactly the cwd untouched", () => {
    expect(relativizePath(CWD, CWD)).toBe(CWD);
  });

  it("does not strip a sibling dir that merely shares the prefix", () => {
    // `${CWD}-other` starts with `${CWD}` textually but is NOT under it.
    const sibling = `${CWD}-other/a.ts`;
    expect(relativizePath(sibling, CWD)).toBe(sibling);
  });

  it("returns absolute paths outside the cwd unchanged", () => {
    expect(relativizePath("/etc/hosts", CWD)).toBe("/etc/hosts");
  });

  it("returns the path unchanged when no cwd is known", () => {
    expect(relativizePath("/etc/hosts", null)).toBe("/etc/hosts");
    expect(relativizePath("/etc/hosts", undefined)).toBe("/etc/hosts");
  });
});

describe("describePermission", () => {
  it.each(["/Users/x/repos/workspace", "/srv/zeros/workspace"])("renders only the Write chip for a native filesystem escalation (%s)", cwd => {
    const request = mapApprovalToCanonical({ zerosSessionId: "session", cwd } as never, {
      permissionId: "permission", method: "item/commandExecution/requestApproval",
      params: { itemId: "write-access", command: "pnpm build --out ../shared/build", cwd,
        additionalPermissions: { network: null, fileSystem: { read: null, write: [cwd + "/../shared/build"] } } },
    } as never);
    const html = renderToStaticMarkup(createElement(PermissionCard, { request, cwd, onRespond: () => {} }));
    expect(html).toContain("Do you want to allow write access outside the workspace?");
    expect(html).toContain("Write · ../shared/build");
    expect(html).not.toContain("pnpm build");
    expect(html).not.toContain("Reads unchanged");
    expect(html).not.toContain("Network unchanged");
    expect(html).toContain(">Allow for this chat</span>");
    expect(html.match(/data-permission-context-item/g)).toHaveLength(1);
    expect(html.match(/<button /g)).toHaveLength(3);
  });
  it("uses only the existing Yes/No rows for an explicit approval, even with stale broad options", () => {
    const request = {
      ...req("execute", "Bash", { command: "rm -rf dist" }),
      requiresExplicitApproval: true,
      useOptionNames: true,
      options: [
        { optionId: "once", name: "Approve", kind: "allow_once" },
        { optionId: "chat", name: "Allow for this chat", kind: "allow_always" },
        { optionId: "project", name: "Allow for this project", kind: "allow_always_project" },
        { optionId: "no", name: "Decline", kind: "reject_once" },
      ],
    } as RequestPermissionRequest;
    const html = renderToStaticMarkup(createElement(PermissionCard, { request, onRespond: () => {} }));
    expect(html.match(/<button /g)).toHaveLength(2);
    expect(html).toContain(">Yes</span>");
    expect(html).toContain(">No</span>");
    expect(html).not.toContain("Allow for this");
    const yes = html.match(/<button\b[^>]*>.*?>Yes<.*?<\/button>/)?.[0];
    expect(yes).not.toContain("↵");
  });
  it("asks whether agents may go on with its own two answers, and starts on the one that changes nothing", () => {
    const title = "Agents passed work on 24 times in 4 minutes without you. Continue?";
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: goOnAskRequest("e", title, "p"), onRespond: () => {} }));
    expect(html.split(title)).toHaveLength(2);
    expect([...html.matchAll(/<button\b.*?<\/button>/g)].map(([button]) => button.replace(/<[^>]+>/g, " ").trim().split(/\s{2,}/))).toEqual([["Continue"], ["Stop here", "↵"]]);
  });
  it("asks about a call Auto mode couldn't check with Approve once or No", () => {
    const request = {
      ...req("other", "Bash", { command: "rm -rf dist" }),
      ...claudeAutoUncheckedGate({ autoModeUnchecked: true }),
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    } as RequestPermissionRequest;
    const html = renderToStaticMarkup(createElement(PermissionCard, { request, onRespond: () => {} }));
    expect(html).toContain(">Auto mode couldn&#x27;t check this</div>");
    expect(html).toContain("rm -rf dist");
    expect(html.match(/<button /g)).toHaveLength(2);
    expect(html).toContain(">Approve once</span>");
    expect(html).not.toContain(">Yes</span>");
    expect(html).not.toContain("don&#x27;t ask again");
    const no = html.match(/<button\b[^>]*>.*?>No<.*?<\/button>/)?.[0];
    expect(no).toContain("↵");
  });
  it("shows Zeros' own Always between the two, and No stays the one that Enter takes", () => {
    const options = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "allow_always", name: "Always allow in web", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
    const show = (change: object) => renderToStaticMarkup(createElement(PermissionCard, { request: { ...req("other", "x", {}), title: "Let this agent hand work to Server?", options, allowLocalPolicies: false, requiresExplicitApproval: true, approveOnce: true, ...change } as RequestPermissionRequest, onRespond: () => {} }));
    const buttons = (html: string) => (html.match(/<button\b.*?<\/button>/gs) ?? []).map(button => button.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
    expect(buttons(show({ offersAlways: true }))).toEqual(["Approve once", "Always allow in web", "No ↵"]);
    // Another agent's card that must be answered once never gets it by naming the option alone.
    expect(buttons(show({}))).toEqual(["Approve once", "No ↵"]);
  });
  it("shows a Read's file (relative) + file icon — the Task 3 fix", () => {
    // Claude Read: kind arrives as "other", file_path is ABSOLUTE.
    const d = describePermission(
      req("other", "Read", {
        file_path: `${CWD}/apps/desktop/src/engine/adapter.ts`,
      }),
      CWD,
    );
    expect(d.detail).toBe("apps/desktop/src/engine/adapter.ts");
    expect(d.label).toBe("Read");
    expect(d.Icon).toBe(FileText);
  });

  it('shows a Write\'s file even though its kind arrives as "other"', () => {
    const d = describePermission(
      req("other", "Write", { file_path: `${CWD}/notes.txt`, content: "hi" }),
      CWD,
    );
    expect(d.detail).toBe("notes.txt");
    expect(d.Icon).toBe(FileText);
  });

  it("reads NotebookEdit's file from notebook_path", () => {
    const d = describePermission(
      req("other", "NotebookEdit", { notebook_path: `${CWD}/nb.ipynb` }),
      CWD,
    );
    expect(d.detail).toBe("nb.ipynb");
    expect(d.Icon).toBe(FileText);
  });

  it("keeps Bash on the command branch (path change does not touch it)", () => {
    const d = describePermission(
      req("execute", "Bash", { command: "rm -rf build" }),
      CWD,
    );
    expect(d.detail).toBe("rm -rf build");
    expect(d.command).toBe("rm -rf build");
    expect(d.Icon).toBe(Terminal);
  });

  it("falls back to no detail when a Codex edit carries no file list", () => {
    // Degradation case: the approval couldn't be correlated to a streamed
    // item (no filePaths), so kind "edit" with only reason/grantRoot → pen,
    // no path. Must stay quiet rather than invent a file.
    const d = describePermission(
      req("edit", "Apply file changes", { reason: "why", grantRoot: "/r" }),
      CWD,
    );
    expect(d.detail).toBeNull();
    expect(d.title).toBe("Do you want to apply this change?");
    expect(d.Icon).toBe(FilePen);
  });

  it("shows the lone file's path for a one-file Codex patch", () => {
    // filePaths of length 1 stands in for the (absent) file_path. No reason
    // here, so the label is the default "Edit"; a supplied reason would win.
    const d = describePermission(
      req("edit", "Apply file changes", {
        filePaths: [`${CWD}/src/only.ts`],
      }),
      CWD,
    );
    expect(d.detail).toBe("src/only.ts");
    expect(d.title).toBe("Do you want to apply this change?");
    expect(d.label).toBe("Edit");
    expect(d.Icon).toBe(FilePen);
  });

  it("summarizes a multi-file Codex patch by count, not a single path", () => {
    const d = describePermission(
      req("edit", "Apply file changes", {
        reason: "why",
        filePaths: [`${CWD}/src/a.ts`, `${CWD}/src/b.ts`, `${CWD}/src/c.ts`],
      }),
      CWD,
    );
    expect(d.title).toBe("Apply changes to 3 files?");
    expect(d.label).toBe("Edit 3 files");
    expect(d.detail).toBeNull();
    expect(d.Icon).toBe(FilePen);
  });

  it("summarizes a multi-file non-edit tool with the tool's verb", () => {
    // e.g. a batched read/grep naming several files in one gate.
    const d = describePermission(
      req("other", "Read", { filePaths: [`${CWD}/a.ts`, `${CWD}/b.ts`] }),
      CWD,
    );
    expect(d.label).toBe("Read 2 files");
    expect(d.detail).toBeNull();
    expect(d.Icon).toBe(FileText);
  });

  it("keeps the neutral wrench for a tool with no file target", () => {
    const d = describePermission(req("other", "mcp__x__do", {}), CWD);
    expect(d.detail).toBeNull();
    expect(d.Icon).toBe(Wrench);
    expect(d.label).toBe("mcp__x__do");
  });

  it("uses a provider-supplied title without changing the underlying tool presentation", () => {
    const request = req("other", "WebFetch", {
      url: "https://example.com",
    }) as RequestPermissionRequest & { title?: string };
    request.title = "Allow network access";
    const d = describePermission(request, CWD);
    expect(d.title).toBe("Allow network access");
    expect(d.label).toBe("WebFetch");
    expect(d.Icon).toBe(Wrench);
  });
});

describe("canonical permission-card variants", () => {
  it("renders workflow copy and pills inside the unchanged shipping card chrome", () => {
    const request: RequestPermissionRequest = {
      sessionId: "s" as never,
      title: "Workflow approval",
      contextItems: ["Find · 8 agents", "Verify · 4", "Synthesize · 1"],
      useOptionNames: true,
      toolCall: {
        toolCallId: "workflow-1",
        title: "Workflow",
        kind: "other",
        status: "pending",
      },
      options: [
        { optionId: "once", name: "Run once", kind: "allow_once" },
        {
          optionId: "chat",
          name: "Always allow in this chat",
          kind: "allow_always",
        },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(PermissionCard, {
        request,
        onRespond: () => {},
      }),
    );

    // The dock card surface; context items sit in bg1 wells with border1.
    expect(html).toContain("border-(--composer-border) bg-bg1-raised");
    expect(html).toContain("border-border1 bg-bg1");
    // Options are plain rows with 18px keycaps, not bordered buttons.
    expect(html).not.toContain("border-border3");
    expect(html).toContain("Workflow approval");
    expect(html).toContain("Find · 8 agents");
    expect(html).toContain("Run once");
    expect(html).toContain("Always allow in this chat");
    expect(html).toContain("Deny");
    expect(html).not.toMatch(
      /blocking request|estimated tokens|large workflow/i,
    );
  });

  it("renders every ordered provider choice even when kinds repeat", () => {
    const request: RequestPermissionRequest = {
      sessionId: "s" as never,
      title: "Command approval",
      useOptionNames: true,
      toolCall: {
        toolCallId: "command-1",
        title: "Run command",
        kind: "execute",
        status: "pending",
        rawInput: { command: "curl https://api.example.com" },
      },
      options: [
        { optionId: "once", name: "Approve once", kind: "allow_once" },
        {
          optionId: "command-rule",
          name: "Approve and remember command rule: curl https://api.example.com",
          kind: "allow_always",
        },
        {
          optionId: "network-rule",
          name: "Approve and allow api.example.com",
          kind: "allow_always",
        },
        { optionId: "decline", name: "Decline", kind: "reject_once" },
        { optionId: "cancel", name: "Cancel", kind: "reject_always" },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(PermissionCard, { request, onRespond: () => {} }),
    );
    for (const label of request.options.map((option) => option.name)) {
      expect(html).toContain(label);
    }
    // Decline and Cancel are distinct rows but share one global rejection
    // shortcut. Only the row that Backspace/Delete actually selects may claim
    // the hint.
    expect(html.match(/data-key-glyph="⌫"/g)).toHaveLength(1);
  });

  it("shows the command as well as provider-authored permission context", () => {
    const request: RequestPermissionRequest = {
      sessionId: "s" as never,
      title: "Command approval",
      contextItems: ["Network · https://api.example.com", "Extra network access"],
      useOptionNames: true,
      allowLocalPolicies: false,
      toolCall: {
        toolCallId: "command-with-network-1",
        title: "Run: curl https://api.example.com",
        kind: "execute",
        status: "pending",
        rawInput: {
          command: "curl https://api.example.com/v1/data",
          cwd: "/repo",
        },
      },
      options: [
        { optionId: "accept", name: "Approve once", kind: "allow_once" },
        { optionId: "decline", name: "Decline", kind: "reject_once" },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(PermissionCard, { request, onRespond: () => {} }),
    );
    expect(html).toContain("Network · https://api.example.com");
    expect(html).toContain("Extra network access");
    expect(html).toContain("curl https://api.example.com/v1/data");
  });

  it("maps the rejection shortcut to the first ordered provider rejection", () => {
    const options: RequestPermissionRequest["options"] = [
      { optionId: "cancel", name: "Cancel", kind: "reject_always" },
      { optionId: "decline", name: "Decline", kind: "reject_once" },
    ];
    expect(providerRejectOption(options, true)?.optionId).toBe("cancel");
    // Compact legacy cards still prefer the non-terminal rejection.
    expect(providerRejectOption(options, false)?.optionId).toBe("decline");
  });
});
