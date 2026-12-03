import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TERMINAL_AGENTS, buildLaunchLine } from "../terminal-agents";
import { TerminalAgentsSection } from "../terminal-agents-section";
import { getActiveBridge } from "../../../platform/bridge/active-bridge";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";

vi.mock("../../../platform/bridge/active-bridge", () => ({ getActiveBridge: vi.fn() }));
const request = vi.fn();
const localBridge = { executionIdentity: { kind: "local" }, request } as unknown as RuntimeClient;
beforeEach(() => {
  request.mockReset();
  vi.mocked(getActiveBridge).mockReturnValue(localBridge);
});

describe("terminal agent presets", () => {
  it("uses the configured shell command when the engine cannot confirm an override", async () => {
    const agent = { ...BUILTIN_TERMINAL_AGENTS[0]!, launchCommand: "env claude", additionalArgs: ["--verbose"] };
    request.mockResolvedValueOnce({ path: "claude", resolvedVia: "fallback" });
    await expect(buildLaunchLine({ agent, useLocalExecutable: true })).resolves.toBe("env claude --verbose");
    request.mockResolvedValueOnce({ path: "/usr/bin/claude", resolvedVia: "path" });
    await expect(buildLaunchLine({ agent, useLocalExecutable: true })).resolves.toBe("env claude --verbose");
  });

  it.each(["claude", "codex"])("launches a validated %s executable as one shell word", async (id) => {
    const agent = BUILTIN_TERMINAL_AGENTS.find((seed) => seed.id === id)!;
    request.mockResolvedValue({ path: "/opt/Some tools/run$`here", resolvedVia: "override" });
    await expect(buildLaunchLine({
      agent: { ...agent, additionalArgs: ["--model", "test"] },
      useLocalExecutable: true,
    })).resolves.toBe("'/opt/Some tools/run$`here' --model test");
    expect(request).toHaveBeenCalledWith({ type: "RESOLVE_AGENT_BINARY", agentId: id, configuredOnly: true }, 5_000);
    await expect(buildLaunchLine({ agent, useLocalExecutable: false })).resolves.toBe(id);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps relay and other presets on their configured commands", async () => {
    const [claude, , cursor] = BUILTIN_TERMINAL_AGENTS;
    await expect(buildLaunchLine({ agent: cursor!, useLocalExecutable: true })).resolves.toBe("cursor-agent");
    vi.mocked(getActiveBridge).mockReturnValue(null);
    await expect(buildLaunchLine({ agent: claude!, useLocalExecutable: true })).resolves.toBe("claude");
    expect(request).not.toHaveBeenCalled();
  });

  it("drops a validated path when the bridge changes during resolution", async () => {
    request.mockResolvedValue({ path: "/opt/claude", resolvedVia: "override" });
    const launch = buildLaunchLine({ agent: BUILTIN_TERMINAL_AGENTS[0]!, useLocalExecutable: true });
    vi.mocked(getActiveBridge).mockReturnValue(null);
    await expect(launch).resolves.toBe("claude");
  });

  it("removes the inactive auto-approval field from the preset form", () => {
    const form = renderToStaticMarkup(createElement(TerminalAgentsSection));
    expect(form).toContain("Additional parameters");
    expect(form).not.toContain("Auto-approve CLI flag");
  });

  it("keeps saved additional parameters without applying a legacy approval flag", async () => {
    await expect(buildLaunchLine({
      agent: { ...BUILTIN_TERMINAL_AGENTS[0]!, autoApproveFlag: "--legacy", additionalArgs: ["--verbose"] },
    })).resolves.toBe("claude --verbose");
  });
});
