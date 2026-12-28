import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cloudAgentModels, cloudAgentPickerCatalog } from "../agent-credentials/agent-models.js";
import { CloudV2PromptSchema } from "./prompt-contract.js";
import { CloudAgentOptionsSchema, cloudAgentOptions } from "./agent-options.js";

const id = "33333333-3333-4333-8333-333333333333";
const agent = (document: ReturnType<typeof cloudAgentOptions>, agentId: string) => document.agents.find(row => row.id === agentId)!;
const curated = (agentId: string) => cloudAgentPickerCatalog().find(family => family.agent === agentId)!.models;

describe("cloud agent options", () => {
  it("lists every cloud agent, and an activated workspace's models are exactly the Creator's selection", () => {
    const document = cloudAgentOptions(id, { mode: "active", agentLogins: { claude: true },
      agentModels: { claude: ["claude-sonnet-5-5[1m]", "claude-haiku-4-5"] } });
    expect(document.agents.map(row => row.id)).toEqual(["codex", "claude", "cursor"]);
    expect(agent(document, "claude")).toEqual({ id: "claude", name: "Claude", available: true, defaultModel: "claude-sonnet-5-5[1m]",
      models: [
        { id: "claude-sonnet-5-5[1m]", label: "Claude Sonnet 5.5", effortLevels: ["low", "medium", "high", "xhigh", "max"] },
        { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", effortLevels: [] },
      ] });
    expect(agent(document, "codex")).toEqual({ id: "codex", name: "Codex", available: false, defaultModel: null, models: [] });
    expect(CloudAgentOptionsSchema.parse(document)).toEqual(document);
  });

  it("uses the catalog's Fast flag on every eligible model only when requested", () => {
    const creator = { mode: "creator", agentLogins: { claude: true, codex: true, cursor: true } } as const;
    const legacy = cloudAgentOptions(id, creator);
    const current = CloudAgentOptionsSchema.parse(cloudAgentOptions(id, creator, ["prompt-speed-v1"]));
    for (const row of current.agents) {
      expect(row.models).toEqual(agent(legacy, row.id).models.map(model => ({ ...model,
        supportsFast: curated(row.id).find(entry => entry.id === model.id)!.supportsFast === true })));
    }
  });

  it("prefers the desktop's default model and matches account ids by the desktop's slug", () => {
    const document = cloudAgentOptions(id, { mode: "active", agentLogins: { claude: true },
      agentModels: { claude: ["claude-haiku-4-5", "CLAUDE-OPUS-5-5"] } });
    expect(agent(document, "claude").defaultModel).toBe("claude-opus-5-5[1m]");
    expect(agent(document, "claude").models.map(model => model.id)).toEqual(["claude-opus-5-5[1m]", "claude-haiku-4-5"]);
    expect(agent(document, "claude").models[0]).toMatchObject({ defaultEffort: "medium" });
  });

  it("resolves the catalog's aliases in an account list, as the desktop does", () => {
    const document = cloudAgentOptions(id, { mode: "active", agentLogins: { cursor: true, claude: true },
      agentModels: { cursor: ["auto"], claude: ["opus-5.5"] } });
    expect(agent(document, "cursor")).toMatchObject({ available: true, defaultModel: "default", models: [{ id: "default", label: "Auto" }] });
    expect(agent(document, "claude").models.map(model => model.id)).toEqual(["claude-opus-5-5[1m]"]);
  });

  it("leaves out rows only the worker's live discovery can offer, as the desktop does", () => {
    const document = cloudAgentOptions(id, { mode: "active", agentLogins: { cursor: true, codex: true },
      agentModels: { cursor: [...cloudAgentModels("cursor")], codex: [...cloudAgentModels("codex")] } });
    for (const agentId of ["cursor", "codex"]) {
      const live = curated(agentId).filter(model => model.liveRequired).map(model => model.id);
      expect(live.length).toBeGreaterThan(0);
      expect(agent(document, agentId).models.map(model => model.id))
        .toEqual(curated(agentId).filter(model => !model.liveRequired).map(model => model.id));
    }
    expect(agent(document, "cursor").defaultModel).toBe("grok-4.7");
  });

  it("is unavailable with a login but no selectable model", () => {
    const document = cloudAgentOptions(id, { mode: "active", agentLogins: { claude: true }, agentModels: { claude: ["retired-model"] } });
    expect(agent(document, "claude")).toMatchObject({ available: false, defaultModel: null, models: [] });
  });

  it("leaves out models a machine on the previous runtime doesn't know, since the machine isn't asked", () => {
    const added = curated("claude").filter(model => model.newRuntime).map(model => model.id);
    expect(added).toEqual(["claude-opus-5-6[1m]", "claude-sonnet-5-6[1m]"]);
    for (const document of [cloudAgentOptions(id, { mode: "creator", agentLogins: { claude: true } }),
      cloudAgentOptions(id, { mode: "active", agentLogins: { claude: true }, agentModels: { claude: [...cloudAgentModels("claude")] } })]) {
      const listed = agent(document, "claude").models.map(model => model.id);
      expect(listed).toContain("claude-opus-5-5[1m]");
      for (const model of added) expect(listed).not.toContain(model);
    }
  });

  it("lists the curated rows for a creator-owned workspace, whose worker sends no account list", () => {
    const document = cloudAgentOptions(id, { mode: "creator", agentLogins: { claude: true } });
    expect(agent(document, "claude").models.map(model => model.id)).toEqual(curated("claude").filter(model => !model.newRuntime).map(model => model.id));
    expect(agent(document, "claude").defaultModel).toBe("claude-opus-5-5[1m]");
    expect(agent(document, "cursor").available).toBe(false);
  });

  it("names only permission modes and values a prompt accepts", () => {
    const document = cloudAgentOptions(id, { mode: "creator", agentLogins: { claude: true, codex: true, cursor: true } });
    expect(document.permissionModes).toEqual([{ id: "bypass", label: "Full access" }, { id: "plan", label: "Plan" }]);
    expect(document.defaultPermissionMode).toBe("bypass");
    for (const row of document.agents) for (const model of row.models) for (const effort of [undefined, ...model.effortLevels])
      for (const mode of document.permissionModes) expect(CloudV2PromptSchema.safeParse({ chatId: "chat", userMessageId: "message",
        agentId: row.id, model: model.id, ...(effort ? { effort } : {}), permissionMode: mode.id, startedAt: 1,
        prompt: [{ type: "text", text: "hi" }] }).success).toBe(true);
  });

  // scripts/__tests__/ios-repository-layout.test.ts keeps the app's copy equal to this one.
  it("keeps the client contract fixture decodable by the server's schema", () => {
    const fixture = JSON.parse(readFileSync(new URL("./__fixtures__/agent-options-response.json", import.meta.url), "utf8"));
    expect(CloudAgentOptionsSchema.parse(fixture)).toEqual(fixture);
    for (const row of fixture.agents as { id: string; models: { id: string }[] }[])
      for (const model of row.models) expect(curated(row.id).some(entry => entry.id === model.id && !entry.liveRequired)).toBe(true);
  });
});
