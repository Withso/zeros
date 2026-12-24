import { compareVersions } from "../../probes";
import type { AcpRuntimeManifest } from "../acp/descriptor";

export const ANTIGRAVITY_CHILD_APPROVAL_MINIMUM_VERSION = "1.5.16";
export const ANTIGRAVITY_USAGE_MINIMUM_VERSION = "1.5.22";
/** The first whose hooks, agents and folders a host's limits were tried with. */
export const ANTIGRAVITY_HOST_MINIMUM_VERSION = "1.5.23";
const GOOGLE_MACOS_TEAM_ID = "EQHXZ8M8AV";

function supportsVersion(version: string, minimum: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version) && compareVersions(version, minimum) >= 0;
}

export function antigravityForwardsChildApprovals(version: string): boolean {
  return supportsVersion(version, ANTIGRAVITY_CHILD_APPROVAL_MINIMUM_VERSION);
}

export function antigravitySupportsUsage(version: string): boolean {
  return supportsVersion(version, ANTIGRAVITY_USAGE_MINIMUM_VERSION);
}

export const antigravityRuntime = {
  version: "1.5.23",
  minimumVersion: "1.5.0",
  targets: {
    "darwin-arm64": {
      archiveUrl: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000/darwin-arm/cli_mac_arm64.tar.gz",
      integrity: "sha512-y5CcuPPXLSaBt/Ak+32VtY73/f+8qPdiu4OWhbPxetU3wVtGM6o/sz+9QfNBT1nhTX1jdYKpGG6BfZAc8OH/kA==",
      executablePath: "antigravity",
      macosTeamId: GOOGLE_MACOS_TEAM_ID,
    },
    "darwin-x64": {
      archiveUrl: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000/darwin-x64/cli_mac_x64.tar.gz",
      integrity: "sha512-rW/gVMOoAj4tb67VvEC0k6hhc7/l6o6T/P1MZMYg2oIB3SrO8SjvSfETeQgIUtFhiNbVh6Cozjfw05tN5LZNzw==",
      executablePath: "antigravity",
      macosTeamId: GOOGLE_MACOS_TEAM_ID,
    },
    "linux-arm64": {
      archiveUrl: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000/linux-arm/cli_linux_arm64.tar.gz",
      integrity: "sha512-iMriVhE/MyYKa/8hjCPmlyTwfS5ipQY3sBlbUIKr1z59IYn95Y7X7o1gFLFyDnH+q1KfmjV53cJoNMPJ7uqk4w==",
      executablePath: "antigravity",
    },
    "linux-x64": {
      archiveUrl: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-4790387785728000/linux-x64/cli_linux_x64.tar.gz",
      integrity: "sha512-zE458bReqBD/67BhbQ1BEgJGJCkHj8lb1wypRPbZhFxVsHwqdoEHsZRgqot83YPsaJTQUNQ+ulbc7jZBTKiDlw==",
      executablePath: "antigravity",
    },
  },
} satisfies AcpRuntimeManifest;

export const antigravityPackage = { id: "antigravity", runtime: antigravityRuntime };
