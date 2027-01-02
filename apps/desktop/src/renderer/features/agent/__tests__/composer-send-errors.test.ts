import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const box = readFileSync(new URL("../chat-box-card.tsx", import.meta.url), "utf8");
describe("composer action outcome surfaces", () => {
  it("keeps capability and workspace status text out of the composer", () => {
    const start = box.indexOf("<ComposerConcealedContext.Provider");
    expect(start).toBeGreaterThan(0);
    const composer = box.slice(start);
    expect(composer).not.toContain("data-cloud-agent-limitations");
    expect(composer).not.toContain("{cloudSleepNotice}");
  });
});
