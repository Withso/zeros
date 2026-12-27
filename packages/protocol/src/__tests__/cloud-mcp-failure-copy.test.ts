import { describe, expect, it } from "vitest";
import { cloudFailureMessage, mcpServerLabel, mcpServerNameFromNote, type CloudMcpFailure } from "../cloud-failure";

const failure = (reason: CloudMcpFailure["reason"]): CloudMcpFailure =>
  ({ source: "mcp", serverId: "33333333-3333-4333-8333-333333333333", reason });

describe("MCP failure copy", () => {
  it("names the server when its name is known", () => {
    expect(cloudFailureMessage(failure("sign-in-required"), "Linear")).toBe("Linear needs sign-in. Connect the server to continue.");
    expect(cloudFailureMessage(failure("unreachable"), "Linear")).toBe("The connection to Linear is unavailable. Retry when it is reachable.");
  });

  it("keeps today's copy without a usable name", () => {
    for (const name of [undefined, null, "", " \n\t "])
      expect(cloudFailureMessage(failure("sign-in-required"), name)).toBe("This MCP server requires sign-in. Connect the server to continue.");
  });

  it("never names a provider failure", () => {
    expect(cloudFailureMessage({ source: "provider", provider: "claude", reason: "rate-limited" }, "Linear")).not.toContain("Linear");
  });

  it.each([["claude", "Claude"], ["codex", "Codex"], ["cursor", "Cursor"]] as const)("names the agent that is down: %s", (provider, name) => {
    expect(cloudFailureMessage({ source: "provider", provider, reason: "provider-unavailable" }))
      .toBe(`${name} could not be reached or is temporarily unavailable. Try again later.`);
  });

  it("keeps a name to one short line", () => {
    expect(mcpServerLabel("Team\n\u0000docs‮")).toBe("Team docs");
    expect(mcpServerLabel("x".repeat(200))).toHaveLength(80);
  });

  it("reads the server's name back from the note it named", () => {
    for (const reason of ["sign-in-required", "sign-in-refused", "server-error", "unreachable"] as const)
      expect(mcpServerNameFromNote(failure(reason), cloudFailureMessage(failure(reason), "Team docs"))).toBe("Team docs");
    expect(mcpServerNameFromNote(failure("sign-in-required"), cloudFailureMessage(failure("sign-in-required")))).toBeNull();
    expect(mcpServerNameFromNote(failure("unreachable"), "Something else")).toBeNull();
  });
});
