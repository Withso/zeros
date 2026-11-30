import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TERMINAL_AGENTS, buildLaunchLine } from "../terminal-agents";
import { TerminalAgentsSection } from "../terminal-agents-section";
import { getProviderPrefs } from "../provider-prefs";

vi.mock("../provider-prefs", () => ({ getProviderPrefs: vi.fn() }));

beforeEach(() => vi.mocked(getProviderPrefs).mockReturnValue({ authMethod: "cli" }));

describe("terminal agent presets", () => {
  it.each(["claude", "codex"])("launches a custom %s executable as one shell word", (id) => {
    const agent = BUILTIN_TERMINAL_AGENTS.find((seed) => seed.id === id)!;
    vi.mocked(getProviderPrefs).mockReturnValue({ authMethod: "cli", binaryPath: "/opt/Some tools/run$`here" });
    expect(buildLaunchLine({
      agent: { ...agent, additionalArgs: ["--model", "test"] },
      useLocalExecutable: true,
    })).toBe("'/opt/Some tools/run$`here' --model test");
    expect(getProviderPrefs).toHaveBeenCalledWith(id);
    expect(buildLaunchLine({ agent, useLocalExecutable: false })).toBe(id);
  });

  it("keeps other presets and blank Local executable settings on their configured commands", () => {
    const [claude, , cursor] = BUILTIN_TERMINAL_AGENTS;
    expect(buildLaunchLine({ agent: claude!, useLocalExecutable: true })).toBe("claude");
    vi.mocked(getProviderPrefs).mockReturnValue({ authMethod: "cli", binaryPath: "/tmp/fixture" });
    expect(buildLaunchLine({ agent: cursor!, useLocalExecutable: true })).toBe("cursor-agent");
  });

  it("removes the inactive auto-approval field from the preset form", () => {
    const form = renderToStaticMarkup(createElement(TerminalAgentsSection));
    expect(form).toContain("Additional parameters");
    expect(form).not.toContain("Auto-approve CLI flag");
  });

  it("keeps saved additional parameters without applying a legacy approval flag", () => {
    expect(buildLaunchLine({
      agent: { ...BUILTIN_TERMINAL_AGENTS[0]!, autoApproveFlag: "--legacy", additionalArgs: ["--verbose"] },
    })).toBe("claude --verbose");
  });
});
