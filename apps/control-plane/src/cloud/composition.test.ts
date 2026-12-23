import { describe, expect, it } from "vitest";
import { cloudV2AgentConfig, deviceTopicRoutes, machineTargets, workerLinkScheme } from "./composition.js";

const secret = (value: string) => value.padEnd(24, "x");
const proxy = async () => ({ token: "zw2p_token", expiresAt: 1 });

describe("cloud v2 agent configuration", () => {
  it("gives Claude and Cursor their own credentials, as Conductor does, and Codex the model proxy", async () => {
    expect(await cloudV2AgentConfig({
      codex: { kind: "codex-chatgpt", accessToken: secret("chatgpt"), accountId: "acct", expiresAt: 2_000_000_000 },
      claude: { kind: "claude-setup-token", accessToken: secret("sk-ant-oat01") },
      cursor: { kind: "cursor-api-key", apiKey: secret("crsr_key") },
    }, "https://api.example.test/v2/cloud/proxy", proxy)).toEqual({
      codex: { baseUrl: "https://api.example.test/v2/cloud/proxy/openai", token: "zw2p_token", expiresAt: 1 },
      claude: { oauthToken: secret("sk-ant-oat01") },
      cursor: { apiKey: secret("crsr_key") },
    });
    expect(await cloudV2AgentConfig({ claude: { kind: "claude-api-key", apiKey: secret("sk-ant-api") } }, "https://x.test", proxy))
      .toEqual({ claude: { apiKey: secret("sk-ant-api") } });
    expect(await cloudV2AgentConfig({}, "https://x.test", proxy)).toEqual({});
  });
});

describe("the account stream's device topic (CLOUD_V2_DEVICE_TOPIC)", () => {
  it("is offered only with topics-v1, its own flag and the device presence lease", () => {
    const routes = { devices: "the route's" }, lease = {};
    expect(deviceTopicRoutes({ accountStreamTopics: true, deviceTopic: true }, lease, routes)).toBe(routes);
    expect(deviceTopicRoutes({ accountStreamTopics: true, deviceTopic: false }, lease, routes)).toBeUndefined();
    expect(deviceTopicRoutes({ accountStreamTopics: false, deviceTopic: true }, lease, routes)).toBeUndefined();
    expect(deviceTopicRoutes({ accountStreamTopics: true, deviceTopic: true }, null, routes)).toBeUndefined();
  });
});

it("offers paired computers to agents only with pairing, their own flag and message delivery", () => {
  expect(machineTargets({ deviceCommands: true, promptOutbox: true }, {})).toBe(true);
  expect(machineTargets({ deviceCommands: true, promptOutbox: false }, {})).toBe(false);
  expect(machineTargets({ deviceCommands: false, promptOutbox: true }, {})).toBe(false);
  expect(machineTargets({ deviceCommands: true, promptOutbox: true }, undefined)).toBe(false);
});

describe("the workspace link scheme a worker is booted with", () => {
  it("names the desktop copy paired with each deployment", () => {
    expect(workerLinkScheme("production")).toBe("zeros");
    expect(workerLinkScheme("alpha")).toBe("zeros-alpha");
    expect(workerLinkScheme("development")).toBe("zeros-dev");
  });
});
