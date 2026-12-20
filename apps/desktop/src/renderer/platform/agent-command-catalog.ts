import { shallow } from "zustand/shallow";
import { KeyedAsyncCache } from "../shared/lib/keyed-async-cache";
import type { AvailableCommand } from "@zeros/protocol/agent-events";
import { isCloudWorkspace } from "./bridge/cloud-workspace-key";
import { listAgentCommands } from "./app";

/** Create's "/" menu shares the last confirmed exact repository/provider command list during revalidation. */
export const agentCommandCatalog = new KeyedAsyncCache<AvailableCommand[]>({
  maxEntries: 32,
  maxWeight: 2 * 1024 * 1024,
  weightOf: commands => commands.reduce((size, command) => size + 2 * (command.name.length + command.description.length + (command.input?.hint.length ?? 0)), 0),
  reconcile: (previous, next) => previous?.length === next.length && previous.every((command, i) => shallow(command, next[i])) ? previous : next,
});

/** Null until a Local repository and agent are chosen: Create then lists built-ins only. */
export function agentCommandCatalogKey(cwd: string | null | undefined, agentId: string | null | undefined): string | null {
  return cwd && agentId && !isCloudWorkspace(cwd) ? JSON.stringify([cwd, agentId]) : null;
}

export function fetchAgentCommandCatalog(key: string): Promise<AvailableCommand[]> {
  const [cwd, agentId] = JSON.parse(key) as [string, string];
  return listAgentCommands(cwd, agentId);
}

export function loadAgentCommandCatalog(cwd: string | null | undefined, agentId: string | null | undefined): Promise<AvailableCommand[]> {
  const key = agentCommandCatalogKey(cwd, agentId);
  if (key === null) return Promise.resolve([]);
  return agentCommandCatalog.load(key, () => fetchAgentCommandCatalog(key), { maxAgeMs: 10_000 });
}
