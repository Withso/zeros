import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LocalCommandApprovalCard, formatCommandTimeout, type LocalCommandApproval } from "../local-command-card";

const request: LocalCommandApproval = {
  requestId: "r1", macName: "Alex's MacBook Pro", workspaceName: "w-7 · Fix login", chatTitle: "Simulator check",
  command: "xcrun simctl list devices\n| grep Booted", cwd: "~/src/app", description: "List booted simulators", reason: "Verify the iOS build",
  timeoutMs: 60_000,
};
const text = (html: string) => html.replace(/<[^>]+>/g, "\n").replaceAll("&#x27;", "'").replaceAll("&amp;", "&").split("\n").map(line => line.trim()).filter(Boolean);
const render = (value: Partial<LocalCommandApproval> = {}) => renderToStaticMarkup(createElement(LocalCommandApprovalCard, { request: { ...request, ...value }, onDecide: () => {} }));

describe("local command approval card", () => {
  it("shows where it asks from, the reason as a muted line under the title, the whole command, its directory and timeout, then Deny, Yes, Yes always", () => {
    expect(text(render())).toEqual(["Run this command on Alex's MacBook Pro?", "Verify the iOS build", "w-7 · Fix login", "Simulator check", "List booted simulators",
      "xcrun simctl list devices\n| grep Booted".split("\n")[0], "| grep Booted", "Directory", "~/src/app", "Timeout", "60 s",
      "Deny", "Yes", "Yes always"]);
    expect(render()).toMatch(/<p[^>]*class="text-fg3[^"]*"[^>]*data-local-command-reason=""[^>]*>Verify the iOS build<\/p>/);
  });

  it("shows the extended timeout with its reason, and home when no directory is given", () => {
    const shown = text(render({ timeoutMs: 1_800_000, extendedTimeoutReason: "Full archive build", cwd: undefined, reason: undefined, description: undefined }));
    expect(shown).toEqual(expect.arrayContaining(["Directory", "Home folder", "Timeout", "30 min · Full archive build"]));
    expect(render({ reason: undefined })).not.toContain("data-local-command-reason");
  });

  it("says which Mac the chat's latest message came from when the request names this Mac explicitly", () => {
    expect(text(render({ explicitFrom: "Alex's Mac mini" }))).toContain("Asked for this Mac from a chat whose latest message came from Alex's Mac mini.");
    expect(render()).not.toContain("latest message came from");
  });

  it("names the system and shell of a paired computer, with a server, and cuts nothing of its description", () => {
    const html = render({ macName: "build-box", platform: "win32", description: "d ".repeat(200) });
    expect(text(html)).toEqual(expect.arrayContaining(["Shell", "Windows (PowerShell)"]));
    expect([html.includes("lucide-server"), html.includes("lucide-laptop"), render().includes("lucide-server"), text(render()).includes("Shell")]).toEqual([true, false, false, false]);
    expect(/<span class="([^"]*)">d d/.exec(html)![1]).not.toContain("truncate");
  });

  it("asks once for another Cloud workspace, with a cloud, and says when it wakes for this", () => {
    const html = render({ macName: "w-9 · Fix export", target: { asleep: true }, cwd: undefined, description: "d ".repeat(200) });
    expect(text(html)[0]).toBe("Run this command in w-9 · Fix export?");
    expect(text(html).slice(text(html).indexOf("Directory"))).toEqual(["Directory", "Project folder", "Timeout", "60 s", "Workspace", "Asleep. It wakes for this.", "Deny", "Yes"]);
    expect([html.includes("lucide-cloud"), html.includes("lucide-laptop"), html.includes("lucide-server")]).toEqual([true, false, false]);
    expect(html).toContain('aria-label="Run a command in w-9 · Fix export"');
    expect(/<span class="([^"]*)">d d/.exec(html)![1]).not.toContain("truncate");
    const awake = text(render({ macName: "w-9", target: { asleep: false }, cwd: "/home/user/zeros/app" }));
    expect(awake).toContain("/home/user/zeros/app"); expect(awake).not.toContain("Workspace");
  });

  it("disables every choice while a decision is being sent, and formats timeouts", () => {
    const html = renderToStaticMarkup(createElement(LocalCommandApprovalCard, { request, deciding: true, onDecide: () => {} }));
    expect(html.match(/disabled=""/g)).toHaveLength(3);
    expect([formatCommandTimeout(500), formatCommandTimeout(60_000), formatCommandTimeout(90_000), formatCommandTimeout(120_000), formatCommandTimeout(1_800_000)])
      .toEqual(["1 s", "60 s", "90 s", "2 min", "30 min"]);
  });
});
