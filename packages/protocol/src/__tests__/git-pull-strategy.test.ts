import { describe, expect, it } from "vitest";
import { configuredPullStrategy } from "../git-review-actions";

function reader(config: Record<string, string>) {
  const reads: string[] = [];
  const read = async (args: string[]) => {
    const key = args[2]!;
    reads.push(key);
    if (!(key in config)) throw new Error("exit 1");
    return `${config[key]}\n`;
  };
  return { read, reads };
}

describe("configuredPullStrategy", () => {
  it("keeps rebase when nothing is configured", async () => {
    const { read, reads } = reader({});
    await expect(configuredPullStrategy("topic", read)).resolves.toBe("rebase");
    expect(reads).toEqual(["branch.topic.rebase", "pull.rebase"]);
  });

  it.each([
    ["false", "merge"], ["no", "merge"], ["off", "merge"], ["0", "merge"], ["FALSE", "merge"],
    ["true", "rebase"], ["merges", "rebase"], ["interactive", "rebase"], ["i", "rebase"],
  ])("maps pull.rebase=%s to %s", async (value, expected) => {
    await expect(configuredPullStrategy("topic", reader({ "pull.rebase": value }).read)).resolves.toBe(expected);
  });

  it("prefers the branch setting over pull.rebase", async () => {
    const { read } = reader({ "branch.feature/a.b.rebase": "true", "pull.rebase": "false" });
    await expect(configuredPullStrategy("feature/a.b", read)).resolves.toBe("rebase");
    await expect(configuredPullStrategy("other", read)).resolves.toBe("merge");
  });
});
