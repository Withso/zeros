import { expect, it } from "vitest";

import {
  antigravityForwardsChildApprovals,
  antigravityRuntime,
  antigravitySupportsUsage,
} from "../runtime";

it("uses the four tar archive targets and SHA-512 digests from Google's 1.5.23 release manifests", () => {
  const release = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000";
  const targets = Object.entries(antigravityRuntime.targets).map(([platform, target]) => {
    const sha512 = Buffer.from(target.integrity.slice("sha512-".length), "base64").toString("hex");
    expect(target.integrity).toMatch(/^sha512-/);
    expect(target.executablePath).toBe("antigravity");
    return [platform, target.archiveUrl, sha512];
  });

  expect(antigravityRuntime.version).toBe("1.5.23");
  expect(antigravityRuntime.minimumVersion).toBe("1.5.0");
  expect(targets).toEqual([
    ["darwin-arm64", `${release}/darwin-arm/cli_mac_arm64.tar.gz`,
      "cb909cb8f3d72d2681b7f024fb7d95b58ef7fdffbca8f762bb839685b3f17ad537c15b4633aa3fb33fbd41f3414f59e14d7d637582a9186e817d901cf0e1ff90"],
    ["darwin-x64", `${release}/darwin-x64/cli_mac_x64.tar.gz`,
      "ad6fe054c3a8023e2d6faed5bc40b493a86173bfe5ea8e93fcfd4c64c620da8201dd2acef128ef49f11379080852d16188d6d587a0a8ce37f0d39b4de4b64dcf"],
    ["linux-arm64", `${release}/linux-arm/cli_linux_arm64.tar.gz`,
      "88cae256113f33260a6bff218c23e69724f07d2e62a50637b0195b5082abd73e7d2189fde58ed7ee8d6014b1720e71feab529f9a3579ddc26834c3c9eeeaa4e3"],
    ["linux-x64", `${release}/linux-x64/cli_linux_x64.tar.gz`,
      "cc4e39f1b45ea810ffebb0616d0d411202462429078fc95bd70ca944f6d9845c55b07c2a768107b19460aa8b7cdd83ec6894d050d43eba56dcee36414ca88397"],
  ]);
});

it.each(["darwin-arm64", "darwin-x64"] as const)("requires Google's Developer ID for %s", platform => {
  expect(antigravityRuntime.targets[platform]).toMatchObject({ macosTeamId: "EQHXZ8M8AV" });
});

it.each([
  ["1.5.0", false, false],
  ["1.5.15", false, false],
  ["1.5.16", true, false],
  ["1.5.21", true, false],
  ["1.5.22", true, true],
  ["1.5.23", true, true],
  ["1.6.0", true, true],
  ["2.0.0", true, true],
  ["unknown", false, false],
])("recognizes the independent child-approval and quota floors for %s", (version, childApprovals, quota) => {
  expect(antigravityForwardsChildApprovals(version)).toBe(childApprovals);
  expect(antigravitySupportsUsage(version)).toBe(quota);
});
