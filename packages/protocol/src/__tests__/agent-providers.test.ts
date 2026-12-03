import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AGENT_PROVIDER_IDS,
  AGENT_PROVIDERS,
  CLOUD_AGENT_PROVIDER_IDS,
  CloudAgentProviderSchema,
  agentProviderHas,
  agentProvidersWith,
  cloudAgentProviderRecord,
  isAgentProviderId,
} from "../agent-providers";

describe("agent providers", () => {
  it("lists the built-in providers in display order", () => {
    expect(AGENT_PROVIDER_IDS).toEqual(["claude", "codex", "cursor", "opencode"]);
  });

  it("keeps OpenCode Local with live configuration and a self-reported cwd", () => {
    for (const trait of ["cloud", "agentControl", "nativeExtensions"] as const)
      expect(agentProvidersWith(trait)).toEqual(["claude", "codex", "cursor"]);
    for (const trait of ["liveConfig", "selfReportsCwd"] as const) expect(agentProvidersWith(trait)).toEqual(AGENT_PROVIDER_IDS);
    expect(CLOUD_AGENT_PROVIDER_IDS).toEqual(["claude", "codex", "cursor"]);
  });

  it("names each provider for compact and full surfaces", () => {
    expect(Object.fromEntries(AGENT_PROVIDER_IDS.map((id) => [id, [AGENT_PROVIDERS[id].name, AGENT_PROVIDERS[id].productName]]))).toEqual({
      claude: ["Claude", "Claude Code"],
      codex: ["Codex", "Codex"],
      cursor: ["Cursor", "Cursor"],
      opencode: ["OpenCode", "OpenCode"],
    });
  });

  it("recognizes only own provider ids", () => {
    for (const id of AGENT_PROVIDER_IDS) expect(isAgentProviderId(id)).toBe(true);
    for (const id of ["Claude", "claude-code", "toString", "__proto__", "", null, undefined, 1])
      expect(isAgentProviderId(id)).toBe(false);
    expect(agentProviderHas("codex", "liveConfig")).toBe(true);
    expect(agentProviderHas("hasOwnProperty", "cloud")).toBe(false);
  });

  it("accepts exactly the cloud providers on the cloud wire", () => {
    for (const id of ["claude", "codex", "cursor"]) expect(CloudAgentProviderSchema.safeParse(id).success).toBe(true);
    for (const id of ["opencode", "unknown-agent", "Codex", ""]) expect(CloudAgentProviderSchema.safeParse(id).success).toBe(false);
  });

  it("builds strict per-provider records with sorted keys", () => {
    const logins = cloudAgentProviderRecord(z.literal(true));
    expect(JSON.stringify(logins.parse({ cursor: true, claude: true, codex: true }))).toBe('{"claude":true,"codex":true,"cursor":true}');
    expect(logins.parse({})).toEqual({});
    expect(logins.safeParse({ "unknown-agent": true }).success).toBe(false);
    expect(logins.safeParse({ claude: false }).success).toBe(false);
  });
});
