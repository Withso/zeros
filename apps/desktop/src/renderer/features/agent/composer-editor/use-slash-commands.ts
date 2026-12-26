import { useMemo, useSyncExternalStore } from "react";
import { mergeCodexCommands } from "@zeros/protocol/builtin-commands";
import { filterCloudNativeCommands } from "../cloud-native-ui";
import { composerCommandsFor, mergeCommands, type AvailableCommand } from "../../../platform/bridge/agent-events";
import type { Skill } from "../../../platform/app";
import { agentCommandCatalog, agentCommandCatalogKey, fetchAgentCommandCatalog } from "../../../platform/agent-command-catalog";
import { skillCatalog, skillCatalogKey, fetchSkillCatalog } from "../../../platform/skill-catalog";
import { useCachedRead } from "../../../state/use-cached-read";
import { canBackgroundSyncCloudWorkspace, subscribeCloudWorkspaces } from "../../../state/cloud-workspace-catalog";
import { parseCloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";

const EMPTY_SKILLS: Skill[] = [];
const NO_COMMANDS: AvailableCommand[] = [];

/** The "/" list a chat offers: its session's commands over the project's
 *  skills. Shared by the composer and the sent bubble, which shows the same
 *  commands the same way. */
export function useSlashCommands({ cwd, agentId, availableCommands, active, discoverSkills = true, offers }: {
  cwd: string | null | undefined;
  agentId: string | null | undefined;
  availableCommands: readonly AvailableCommand[];
  active: boolean;
  discoverSkills?: boolean;
  /** Which of them the chat's place can do. The same function while that doesn't change. */
  offers?: (command: AvailableCommand) => boolean;
}): { slashCommands: AvailableCommand[]; skillSources: Skill[] } {
  // Project skills (<cwd>/skills/*.md) populate the picker the moment "/" opens,
  // with no live session, and are Cursor's only skill source.
  const skillKey = discoverSkills ? skillCatalogKey(cwd ?? null, agentId ?? null) : null;
  const skillDiscoveryReady = useSyncExternalStore(subscribeCloudWorkspaces, () => {
    const target = parseCloudWorkspaceKey(cwd);
    return !target || canBackgroundSyncCloudWorkspace(target);
  });
  const skillSnapshot = useCachedRead(skillCatalog, skillKey, fetchSkillCatalog, {
    maxAgeMs: 10_000, enabled: active && skillDiscoveryReady,
  });
  const skillSources = skillSnapshot.data ?? EMPTY_SKILLS;
  const projectSkills = useMemo<AvailableCommand[]>(() => skillSources.map(skill => ({
    name: skill.id, description: skill.description || skill.name, kind: "skill",
  })), [skillSources]);
  // Claude lists a person's own commands once it runs. Read their files before
  // that, so theirs already wins over one Zeros runs under the same name.
  const ownCommandKey = discoverSkills && agentId === "claude" && availableCommands.length === 0
    ? agentCommandCatalogKey(cwd, agentId) : null;
  const ownCommands = useCachedRead(agentCommandCatalog, ownCommandKey, fetchAgentCommandCatalog, {
    maxAgeMs: 10_000, enabled: active,
  }).data ?? NO_COMMANDS;
  const slashCommands = useMemo(
    // Runtime entries take precedence over project skills of the same kind in Codex.
    () => {
      const commands = filterCloudNativeCommands(composerCommandsFor(
        agentId ?? null,
        (agentId === "codex" ? mergeCodexCommands : mergeCommands)(projectSkills, ownCommands, availableCommands),
      ), cwd, agentId);
      return offers ? commands.filter(offers) : commands;
    },
    [agentId, availableCommands, ownCommands, projectSkills, cwd, offers],
  );
  return { slashCommands, skillSources };
}
