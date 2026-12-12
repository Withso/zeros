import { relative } from "node:path";
import { buildFirstTurnInstructionBody } from "@zeros/protocol/system-instructions";
import type { WorkerRepository, WorkspaceScope } from "./scope";

export interface RepositoryInstructionContext {
  targetBranch: string;
  generalPreferences?: string;
}

/**
 * The first-turn instructions Local sends, for a cloud chat: the workspace
 * folder (the project folder for several repositories), each target branch
 * and each repository's General preferences. A repository whose context
 * cannot be read keeps its configured base and adds no preferences.
 */
export async function workspaceAgentInstructions(scope: WorkspaceScope,
  context: (entry: WorkerRepository) => Promise<RepositoryInstructionContext> | undefined): Promise<string> {
  const entries = await Promise.all(scope.repositories.map(async entry => ({ entry,
    folder: relative(scope.workspaceRoot, entry.checkoutPath),
    context: await context(entry)?.catch(() => undefined) ?? { targetBranch: entry.baseBranch } })));
  const preferences = entries.flatMap(({ folder, context }) => {
    const text = context.generalPreferences?.trim();
    if (!text) return [];
    return [scope.several ? `General preferences for \`${folder}/\`:\n${text}` : text];
  });
  return buildFirstTurnInstructionBody({
    workspaceDir: scope.workspaceRoot,
    targetBranch: entries[0]?.context.targetBranch ?? null,
    ...(scope.several ? { repositories: entries.map(({ folder, context }) => ({ folder, targetBranch: context.targetBranch })) } : {}),
    customInstructions: preferences.join("\n\n") || null,
  });
}
