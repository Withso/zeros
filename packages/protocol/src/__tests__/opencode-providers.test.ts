import { describe, expect, it } from "vitest";
import { openCodeKeyId, openCodeProviders } from "../opencode-providers";

describe("OpenCode provider key directory", () => {
  it("uses the Copilot environment key accepted by the pinned runtime", () => {
    expect(openCodeProviders.find(provider => provider.label === "GitHub Copilot")?.id)
      .toBe("COPILOT_GITHUB_TOKEN");
    expect(openCodeKeyId.safeParse("GITHUB_TOKEN").success).toBe(false);
  });

  it("offers individually usable credentials for chat models", () => {
    const ids = openCodeProviders.map(provider => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["302AI_API_KEY", "CLARIFAI_PAT", "GOOGLE_VERTEX_API_KEY"]));
    for (const id of ["CHATGPT_ACCESS_TOKEN", "KLINGAI_API_KEY", "ELEVENLABS_API_KEY", "AICORE_SERVICE_KEY", "DATABRICKS_TOKEN"]) {
      expect(openCodeKeyId.safeParse(id).success).toBe(false);
    }
  });

  it("keeps the popular providers in product order", () => {
    expect(openCodeProviders.filter(provider => provider.popular).map(provider => provider.id)).toEqual([
      "OPENCODE_API_KEY", "OPENAI_API_KEY", "COPILOT_GITHUB_TOKEN", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "AI_GATEWAY_API_KEY", "OPENROUTER_API_KEY",
    ]);
  });
});
