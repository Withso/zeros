import { isLocalDevelopment } from "../../platform/runtime";
import { isInternalFeatureEnabled, useInternalFeature } from "../settings/internal-features";
import { getTeamStoreState, useTeams } from "../team/team-store";
import type { Me } from "../team/control-plane";

// Zeros' server says in `/v1/me` who may use other computers, and Electron main asks it the same: no role stands here, so it can
// open them to more people without a new app. A build from source also has a switch, for work without a server.
const said = (me: Me | null | undefined) => me?.capabilities?.remoteMachines === true;

export const computersActive = (): boolean => said(getTeamStoreState().me) || (isLocalDevelopment() && isInternalFeatureEnabled("remoteWorkspaces"));

export function useComputersActive(): boolean {
  const { me } = useTeams(), [on] = useInternalFeature("remoteWorkspaces");
  return said(me) || (isLocalDevelopment() && on);
}

/** Zeros said no. False while the account isn't known yet. */
export function useComputersRefused(): boolean {
  const { me } = useTeams(), active = useComputersActive();
  return !!me && !active;
}
