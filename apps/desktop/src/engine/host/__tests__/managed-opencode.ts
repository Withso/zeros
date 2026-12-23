import { agentExecutable, agentFolder } from "../agent-install";
import { agentReleases } from "../agent-releases";

/** Where Zeros' own OpenCode is, or would be, for this home. */
export function managedOpenCode(home: string) {
  const [release] = agentReleases("opencode");
  return release && { root: agentFolder(home, "opencode", release), executable: agentExecutable(home, "opencode", release), sha256: release.executableSha256 };
}
