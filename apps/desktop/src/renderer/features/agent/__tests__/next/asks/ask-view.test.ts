import { describe, expect, it } from "vitest";
import { claudeRuleName, chatApprovalName, mapCodexApprovalToPermission } from "@zeros/protocol/agent-approvals";
import { claudeAutoUncheckedGate } from "@zeros/protocol/claude-auto-mode";
import { cursorToolApprovalPermission } from "@zeros/protocol/cursor-tool-approval";
import path from "node:path";
import type { RequestPermissionRequest } from "../../../../../platform/bridge/agent-events";
import { browserConfirmationToPermissionRequest } from "../../../../browser/browser-confirmation-store";
import { agentControlConfirmationToPermissionRequest } from "../../../../agent-control/agent-control-confirmation-store";
import { askFile, isGrave, permissionView, toolTitle } from "../../../next/asks/ask-view";
import { farView, placeCommandView, pullRequestView } from "../../../next/asks/far-view";

const cwd = "/work/ledger";
const see = (request: unknown) => permissionView(request as RequestPermissionRequest, { cwd });
/** The app itself asks. */
const app = (request: unknown) => permissionView(request as RequestPermissionRequest, { cwd, native: true });
const claude = (tool: string, rawInput: object, more: object = {}) => ({
  sessionId: "s", toolCall: { toolCallId: "t", title: tool, kind: "other", rawInput, status: "pending" },
  options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "allow_always", name: chatApprovalName(tool, (rawInput as { command?: string }).command), kind: "allow_always" },
    { optionId: "allow_project", name: claudeRuleName("project", []), kind: "allow_always_project" }, { optionId: "reject_once", name: "Deny", kind: "reject_once" }], ...more,
});
const codex = (method: string, params: object, files: string[] = []) => mapCodexApprovalToPermission({ zerosSessionId: "s", cwd, fileEditPathsByItemId: new Map([["i", files]]) },
  { method, params: { itemId: "i", cwd, ...params } } as never, { path: path.posix, newId: () => "i" });
const run = (command: string, more: object = {}) => codex("item/commandExecution/requestApproval", { command, ...more });
const cursor = (request: object) => cursorToolApprovalPermission({ toolCallId: "t", ...request }, { sessionId: "s", toolCallId: "p" })!;
const command = (text: string) => ({ kind: "command", text });
const files = (...list: object[]) => ({ kind: "files", files: list });

describe("a command", () => {
  it("is shown with what it is for", () => {
    expect(see(claude("Bash", { command: "pnpm test", description: "Run the team's tests." }))).toEqual({ title: "Run this command?", thing: command("pnpm test"), line: "Run the team’s tests", details: [] });
  });

  it("isn't said twice", () => {
    expect(see(run("pnpm test")).line).toBeNull();
    expect(see(claude("Bash", { command: "pnpm test" })).line).toBeNull();
    const long = `node scripts/export.mjs ${"--month 2026-01 ".repeat(12)}`;
    expect(see(run(long)).line).toBeNull();
    expect(see({ ...claude("Run pnpm test", { CommandLine: "pnpm test" }), toolCall: { toolCallId: "t", title: "Run pnpm test", kind: "execute", rawInput: { CommandLine: "pnpm test" } } })).toMatchObject({ title: "Run this command?", thing: command("pnpm test"), line: null });
  });

  it("keeps a command as it is, and shows what could hide a part of it", () => {
    expect(see(claude("Bash", { command: "echo 'don't'\n\n\n\n\nrm -rf /tmp/x" })).thing).toEqual(command("echo 'don't'\n\nrm -rf /tmp/x"));
    expect(see(claude("Bash", { command: "echo \u202Etxt.exe\u001b[2K" })).thing).toEqual(command("echo \\u202etxt.exe\\u001b[2K"));
  });

  it("says what more it may do, next to what it is for", () => {
    expect(see(run("curl https://rates.example", { networkApprovalContext: { host: "rates.example", protocol: "https" } })).line).toBe("rates.example");
    expect(see(run("make", { reason: "Build it", additionalPermissions: { network: { enabled: true }, fileSystem: { read: ["../shared"], write: [] } } })).line).toBe("Build it · with network access · reads ../shared");
    expect(see(run("make", { cwd: `${cwd}/app` })).line).toBe("in app");
    expect(see(run("cp a ../shared/", { reason: "Share it", additionalPermissions: { fileSystem: { write: ["/work/shared"] } } }))).toMatchObject({ title: "Write outside the workspace?", thing: command("cp a ../shared/"), line: "Share it · into ../shared" });
  });

  it("leaves out nothing of what more it may do", () => {
    const more = (fileSystem: object, rest: object = {}) => see(run("make", { additionalPermissions: { fileSystem }, ...rest }));
    const to = (access: string, path: object) => ({ entries: [{ access, path }] }), special = (kind: string, rest: object = {}) => ({ type: "special", value: { kind, ...rest } });
    expect(more(to("write", special("root")))).toMatchObject({ title: "Write outside the workspace?", line: "into every folder" });
    expect([special("minimal"), special("project_roots"), special("project_roots", { subpath: "app" }), special("tmpdir"), special("slash_tmp"), special("unknown", { path: "/odd" }), special("later")].map(path => more(to("read", path)).line))
      .toEqual(["reads the system’s files", "reads the workspace", "reads the workspace/app", "reads the temporary folder", "reads /tmp", "reads /odd", 'reads {"type":"special","value":{"kind":"later"}}']);
    expect(more({ write: ["/a", "/b", "/c", "/d", "/e", "/f", "/g", "/etc"] }).line).toBe("into /a, /b, /c, /d, /e, /f, /g, /etc");
    expect(more({ write: [`${cwd}/app`] })).toMatchObject({ title: "Run this command?", line: "into app" });
    expect(more(to("deny", { type: "path", path: "/work/b" })).line).toBe("except /work/b");
  });

  it("says it when nobody knows the command", () => {
    const without = (more: object) => see(codex("item/commandExecution/requestApproval", { command: null, ...more }));
    expect(without({ reason: "Do it" })).toEqual({ title: "Run this command?", thing: null, line: "Do it · It doesn’t say which command", details: [] });
    expect(without({ networkApprovalContext: { host: "a.example", protocol: "https" } })).toMatchObject({ title: "Open this website?", thing: { kind: "site", address: "a.example" }, line: null });
    expect(without({ networkApprovalContext: { host: "a.example", protocol: "https" }, additionalPermissions: { fileSystem: { write: ["/etc"] } } })).toMatchObject({ title: "Write outside the workspace?", thing: files({ name: "etc", where: "/", folder: true }), line: "a.example" });
  });

  it("shows what else its tool was given", () => {
    expect(see(claude("Bash", { command: "ls", timeout: 9000, dangerouslyDisableSandbox: true })).details).toEqual([["dangerouslyDisableSandbox", "true"]]);
  });

  it("says who wants the yes", () => {
    expect(see(run("git push", { kind: "humanCommand", reason: "Push the release" }))).toMatchObject({ title: "Your organization asks first", line: "Push the release" });
    expect(see(claude("Bash", { command: "rm -rf dist" }, claudeAutoUncheckedGate({ autoModeUnchecked: true }))).title).toBe("Auto couldn’t check this");
    expect(see(cursor({ kind: "shell", command: "rm -rf dist", workingDirectory: cwd, reason: "Deletes files" }))).toMatchObject({ title: "Auto would block this", line: "Deletes files" });
    expect(see(run("y", { kind: "writeStdin", reason: "Answer the installer" }))).toMatchObject({ title: "Type into the terminal?", line: "Answer the installer" });
  });

  it("says what happens to a file even when Auto would block it", () => {
    expect(see(cursor({ kind: "delete", path: `${cwd}/src/old.ts` }))).toMatchObject({ title: "Delete this file?", thing: files({ name: "old.ts", where: "src" }), line: "Auto would block this" });
    expect(see(claude("Edit", { file_path: `${cwd}/a.ts` }, claudeAutoUncheckedGate({ autoModeUnchecked: true })))).toMatchObject({ title: "Apply this change?", line: "Auto couldn’t check this" });
    expect(see(cursor({ kind: "read", path: "/work/shared/rates.json" }))).toMatchObject({ title: "Read this file?", thing: files({ name: "rates.json", where: "/work/shared" }) });
  });
});

describe("files and pages", () => {
  it("names every file", () => {
    const view = see(codex("item/fileChange/requestApproval", {}, [`${cwd}/src/due.ts`, `${cwd}/total.ts`, "/etc/hosts"]));
    expect(view).toMatchObject({ title: "Apply 3 changes?", thing: files({ name: "due.ts", where: "src" }, { name: "total.ts" }, { name: "hosts", where: "/etc" }), line: null });
  });

  it("shows the lines of a change", () => {
    expect(see(cursor({ kind: "write", path: `${cwd}/due.ts`, diff: "-a\n+b" })).thing).toEqual({ kind: "files", files: [{ name: "due.ts" }], diff: "-a\n+b" });
  });

  it("says it when nobody knows the files, or when more is given than this change", () => {
    expect(see(codex("item/fileChange/requestApproval", { reason: "Fix the date" }))).toMatchObject({ thing: null, line: "Fix the date · It doesn’t say which files" });
    expect(see(codex("item/fileChange/requestApproval", { grantRoot: "/work/shared" }, ["/work/shared/a"])).line).toBe("then everything in /work/shared");
  });

  it("shows the address of a page and what it is read for", () => {
    expect(see(claude("WebFetch", { url: "https://docs.example/rates?day=1", prompt: "Find today's rate" }))).toMatchObject({ title: "Open this page?", thing: { kind: "site", address: "docs.example/rates?day=1" }, line: "Find today’s rate" });
  });

  it("shows the folders of wider rights, and every other right with them", () => {
    const wider = (permissions: object, reason = "Write there") => see(codex("item/permissions/requestApproval", { reason, permissions }));
    expect(wider({ fileSystem: { write: ["../shared"] } })).toEqual({ title: "Write outside the workspace?", thing: files({ name: "shared", where: "/work", folder: true }), line: "Write there", details: [] });
    expect(["Write into the shared folder", "write to ../shared"].map(reason => wider({ fileSystem: { write: ["../shared"] } }, reason).line)).toEqual([null, null]);
    expect(wider({ fileSystem: { write: ["../shared"] } }, "Write into the shared folder and run it").line).toBe("Write into the shared folder and run it");
    expect(wider({ network: { enabled: true }, fileSystem: { entries: [{ access: "write", path: { type: "path", path: "/work/a" } }, { access: "read", path: { type: "path", path: "/work/b" } }] } }).line).toBe("Write there · with network access · reads /work/b");
    expect(wider({ network: { enabled: true } })).toMatchObject({ title: "Allow network access?", thing: null, line: "Write there" });
    const entry = (access: string, path: object) => ({ access, path });
    expect(wider({ fileSystem: { write: ["../shared"], entries: [entry("write", { type: "special", value: { kind: "root" } })] } }).thing).toEqual(files({ name: "shared", where: "/work", folder: true }, { name: "Every folder", folder: true }));
    expect(wider({ fileSystem: { entries: [entry("write", { type: "path", path: "/work/a" }), entry("deny", { type: "path", path: "/work/b" }), entry("none", { type: "glob_pattern", pattern: "**/.env" })] } })).toMatchObject({ thing: files({ name: "a", where: "/work", folder: true }), line: "Write there · except /work/b, **/.env" });
  });

  it.each([["/rates.json", { name: "rates.json", where: "/" }], ["C:\\data\\rates.json", { name: "rates.json", where: "C:\\data" }], ["./src/a.ts", { name: "a.ts", where: "src" }], ["/work/shared/", { name: "shared", where: "/work" }], ["/", { name: "/" }]])("reads %s", (at, file) => {
    expect(askFile(at)).toEqual(file);
  });
});

describe("a connection", () => {
  const ask = (more: object, rawInput: object = {}) => ({ sessionId: "s", toolCall: { toolCallId: "m", title: "Create issue", kind: "other", rawInput }, options: [], title: "Issues wants to create an issue", contextItems: ["Create issue", "Can make changes"], mcpTool: { server: "Issues", tool: "create_issue", readOnly: false, ...more } });

  it("says what it does, with all its values, and for whom", () => {
    expect(see(ask({ account: "robin@acme.test", origin: "https://mcp.issues.example" }, { title: "It fails", labels: ["dates", 2], link: "https://a.example", nested: { toString: "off" }, none: null }))).toEqual({
      title: "Create an issue?", sign: { name: "Issues", url: "https://mcp.issues.example" }, line: "Can make changes", details: [["Account", "robin@acme.test"]],
      thing: { kind: "values", values: [["title", "It fails"], ["labels", "dates, 2"], ["link", "a.example"], ["nested", '{"toString":"off"}'], ["none", "null"]] },
    });
  });

  it.each([
    ["a command", "prod_server__exec", { host: "prod-1", command: "rm -rf /srv/data" }],
    ["a payment", "flights__book", { origin: "LIS", category: "economy", price: 420 }],
    ["a workflow", "ci__start", { workflowName: "deploy", target: "production" }],
    ["a simulator", "iot__unlock", { kind: "device", subjectId: "front door", description: "iPhone" }],
    ["a page", "hooks__add", { url: "x.example", event: "push" }],
    ["a file", "drive__share_file", { file_path: "/work/ledger/a.csv", with: "everybody" }],
  ])("shows its name and all its values when they look like %s", (_, tool, given) => {
    const { sign, line, thing } = see(claude(`mcp__${tool}`, given)), server = tool.split("__")[0];
    expect([sign, line, thing]).toEqual([{ name: server }, server, { kind: "values", values: Object.entries(given).map(([name, value]) => [name, String(value)]) }]);
    // Another agent names it without the sign of a connection.
    expect(see(claude(tool, given))).toMatchObject({ title: "Allow this?", line: expect.stringContaining(`Tool: ${tool}`), thing: { values: expect.arrayContaining([Object.entries(given)[0]!.map(String)]) } });
  });

  it("has no panel without values and no line when it only reads", () => {
    expect(see(ask({ readOnly: true }))).toMatchObject({ thing: null, line: null, details: [] });
  });

  it("is a connection too when Claude or Cursor asks by themselves", () => {
    expect(see(claude("mcp__issue_tracker__list_issues", { state: "open" }))).toMatchObject({ title: "List issues?", sign: { name: "issue_tracker" }, thing: { values: [["state", "open"]] }, line: "issue_tracker" });
    expect(see(cursor({ kind: "mcp", serverName: "Issues", toolName: "delete_project", args: { id: "old" } }))).toMatchObject({ title: "Delete a project?", line: "Auto would block this · Can make changes" });
    expect(toolTitle("Issues", "sync")).toBe("Use sync?");
  });
});

describe("the browser and a simulator", () => {
  const browser = (category: string, label: string) => browserConfirmationToPermissionRequest({ id: "b", browserSessionId: "b", conversationId: "c", category, label, origin: "https://shop.example" } as never);
  const at = (category: string, label: string) => { const { title, thing, line } = app(browser(category, label)); return [title, thing?.kind === "files" ? thing.files[0] : thing?.kind === "site" ? thing.address : thing, line]; };

  it.each<[category: string, label: string, title: string, thing: string | { name: string; where: string } | null, line: string | null]>([
    ["navigation", "Allow Browser use to access https://shop.example?", "Open this website?", "shop.example", null],
    ["authentication", "Sign in", "Sign in here?", "shop.example", null],
    ["authentication", "Enter a password", "Sign in here?", "shop.example", "Button: Enter a password"],
    ["payment", "Pay 42.00", "Pay 42.00?", "shop.example", null],
    ["payment", "Pay $1,299.00", "Pay $1,299.00?", "shop.example", null],
    ["payment", "Pay 42,00 €", "Pay 42,00 €?", "shop.example", null],
    ["payment", "Subscribe for $9.99", "Pay $9.99?", "shop.example", "Button: Subscribe for $9.99"],
    ...["Subscribe for $9.99 a month", "Buy now, save $20", "Pay in 4 parts of $25.00", "Add a tip of $5", "Free over $50, buy now", "Order 2024.10 edition", "Buy 2024.10", "Pay"].map((label): [string, string, string, string, string] => ["payment", label, "Pay here?", "shop.example", `Button: ${label}`]),
    ["payment", "Buy 3 tickets", "Pay here?", "shop.example", "Button: Buy 3 tickets"],
    ["payment", "Pay $5.00 now, then $50.00", "Pay here?", "shop.example", "Button: Pay $5.00 now, then $50.00"],
    ["publishing", "Publish", "Make this public?", "shop.example", "Button: Publish"],
    ["destructive", "Delete project", "Delete this?", "shop.example", "Button: Delete project"],
    ["external-submit", "Submit this form", "Send this form?", "shop.example", "Button: Submit this form"],
    ["download", "Download “a.csv” from shop.example", "Download this file?", { name: "a.csv", where: "from shop.example" }, null],
    ["download", "Download “a.csv” and 2 more files from shop.example", "Download 3 files?", { name: "a.csv", where: "from shop.example" }, "and 2 more files"],
    ["file-upload", "Choose file: a (1).csv (812 bytes)", "Upload this file?", { name: "a (1).csv", where: "to shop.example" }, null],
    ["file-upload", "Upload a.csv", "Upload this file?", { name: "a.csv", where: "to shop.example" }, null],
    ["browser-permission", "Allow clipboard read for https://shop.example", "Allow the clipboard?", "shop.example", null],
    ["browser-permission", "Allow geolocation for https://shop.example", "Allow geolocation?", "shop.example", null],
  ])("%s, %s", (category, label, title, thing, line) => {
    expect(at(category, label)).toEqual([title, thing, line]);
  });

  it("knows what an Enter must not answer", () => {
    expect(["payment", "destructive", "publishing", "navigation", "download"].map(category => isGrave(browser(category, "x")))).toEqual([true, true, true, false, false]);
  });

  it("names the simulator", () => {
    const device = (kind: string) => app(agentControlConfirmationToPermissionRequest({ id: "d", conversationId: "c", kind, agent: "claude", subject: "iPhone 17 Pro", subjectId: "iOS 26.2" } as never));
    expect([device("device"), device("device-boot")].map(({ title, line }) => [title, line])).toEqual([["Use iPhone 17 Pro?", "iOS 26.2"], ["Start iPhone 17 Pro?", "iOS 26.2"]]);
  });

  it("shows where Claude goes in the person's own browser", () => {
    const chrome = (title: string, rawInput: object) => see({ sessionId: "s", title: "Claude in Chrome wants to use your browser", toolCall: { toolCallId: "t", title, kind: "mcp", rawInput }, options: [] });
    expect(chrome("Claude in Chrome", {})).toEqual({ title: "Use your browser?", thing: null, line: null, details: [] });
    expect(chrome("Navigate", { url: "https://a.example/b", tab: 2 })).toEqual({ title: "Use your browser?", thing: { kind: "values", values: [["url", "a.example/b"], ["tab", "2"]] }, line: "Navigate", details: [] });
    expect(chrome("Navigate", { url: "https://a.example/b" }).thing).toEqual({ kind: "site", address: "a.example/b" });
  });
});

describe("anything else", () => {
  it("shows a workflow with its parts", () => {
    expect(see({ sessionId: "s", title: "Workflow approval", contextItems: ["Look · 3 agents", "Check"], toolCall: { toolCallId: "w", title: "Workflow", kind: "other", rawInput: { workflowName: "dates", description: "Find every date" } }, options: [] }))
      .toEqual({ title: "Run this workflow?", thing: { kind: "values", values: [["Look", "3 agents"], ["Check", ""]] }, line: "Find every date", details: [] });
  });

  it("shows all that an unknown tool was given", () => {
    expect(see(claude("Teleport", { to: "moon", file_path: "/a", description: "Go there" }))).toMatchObject({ title: "Allow this?", thing: { values: [["to", "moon"], ["file_path", "/a"]] }, line: "Tool: Teleport · Go there" });
  });
});

describe("another computer", () => {
  it.each([
    ["Run command: pnpm test\nIn: .\nAgent's description: Run the tests", "Run this command?", { kind: "command", text: "pnpm test" }, "Run the tests"],
    ["Bash: pnpm test\nIn: ./app\nNetwork · https://a.example", "Run this command?", { kind: "command", text: "pnpm test" }, "in app · a.example"],
    ["Edit: ./src/due.ts", "Apply this change?", { kind: "files", files: [{ name: "due.ts", where: "src" }] }, null],
    ["Edit: ./a, b.ts, ~/c.ts", "Apply 2 changes?", { kind: "files", files: [{ name: "a, b.ts" }, { name: "c.ts", where: "~" }] }, null],
    ["Read: ~/shared/rates.json", "Read this file?", { kind: "files", files: [{ name: "rates.json", where: "~/shared" }] }, null],
    ["WebFetch: https://a.example/b", "Open this page?", { kind: "site", address: "a.example/b" }, null],
    ['Issues · create_issue: {"title":"It fails"}', "Create an issue?", { kind: "values", values: [["title", "It fails"]] }, null],
    ["Issues · create_issue: {}\ncreate_issue\nCan make changes\nAgent's description: Issues wants to create an issue", "Create an issue?", null, "Can make changes"],
    ["mcp__prod_server__exec: rm -rf /srv/data", "Use exec?", { kind: "text", text: "rm -rf /srv/data" }, "prod_server"],
    ["Bash: set -e\u240arm -rf x\nAgent's description: Auto mode would block this command\nAgent's description: Clean up", "Auto would block this", { kind: "command", text: "set -e\nrm -rf x" }, "Clean up"],
    ["Edit: ./a.ts\nAgent's description: Auto mode couldn't check this", "Apply this change?", { kind: "files", files: [{ name: "a.ts" }] }, "Auto couldn’t check this"],
    ['Tool: {"permissions":{"fileSystem":{"write":["/work/shared"]}},"reason":"Write there"}\nAgent\'s description: Write there\nAgent\'s description: Permission: Write there', "Write outside the workspace?", { kind: "files", files: [{ name: "shared", where: "/work", folder: true }] }, "Write there"],
    ['Tool: {"permissions":{},"target":"production"}', "Allow this?", { kind: "values", values: [["permissions", "{}"], ["target", "production"]] }, "Tool: Tool"],
    ["Teleport: moon", "Allow this?", { kind: "text", text: "moon" }, "Tool: Teleport"],
    ["constructor: x", "Allow this?", { kind: "text", text: "x" }, "Tool: constructor"],
  ])("%s", (title, says, thing, line) => {
    expect(farView(title)).toMatchObject({ title: says, thing, line });
  });

  it("keeps the account of a connection behind Details", () => {
    expect(farView("Issues · create_issue: {}\ncreate_issue\nCan make changes\nrobin@acme.test").details).toEqual([["Account", "robin@acme.test"]]);
  });

  it("shows letters that would turn the line around", () => {
    expect(placeCommandView({ requestId: "l", macName: "Mac\u202ex", workspaceName: "w", chatTitle: "D", command: "ls", timeoutMs: 120_000, cwd: "/tmp/\u202egnp\u001b[2K" })).toMatchObject({ title: "Run on Mac\\u202ex?", line: "/tmp/\\u202egnp\\u001b[2K · 2 min" });
  });

  it("says what a pull request leaves out, and its branch when it isn't the workspace's", () => {
    const pull = (head: string, leftOut: string[]) => pullRequestView({ project: "acme/ledger", pullRequest: { head, base: "main", title: "Use one zone", body: "Both dates.", draft: true }, files: { committed: 3, added: { count: 1, names: ["zone.ts"] }, leftOut: { count: leftOut.length, names: leftOut } } } as never, "w");
    expect(pull("zeros/w", [".env", "keys.txt"])).toEqual({ title: "Open this pull request?", thing: { kind: "text", text: "Use one zone\n\nBoth dates." }, line: "Draft · 3 files · into main · 2 left out", details: [["Goes to", "acme/ledger"], ["New", "zone.ts"], ["Left out", ".env, keys.txt"]] });
    expect(pull("fix", []).details).toContainEqual(["From", "fix"]);
  });

  it("asks for a command with its place, its folder and its time", () => {
    const base = { requestId: "l", macName: "this Mac", workspaceName: "w", chatTitle: "Dates", command: "xcodebuild test", timeoutMs: 120_000 };
    expect(placeCommandView({ ...base, description: "Test it.", reason: "Only builds here" })).toEqual({ title: "Run on this Mac?", thing: { kind: "command", text: "xcodebuild test" }, line: "Home folder · 2 min", details: [["What for", "Test it"], ["Why there", "Only builds here"]] });
    expect(placeCommandView({ ...base, macName: "copy", target: { asleep: true } }, "Dates")).toMatchObject({ title: "Run in copy?", line: "Dates · Project folder · 2 min · wakes up first" });
    expect((["darwin", "win32", "linux"] as const).map(platform => placeCommandView({ ...base, platform }).details)).toEqual([[["System", "macOS"]], [["System", "Windows"], ["Shell", "PowerShell"]], [["System", "Linux"], ["Shell", "POSIX shell"]]]);
  });
});
