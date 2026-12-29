import { describe, expect, it } from "vitest";
import { bedrockCatalogModel, bedrockSupportsModel } from "../claude-bedrock";
import { claudeRouteFlag, claudeSdkModel } from "../claude-route";
import catalog from "../../../../catalogs/models-v1.json";

describe("Claude Bedrock model identifiers", () => {
  it.each(["1", "true", "yes", "on", "TRUE", " YeS ", true, 1])("accepts Claude's flag %s", flag => {
    expect(claudeRouteFlag(flag)).toBe(true);
  });
  it.each([undefined, "", "0", "false", "off", "no", "enabled", false, 0, {}])("rejects the flag %s", flag => {
    expect(claudeRouteFlag(flag)).toBe(false);
  });
  it.each(catalog.families.claude)("maps curated $value to an inference profile and back", model => {
    const mapped = claudeSdkModel(model.value, { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" });
    expect(bedrockSupportsModel(model.value, "us-east-1")).toBe(true);
    expect(mapped).toMatch(/^us\.anthropic\.claude-/);
    expect(bedrockCatalogModel(mapped)).toBe(model.value);
  });

  it.each(["claude-opus-5-6[1m]", "claude-sonnet-5-6[1m]"])("keeps %s out of regions without a profile for it", model => {
    for (const region of ["eu-west-1", "ap-northeast-1", "ap-southeast-2", "us-gov-west-1"]) {
      expect(bedrockSupportsModel(model, region)).toBe(false);
      expect(() => claudeSdkModel(model, { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: region })).toThrow(/unavailable/);
      expect(bedrockSupportsModel("claude-opus-5-5[1m]", region)).toBe(true);
    }
    expect(bedrockSupportsModel(model, "sa-east-1")).toBe(true);
    expect(claudeSdkModel(model, { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1", ANTHROPIC_BEDROCK_REGION_PREFIX: "global" }))
      .toBe(`global.anthropic.${model}`);
  });

  it.each([
    ["us-east-1", "us"],
    ["eu-west-1", "eu"],
    ["ap-southeast-2", "apac"],
    ["us-gov-west-1", "us-gov"],
    ["sa-east-1", "global"],
  ])("selects the native profile geography for %s", (region, prefix) => {
    expect(claudeSdkModel("claude-haiku-4-5", {
      CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: region,
    })).toBe(`${prefix}.anthropic.claude-haiku-4-5-20251001-v1:0`);
  });

  it("preserves an ambient geography override and the first-party route", () => {
    expect(claudeSdkModel("claude-opus-5-5[1m]", {
      CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1", ANTHROPIC_BEDROCK_REGION_PREFIX: "global",
    })).toBe("global.anthropic.claude-opus-5-5[1m]");
    expect(claudeSdkModel("custom-first-party-model")).toBe("custom-first-party-model");
    expect(bedrockSupportsModel("unknown-model", "us-east-1")).toBe(false);
    expect(() => claudeSdkModel("unknown-model", { CLAUDE_CODE_USE_BEDROCK: "1" })).toThrow(/unavailable/);
  });
});
