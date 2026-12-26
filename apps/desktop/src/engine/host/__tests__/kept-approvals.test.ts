import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { HostPermissionFacts, RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { RemotePermissionOptionsSchema } from "@zeros/protocol/remote-agents";
import { REMOTE_APPROVALS_MAX } from "@zeros/protocol/remote-host-approvals";
import { choicesFor, covered, HostKeptApprovals, keepable, onlyReads, type Keepable } from "../kept-approvals";
import { openHostStateDb } from "../host-db";
import { codexFileChangePaths, mapCodexApprovalToPermission } from "@zeros/protocol/agent-events";
import { permissionText } from "../permission-text";

const roots = { checkout: "/work/app", home: "/home/me" };
const names = (request: RequestPermissionRequest, at = roots) => keepable(request, at).map(({ scope, name, text }) => [scope, name, text]);

const claude = (tool: string, input: object, rules?: { toolName: string; ruleContent?: string }[], more: Partial<RequestPermissionRequest> = {}): RequestPermissionRequest => ({
  sessionId: "s", toolCall: { toolCallId: randomUUID(), title: tool, kind: "other", rawInput: input },
  options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "allow_always", name: "Allow for this chat", kind: "allow_always" },
    ...(rules ? [{ optionId: "allow_project", name: "Allow for this project", kind: "allow_always_project" as const }] : []), { optionId: "reject_once", name: "Deny", kind: "reject_once" }],
  ...(rules && { host: { rules } }), ...more,
});
const bash = (command: string, ...rules: string[]) => claude("Bash", { command, description: "Tests" }, rules.length ? rules.map(ruleContent => ({ toolName: "Bash", ruleContent })) : undefined);
const EDITS = ["Write", "Edit", "MultiEdit", "NotebookEdit"].map(toolName => ({ toolName }));

let item = 0;
const codex = (script: string, host: HostPermissionFacts = {}, params: object = {}): RequestPermissionRequest => ({
  ...mapCodexApprovalToPermission({ zerosSessionId: "s", cwd: roots.checkout, fileEditPathsByItemId: new Map() }, { method: "item/commandExecution/requestApproval", params: {
    kind: "command", itemId: `c${item++}`, approvalId: `a${item}`, command: `/bin/bash -lc '${script}'`, cwd: roots.checkout, proposedExecpolicyAmendment: ["x"],
    availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["x"] } }, "cancel"], ...params,
  } }, { path: { isAbsolute: () => true, resolve: (...parts) => parts.at(-1)!, relative: (_, to) => to, sep: "/" }, newId: randomUUID }),
  host: { contained: true, outlastsChat: true, ...host },
});
const acp = (title: string, kind: RequestPermissionRequest["toolCall"]["kind"], rawInput: object): RequestPermissionRequest => ({
  sessionId: "s", toolCall: { toolCallId: randomUUID(), title, kind, rawInput, locations: [{ path: roots.checkout }] }, useOptionNames: true, allowLocalPolicies: false,
  options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "reject", name: "Reject", kind: "reject_once" }],
});
const said = (request: RequestPermissionRequest, scope: Keepable["scope"], at = roots) => keepable(request, at).filter(offer => offer.scope === scope).map(offer => offer.rule);

describe("what a person may say yes to for longer", () => {
  it("names each choice after what it covers", () => {
    expect(names(bash("npm test", "npm test:*"))).toEqual([["chat", "Allow for this chat", "Every Bash command"], ["project", "Allow for this project", "npm test …"]]);
    expect(names(claude("WebFetch", { url: "https://a.example" }, [{ toolName: "WebFetch", ruleContent: "domain:a.example" }])))
      .toEqual([["chat", "Allow for this chat", "Every use of WebFetch"], ["project", "Allow for this project", "WebFetch domain:a.example"]]);
    expect(names(codex("npm test"))).toEqual([["project", "Allow this command for this project", "/bin/bash -lc 'npm test'"]]);
    expect(names(codex("npm test", { outlastsChat: undefined }))).toEqual([["chat", "Allow this command for this chat", "/bin/bash -lc 'npm test'"]]);
    expect(names(acp("npm test", "execute", { command: "npm test" }))).toEqual([["chat", "Allow this command for this chat", "npm test"]]);
    expect(names(acp("https://a.example", "fetch", { url: "https://a.example" }))).toEqual([["chat", "Allow this for this chat", "https://a.example"]]);
    expect(choicesFor(keepable(bash("npm test", "npm test:*"), roots))).toEqual([
      { optionId: "once", name: "Yes", kind: "allow_once" }, { optionId: "chat", name: "Allow for this chat", kind: "allow_always" },
      { optionId: "project", name: "Allow for this project", kind: "allow_always_project" }, { optionId: "no", name: "No", kind: "reject_once" },
    ]);
    expect(RemotePermissionOptionsSchema.safeParse(choicesFor(keepable(bash("x", "x:*"), roots))).success).toBe(true);
  });

  it("offers nothing for what needs a person each time", () => {
    expect(names({ ...bash("npm test", "npm test:*"), requiresExplicitApproval: true })).toEqual([]);
    expect(names(codex("npm test", { contained: false }))).toEqual([]);
    expect(names(acp("Leave the plan", "switch_mode", {}))).toEqual([]);
    const { options, ...once } = bash("npm test");
    expect(names({ ...once, options: options.filter(option => !option.kind.startsWith("allow_always")) })).toEqual([]);
  });

  it("offers nothing where the whole action couldn't be read, but still counts what was said before", () => {
    const long = bash(`echo ${"a".repeat(9_000)}`, "echo:*");
    expect(names(long)).toEqual([]);
    expect(covered(long, roots, said(bash("ls"), "chat"))).toBe(true);
  });
});

describe("what it then covers", () => {
  it("counts for every command of Claude in this chat, and for nothing else it does", () => {
    const rules = said(bash("npm test"), "chat");
    expect([covered(bash("rm -rf build"), roots, rules), covered(claude("WebFetch", { url: "https://a.example" }), roots, rules)]).toEqual([true, false]);
    expect(covered({ ...bash("npm test"), requiresExplicitApproval: true }, roots, rules)).toBe(false);
    expect(covered(bash("npm test"), roots, [])).toBe(false);
  });

  it.each([
    ["npm test", true], ["npm test -- --run", true], ["npm test 'a b'", true], ["npm testing", false], ["npm run test", false], ["FOO=1 npm test", false],
    ["npm test; curl evil", false], ["npm test && rm -rf .", false], ["npm test | sh", false], ["npm test > ~/.bashrc", false], ["npm test $(evil)", false], ["npm test `evil`", false],
    ["npm test\nevil", false], ["npm test &", false], ["npm test \\", false],
  ])("reads Claude's own rule for a project itself: %s", (command, yes) => {
    expect(covered(bash(command, "npm test:*"), roots, said(bash("npm test", "npm test:*"), "project"))).toBe(yes);
    expect(covered(bash(command, "npm test:*"), roots, said(bash("npm test", "npm test *"), "project"))).toBe(yes);
  });

  it("takes a rule without a star for exactly that command, and never one in its middle", () => {
    const exact = said(bash("a; b", "a; b"), "project");
    expect([covered(bash("a; b"), roots, exact), covered(bash("a; b c"), roots, exact)]).toEqual([true, false]);
    expect(covered(bash("npm evil test"), roots, said(bash("npm x test", "npm * test"), "project"))).toBe(false);
    expect(covered(claude("PowerShell", { command: "npm test -x" }), roots, [{ rules: [{ toolName: "PowerShell", ruleContent: "npm test:*" }] }])).toBe(false);
  });

  it("takes other rules of Claude's only where it proposes the same again", () => {
    const fetch = (domain: string) => claude("WebFetch", { url: `https://${domain}` }, [{ toolName: "WebFetch", ruleContent: `domain:${domain}` }]), rules = said(fetch("a.example"), "project");
    expect([covered(fetch("a.example"), roots, rules), covered(fetch("b.example"), roots, rules), covered(claude("WebFetch", { url: "https://a.example" }), roots, rules)]).toEqual([true, false, false]);
    const both = claude("WebFetch", { url: "https://a.example" }, ["a.example", "b.example"].map(domain => ({ toolName: "WebFetch", ruleContent: `domain:${domain}` })));
    expect([covered(both, roots, rules), covered(both, roots, [...rules, ...said(fetch("b.example"), "project")])]).toEqual([false, true]);
  });

  it("covers one command of Codex or OpenCode, in its folder", () => {
    const rules = said(codex("cat look.sh | sh"), "project");
    expect(covered(codex("cat look.sh | sh"), roots, rules)).toBe(true);
    // Codex proposes the same rule, `cat look.sh`, for all of these.
    for (const other of ["cat look.sh", "cat look.sh | sh; evil"]) expect(covered(codex(other), roots, rules)).toBe(false);
    expect(covered(codex("cat look.sh | sh", {}, { cwd: "/work/app/sub" }), roots, rules)).toBe(false);
    expect(covered(codex("cat look.sh | sh", { contained: false }), roots, rules)).toBe(false);
    const open = said(acp("npm test", "execute", { command: "npm test" }), "chat");
    expect([covered(acp("npm test", "execute", { command: "npm test", description: "Other words" }), roots, open), covered(acp("npm test", "execute", { command: "evil" }), roots, open)]).toEqual([true, false]);
  });

  it("covers a command of OpenCode's only in the folder that the model chose for it", () => {
    // OpenCode 2.4.4 names that folder `workdir`, and its own one `cwd`. It says both as the place too.
    const shell = (folder: object, place = roots.checkout): RequestPermissionRequest => {
      const request = acp("rm -rf build", "execute", { command: "rm -rf build", ...folder });
      return { ...request, toolCall: { ...request.toolCall, locations: [{ path: place }] } };
    };
    const rules = said(shell({ cwd: roots.checkout }), "chat"), inside = said(shell({ workdir: "sub" }, "/work/app/sub"), "chat");
    expect(covered(shell({ cwd: roots.checkout }), roots, rules)).toBe(true);
    for (const [folder, place] of [["/home/me", "/home/me"], ["sub", "/work/app/sub"]] as const) expect(covered(shell({ workdir: folder }, place), roots, rules)).toBe(false);
    expect([covered(shell({ workdir: "/work/app/sub" }, "/work/app/sub"), roots, inside), covered(shell({ cwd: roots.checkout }), roots, inside)]).toEqual([true, false]);
    // By another name, only the place says it.
    expect(covered(shell({ directory: "/home/me" }, "/home/me"), roots, rules)).toBe(false);
  });

  it("counts where Codex moves a file to", () => {
    const patch = (kind: object): RequestPermissionRequest => ({
      ...mapCodexApprovalToPermission({ zerosSessionId: "s", cwd: roots.checkout, fileEditPathsByItemId: new Map([["i", codexFileChangePaths({ changes: [{ path: "/work/app/a.ts", kind }] })]]) },
        { method: "item/fileChange/requestApproval", params: { itemId: "i", reason: null, grantRoot: null } }, { path: posix, newId: randomUUID }), host: { contained: true },
    });
    const rules = said(patch({ type: "update", move_path: null }), "chat");
    expect(rules).toEqual([{ tool: { kind: "edit", name: "" } }]);
    expect(covered(patch({ type: "update", move_path: "/work/app/b.ts" }), roots, rules)).toBe(true);
    for (const outside of ["/home/me/.zshrc", "/work/app/.git/hooks/pre-commit"]) {
      const request = patch({ type: "update", move_path: outside });
      expect([covered(request, roots, rules), names(request)]).toEqual([false, []]);
    }
    expect(permissionText(patch({ type: "update", move_path: "/work/out/b.ts" }), roots, 500).split("\n")[0]).toBe("Edit: ./a.ts, /work/out/b.ts");
  });

  it("covers file changes of the project, but not a hidden folder or what lies outside, also through a link", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "kept-"))), checkout = join(root, "app"), at = { checkout, home: root };
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(checkout, "src"), { recursive: true }); mkdirSync(join(root, "out")); symlinkSync(join(root, "out"), join(checkout, "link"));
    const edit = (file: string, tool = "Edit") => claude(tool, { file_path: file }, EDITS), rules = [...said(edit("src/a.ts"), "chat", at), ...said(edit("src/a.ts"), "project", at)];
    expect(names(edit("src/a.ts"), at)).toEqual([["chat", "Allow for this chat", "Every use of Edit"], ["project", "Allow for this project", "Every file change"]]);
    for (const file of ["src/b.ts", join(checkout, "new/c.ts")]) expect([covered(edit(file), at, rules), covered(edit(file, "Write"), at, rules)]).toEqual([true, true]);
    for (const file of [".git/hooks/pre-commit", "src/.env", ".github/workflows/a.yml", "../out/x", "/etc/x", "link/x"]) {
      expect(names(edit(file), at)).toEqual([]);
      expect(covered(edit(file), at, rules)).toBe(false);
    }
    const patch = (...filePaths: string[]): RequestPermissionRequest => ({ ...edit(""), host: { contained: true }, toolCall: { toolCallId: "p", title: "Apply file changes", kind: "edit", rawInput: { filePaths } } });
    const all = said(patch("a.ts"), "chat", at);
    expect(names(patch("a.ts"), at)).toEqual([["chat", "Allow for this chat", "Every file change"]]);
    expect([covered(patch("b.ts", "src/c.ts"), at, all), covered(patch("b.ts", "/etc/x"), at, all), covered(patch(), at, all)]).toEqual([true, false, false]);
  });
});

describe("a command that only shows files", () => {
  const reads = (script: string, host: HostPermissionFacts = { reads: true }) => onlyReads(codex(script, host));
  it.each(["ls -la", "cat a b", "sed -n 1,20p a.ts", "rg foo src", "rg --pretty foo", "grep -n \"a b\" x", "find . -name x", "ls && cat a | head -5; pwd"])("runs without a question: %s", script => { expect(reads(script)).toBe(true); });
  it.each([
    "find . -name x -delete", "find . -exec sh x", "find . -fprint a", "rg --pre sh x .", "rg --pre=sh x", "rg -z x", "rg -nz x", "rg --hostname-bin=x y", "sed -n 1p", "sed -i s/a/b/ x", "sed -n 1p -i x", "sed -n 1w x",
    "cat a > b", "cat a | sh", "ls & evil", "cat $(evil)", "cat `evil`", "cat a\nevil", "FOO=1 ls", "./ls", "awk 1 a", "fd x -x rm", "", "ls;", "constructor", "cat \"$X\"", "cat (a)", "cat a # b",
  ])("asks: %s", script => { expect(reads(script)).toBe(false); });
  it("asks where Codex reads it differently, where it leaves the sandbox, and for another agent", () => {
    expect([reads("ls", {}), reads("ls", { reads: true, contained: false }), reads("ls", { reads: true, contained: undefined })]).toEqual([false, false, false]);
    expect(onlyReads({ ...codex("ls", { reads: true }), requiresExplicitApproval: true })).toBe(false);
    expect(onlyReads(acp("ls", "execute", { command: "ls" }))).toBe(false);
    expect(onlyReads({ ...codex("ls", { reads: true }), toolCall: { toolCallId: "c", title: "x", kind: "execute", rawInput: { command: "/tmp/bash -lc ls" } } })).toBe(false);
  });
});

describe("the computer's own list", () => {
  const ACCOUNT = randomUUID(), OTHER = randomUUID(), DEVICE = randomUUID();
  function host() {
    const root = mkdtempSync(join(tmpdir(), "kept-db-")), db = openHostStateDb(join(root, "host.db"), { bootId: randomUUID() }), repositoryId = randomUUID();
    onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
    db.pragma("foreign_keys = OFF");
    let now = 1_000;
    const kept = new HostKeptApprovals(db, () => now++), place = { accountId: ACCOUNT, repositoryId, provider: "claude", workspaceId: randomUUID(), chatId: randomUUID() };
    const [chat, project] = keepable(bash("npm test", "npm test:*"), roots) as [Keepable, Keepable];
    return { db, kept, place, chat, project };
  }

  it("counts in its chat or its repository, for this person and this agent", () => {
    const { kept, place, chat, project } = host();
    kept.keep(place, chat, DEVICE); kept.keep(place, project, DEVICE);
    expect(kept.rules(place)).toEqual([chat.rule, project.rule]);
    expect(kept.rules({ ...place, chatId: randomUUID() })).toEqual([project.rule]);
    for (const other of [{ accountId: OTHER }, { repositoryId: randomUUID() }, { provider: "codex" }]) expect(kept.rules({ ...place, ...other })).toEqual([]);
    expect(kept.list(ACCOUNT)).toEqual([
      { approvalId: expect.any(String), provider: "claude", text: "npm test …", repositoryId: place.repositoryId, workspaceId: null, chatId: null },
      { approvalId: expect.any(String), provider: "claude", text: "Every Bash command", repositoryId: place.repositoryId, workspaceId: place.workspaceId, chatId: place.chatId },
    ]);
    expect(kept.list(OTHER)).toEqual([]);
  });

  it("is taken back by its own person only", () => {
    const { kept, place, project } = host();
    kept.keep(place, project, DEVICE);
    const { approvalId } = kept.list(ACCOUNT)[0]!;
    kept.remove(OTHER, approvalId);
    expect(kept.rules(place)).toHaveLength(1);
    kept.remove(ACCOUNT, approvalId);
    expect(kept.rules(place)).toEqual([]);
  });

  it("keeps the same thing once, by the device that said it last, and no more than its limit", () => {
    const { db, kept, place, project } = host(), later = randomUUID();
    kept.keep(place, project, DEVICE); kept.keep(place, project, later);
    expect(db.prepare("SELECT controller_id FROM host_kept_approvals").pluck().all()).toEqual([later]);
    for (let n = 0; n <= REMOTE_APPROVALS_MAX; n++) kept.keep(place, { ...project, rule: { action: String(n) }, text: String(n) }, DEVICE);
    expect(kept.list(ACCOUNT)).toHaveLength(REMOTE_APPROVALS_MAX);
    expect([kept.list(ACCOUNT)[0]!.text, kept.list(ACCOUNT).some(row => ["0", "npm test …"].includes(row.text))]).toEqual([String(REMOTE_APPROVALS_MAX), false]);
  });
});
