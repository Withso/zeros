import { describe, expect, it } from "vitest";
import { claudeCatalogModel, claudeRoute, claudeSdkModel } from "../claude-route";
import { isVertexAccessError, isVertexCredentialError, isVertexModelMissing } from "../claude-vertex";
import catalog from "../../../../catalogs/models-v1.json";

const vertex = { CLAUDE_CODE_USE_VERTEX: "1" };

describe("Claude on Google Cloud Vertex AI", () => {
  it("lets Bedrock win when both are on, as Claude does", () => {
    expect(claudeRoute(undefined)).toBeUndefined();
    expect(claudeRoute({ CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_BEDROCK: "off" })).toBeUndefined();
    expect(claudeRoute(vertex)).toBe("vertex");
    expect(claudeRoute({ ...vertex, CLAUDE_CODE_USE_BEDROCK: "true" })).toBe("bedrock");
  });

  it.each(catalog.families.claude)("maps curated $value to Google's ID and back", ({ value }) => {
    const mapped = claudeSdkModel(value, vertex);
    expect(mapped).toBe(value === "claude-haiku-4-5" ? "claude-haiku-4-5@20251001" : value);
    expect(claudeCatalogModel(mapped, vertex)).toBe(value);
    expect(claudeCatalogModel(mapped)).toBe(mapped);
  });

  it("passes on a model that Zeros doesn't list", () => {
    expect(claudeSdkModel("claude-next-9[1m]", vertex)).toBe("claude-next-9[1m]");
    expect(claudeCatalogModel("claude-next-9@20270101[1m]", vertex)).toBe("claude-next-9[1m]");
  });

  // Messages of Claude Code 2.1.356 against a stand-in for Google's server.
  it("tells a missing sign-in, a refusal and a missing model apart", () => {
    const missing = "API Error: Could not load Google Cloud credentials · Check or refresh your Google Cloud credentials and try again.";
    const expired = "Google Cloud credentials expired or invalid · API Error: 401 Request had invalid authentication credentials.";
    const refused = "Google Cloud authentication failed · if credentials are current, check GCP IAM permissions and Vertex AI model access · API Error: 403 This model requires data sharing to be enabled for your project.";
    const model = "The model claude-opus-5-5 is not available on your vertex deployment. Try --model to switch to claude-opus-5, or ask your admin to enable this model.";
    const verdict = (text: string) => [isVertexCredentialError(text), isVertexAccessError(text), isVertexModelMissing(text)];
    expect(verdict(missing)).toEqual([true, false, false]);
    expect(verdict(expired)).toEqual([true, false, false]);
    expect(verdict(refused)).toEqual([false, true, false]);
    expect(verdict(model)).toEqual([false, false, true]);
    expect(verdict("API Error: 400 prompt is too long")).toEqual([false, false, false]);
  });
});
