import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { githubDeploymentCards, mergeDeploymentCards } from "../../../../shared/pr-deployments";

describe("GitHub deployments as deployment cards", () => {
  it("keeps the newest deployment per environment with its latest status", () => {
    expect(githubDeploymentCards([
      { environment: "staging", state: "ACTIVE", latestStatus: { state: "SUCCESS", environmentUrl: "https://new.example.test" } },
      { environment: "staging", state: "INACTIVE", latestStatus: { state: "INACTIVE", environmentUrl: "https://old.example.test" } },
      { environment: "review", state: "QUEUED", description: " Waiting for a runner ", latestStatus: null },
      { environment: "gone", state: "DESTROYED", latestStatus: null },
      { environment: "", state: "ACTIVE" },
      null,
    ])).toEqual([
      { environment: "staging", state: "success", description: null, url: "https://new.example.test" },
      { environment: "review", state: "queued", description: "Waiting for a runner", url: null },
      { environment: "gone", state: "inactive", description: null, url: null },
    ]);
  });

  it("opens only web addresses and shows at most ten environments", () => {
    const cards = githubDeploymentCards(Array.from({ length: 12 }, (_, i) => ({
      environment: `env-${i}`, state: "ACTIVE",
      latestStatus: { state: "SUCCESS", environmentUrl: i === 0 ? "javascript:alert(1)" : `https://${i}.example.test` },
    })));
    expect(cards).toHaveLength(10);
    expect(cards[0]!.url).toBeNull();
    expect(cards[1]!.url).toBe("https://1.example.test");
  });

  it("drops a GitHub deployment that repeats a status card by name or address", () => {
    const fromStatuses = [{ environment: "Preview", state: "success", description: null, url: "https://preview.example.test/" }];
    expect(mergeDeploymentCards(fromStatuses, [
      { environment: "preview", state: "ACTIVE", latestStatus: { state: "SUCCESS", environmentUrl: "https://elsewhere.example.test" } },
      { environment: "Preview – web", state: "ACTIVE", latestStatus: { state: "SUCCESS", environmentUrl: "https://PREVIEW.example.test" } },
      { environment: "production", state: "ACTIVE", latestStatus: { state: "SUCCESS", environmentUrl: "https://example.test" } },
    ]).map((card) => card.environment)).toEqual(["Preview", "production"]);
  });

  it("matches the control plane's copy, which cloud workspaces read through", () => {
    const body = (path: string) => {
      const text = readFileSync(resolve(__dirname, path), "utf8").replace(/^export /gm, "");
      const start = text.indexOf("/** The head commit's GitHub deployments, newest first");
      const end = text.indexOf("\n}\n", text.indexOf("function mergeDeploymentCards("));
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return text.slice(start, end);
    };
    expect(body("../../../../../control-plane/src/cloud/github-api.ts")).toBe(body("../../../../shared/pr-deployments.ts"));
  });
});
