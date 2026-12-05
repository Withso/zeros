import { describe, expect, it } from "vitest";
import { antigravityProvider } from "../provider";

describe("Antigravity provider", () => {
  // agy compiles every MCP tool schema pattern with Go RE2 and fails the turn
  // when one does not compile.
  it("loads gateway tools through the RE2 schema endpoint", () => {
    expect(antigravityProvider.mcpSchemaDialect).toBe("re2");
  });
});
