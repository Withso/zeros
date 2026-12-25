import type { MachineGithub } from "../../../../shared/remote-github-confirmation";
import { nativeInvoke } from "../../platform/runtime";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { useOwnMachines } from "./machine-people-store";

const cache = new KeyedAsyncCache<MachineGithub>({ maxEntries: 4 });
const keyed = () => JSON.stringify([getOrganizationStoreGeneration()]);
const ask = async (request: { action: "read" } | { action: "set"; on: boolean }) => {
  const answer = await nativeInvoke<MachineGithub | null>("remote_hosts_github", request);
  if (!answer) throw new Error("no answer");
  return answer;
};

/** GitHub on the person's own computers. Null while they have none. */
export function useMachineGithub(surfaceActive: boolean) {
  const { own } = useOwnMachines(surfaceActive), any = own.length > 0;
  const { data, error } = useRecoveringRead(cache, any ? keyed() : null, () => ask({ action: "read" }), { enabled: surfaceActive, maxAgeMs: 30_000 });
  return any ? { github: data, failed: !data && !!error, set: async (on: boolean) => { const key = keyed(); cache.setData(key, await ask({ action: "set", on })); } } : null;
}

/** The account's GitHub App was connected or disconnected. */
export const machineGithubMoved = () => cache.invalidate(keyed());
