import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLOUD_AGENT_RUNTIME_VERSIONS } from "../cloud-agent-runtime";

const worker = path.resolve(__dirname, "../../../../../../cloud-worker");
const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

describe("cloud agent runtime versions shown in Settings", () => {
  it("match the cloud worker's pinned runtimes", () => {
    const pins = json(path.join(worker, "package.json")).dependencies as Record<string, string>;
    const claudeSdk = json(path.join(worker, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"));
    expect(claudeSdk.version).toBe(pins["@anthropic-ai/claude-agent-sdk"]);
    expect(CLOUD_AGENT_RUNTIME_VERSIONS).toEqual({
      claude: claudeSdk.claudeCodeVersion,
      codex: pins["@openai/codex"],
      cursor: pins["@cursor/sdk"],
    });
  });
});
