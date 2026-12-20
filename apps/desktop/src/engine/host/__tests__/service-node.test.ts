import { expect, it } from "vitest";
import { serviceNode, type ServiceNodeDeps } from "../service-node";

const CELLAR = "/opt/homebrew/Cellar/node/24.1.0/bin/node";

/** A file system of links, each naming what it resolves to; every listed path is a file. */
function links(map: Record<string, string>, extra: Partial<ServiceNodeDeps> = {}): ServiceNodeDeps {
  return {
    platform: "darwin", searchPath: "", runtime: "",
    realpath: file => {
      if (!(file in map)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return map[file]!;
    },
    isFile: file => file in map, ...extra,
  };
}

it("records the Homebrew link instead of the versioned binary it resolves to, so an upgrade keeps the service working", () => {
  const fs = links({ [CELLAR]: CELLAR, "/opt/homebrew/bin/node": CELLAR, "/usr/local/bin/node": CELLAR });
  expect(serviceNode(CELLAR, [], fs)).toBe("/opt/homebrew/bin/node");
  // Another Node at a well-known link is never recorded for this one.
  expect(serviceNode(CELLAR, [], links({ [CELLAR]: CELLAR, "/opt/homebrew/bin/node": "/opt/homebrew/Cellar/node/22.0.0/bin/node",
    "/usr/local/bin/node": CELLAR }))).toBe("/usr/local/bin/node");
  // Without a link to it the binary itself is kept.
  expect(serviceNode(CELLAR, [], links({ [CELLAR]: CELLAR }))).toBe(CELLAR);
  // A program that already is a well-known path stays as it is.
  expect(serviceNode("/usr/local/bin/node", [], links({ "/usr/local/bin/node": "/usr/local/bin/node" }))).toBe("/usr/local/bin/node");
});

it("uses the first node on PATH that resolves to the same binary, skipping folders that vanish", () => {
  const nvm = "/Users/u/.nvm/versions/node/v24.1.0/bin/node";
  const fs = {
    [nvm]: nvm, "/opt/tools/bin/node": nvm, "/Users/u/.local/state/fnm_multishells/123_456/bin/node": nvm,
    "/tmp/x/node": nvm, "/run/user/501/bin/node": nvm, "bin/node": nvm, "/usr/bin/node": "/usr/bin/node",
  };
  const searchPath = ["bin", "/Users/u/.local/state/fnm_multishells/123_456/bin", "/tmp/x", "/run/user/501/bin", "/usr/bin", "/opt/tools/bin"]
    .join(":");
  expect(serviceNode(nvm, ["/tmp"], links(fs, { searchPath, runtime: "/run/user/501" }))).toBe("/opt/tools/bin/node");
  expect(serviceNode(nvm, ["/tmp"], links(fs, { searchPath: searchPath.replace(":/opt/tools/bin", ""), runtime: "/run/user/501" }))).toBe(nvm);
  // A PATH entry that is the program itself ends the search without a change.
  expect(serviceNode(nvm, [], links(fs, { searchPath: `/Users/u/.nvm/versions/node/v24.1.0/bin:/opt/tools/bin` }))).toBe(nvm);
});

it("keeps the program on Windows and whenever it cannot be resolved", () => {
  const exe = "C:\\Program Files\\nodejs\\node.exe";
  expect(serviceNode(exe, [], links({ [exe]: exe, "/usr/local/bin/node": exe }, { platform: "win32" }))).toBe(exe);
  expect(serviceNode(CELLAR, [], links({ "/opt/homebrew/bin/node": CELLAR }))).toBe(CELLAR);
});
