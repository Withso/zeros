import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(file, "utf8");
const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
)
  .split("\0")
  .filter(Boolean);
const buildInput =
  /\.(?:[cm]?[jt]sx?|kts?|properties|xml|swift|json|ya?ml|toml|sh|py|html|css)$/;

it("keeps the Android product outside the pnpm workspace", () => {
  const { packages } = load(read("pnpm-workspace.yaml")) as {
    packages: string[];
  };
  expect(packages.some((pattern) => matchesGlob("apps/android", pattern))).toBe(
    false,
  );
});

it("shares only the iOS test data and the color tokens with the Android app", () => {
  const sources = files.filter(
    (file) => file.startsWith("apps/android/") && buildInput.test(file),
  );
  const outside = sources.flatMap((file) =>
    [...read(file).matchAll(/(?:\.\.\/)+[\w.-]+(?:\/[\w.-]+)*/g)]
      .map(([path]) => path)
      .filter((path) => path !== "../lint.xml"),
  );
  expect([...new Set(outside)].sort()).toEqual([
    "../../styles/tokens/base.tokens.json",
    "../ios/Tests/ZerosCoreTests/Fixtures",
  ]);
});

it("keeps every other app and package independent of the Android app", () => {
  const dependants = files.filter(
    (file) =>
      /^(?:apps|packages|scripts|build)\//.test(file) &&
      !file.startsWith("apps/android/") &&
      !file.includes("/__tests__/") &&
      file !== "scripts/ci/scope-rules.json" &&
      buildInput.test(file) &&
      /(?:apps|\.\.)\/android\b/.test(read(file)),
  );
  expect(dependants).toEqual([]);
});
