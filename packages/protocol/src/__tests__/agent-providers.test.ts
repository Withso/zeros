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

const cloudProviders = ["claude", "codex", "cursor"] as const;

describe("agent providers", () => {
  it("lists the built-in providers in display order", () => {
    expect(AGENT_PROVIDER_IDS).toEqual(["claude", "codex", "cursor", "opencode", "antigravity"]);
  });

  it("keeps OpenCode and Antigravity Local with a self-reported cwd", () => {
    for (const trait of ["cloud", "agentControl", "nativeExtensions"] as const)
      expect(agentProvidersWith(trait)).toEqual(cloudProviders);
    expect(agentProvidersWith("liveConfig")).toEqual(["claude", "codex", "cursor", "opencode"]);
    expect(agentProvidersWith("selfReportsCwd")).toEqual(AGENT_PROVIDER_IDS);
    expect(CLOUD_AGENT_PROVIDER_IDS).toEqual(cloudProviders);
  });

  it("defines Antigravity as a Local provider with its own session configuration", () => {
    expect(AGENT_PROVIDERS.antigravity).toEqual({
      name: "Antigravity",
      productName: "Antigravity",
      cloud: false,
      agentControl: false,
      liveConfig: false,
      nativeExtensions: false,
      selfReportsCwd: true,
    });
  });

  it("names each provider for compact and full surfaces", () => {
    expect(Object.fromEntries(AGENT_PROVIDER_IDS.map((id) => [id, [AGENT_PROVIDERS[id].name, AGENT_PROVIDERS[id].productName]]))).toMatchObject({
      claude: ["Claude", "Claude Code"],
      codex: ["Codex", "Codex"],
      cursor: ["Cursor", "Cursor"],
      opencode: ["OpenCode", "OpenCode"],
      antigravity: ["Antigravity", "Antigravity"],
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
    expect(CLOUD_AGENT_PROVIDER_IDS).toEqual(cloudProviders);
    for (const id of cloudProviders) expect(CloudAgentProviderSchema.safeParse(id).success).toBe(true);
    for (const id of ["antigravity", "opencode", "unknown-agent", "Codex", ""]) expect(CloudAgentProviderSchema.safeParse(id).success).toBe(false);
  });

  it("builds strict per-provider records with sorted keys", () => {
    const logins = cloudAgentProviderRecord(z.literal(true));
    expect(JSON.stringify(logins.parse({ cursor: true, claude: true, codex: true }))).toBe('{"claude":true,"codex":true,"cursor":true}');
    expect(logins.parse({})).toEqual({});
    expect(logins.safeParse({ antigravity: true }).success).toBe(false);
    expect(logins.safeParse({ opencode: true }).success).toBe(false);
    expect(logins.safeParse({ "unknown-agent": true }).success).toBe(false);
    expect(logins.safeParse({ claude: false }).success).toBe(false);
  });
});
