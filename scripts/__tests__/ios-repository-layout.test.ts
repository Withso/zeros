import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { matchesGlob } from "node:path";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(file, "utf8");

it("keeps the iOS product outside the pnpm workspace", () => {
  const { packages } = load(read("pnpm-workspace.yaml")) as {
    packages: string[];
  };
  expect(packages.some((pattern) => matchesGlob("apps/ios", pattern))).toBe(
    false,
  );
});

it("keeps native iOS sources and existing app builds independent in both directions", () => {
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  )
    .split("\0")
    .filter(Boolean);
  const buildInput =
    /\.(?:[cm]?[jt]sx?|swift|json|ya?ml|toml|sh|py|html|css|pbxproj|xcconfig|xcfilelist|xcscheme|plist)$/;
  const violations: string[] = [];
  for (const file of files) {
    const ios = file.startsWith("apps/ios/");
    if (
      !ios &&
      !/^(?:[^/]+$|apps\/(?:desktop|control-plane|web|marketing)\/|packages\/|scripts\/|build\/)/.test(
        file,
      )
    )
      continue;
    if (
      !ios &&
      (file.includes("/__tests__/") || file === "scripts/ci/scope-rules.json")
    )
      continue;
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info || (!info.isSymbolicLink() && !buildInput.test(file))) continue;
    const input = info.isSymbolicLink() ? readlinkSync(file) : read(file);
    const forbidden = ios
      ? /(?:apps|\.\.)\/(?:desktop|control-plane|cloud-worker)\b|\bpackages\//
      : /(?:apps|\.\.)\/ios\b|\bZerosCore\b/;
    if (forbidden.test(input)) violations.push(file);
  }
  expect(violations).toEqual([]);
  expect(existsSync("apps/ios/Package.swift")).toBe(true);
  expect(existsSync("apps/ios/project.yml")).toBe(true);
});

it("gives the control plane's tests the requests the iPhone app's tests wrote down, unchanged", () => {
  expect(read("apps/control-plane/src/client-contracts/ios-next.json")).toBe(read("apps/ios/AppTests/ServerContract.json"));
});

it("ships the control plane's agent options contract fixture unchanged to the iOS tests", () => {
  expect(read("apps/ios/Tests/ZerosCoreTests/Fixtures/workspace-agent-options-response.json")).toBe(
    read("apps/control-plane/src/cloud/__fixtures__/agent-options-response.json"),
  );
});
