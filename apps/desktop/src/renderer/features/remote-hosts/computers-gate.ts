import { getTeamStoreState, useTeams } from "../team/team-store";
import type { Me } from "../team/control-plane";

// Electron independently checks the same capability for the active session.
const said = (me: Me | null | undefined) => me?.capabilities?.remoteMachines === true;

export const computersActive = (): boolean => said(getTeamStoreState().me);

export function useComputersActive(): boolean {
  const { me } = useTeams();
  return said(me);
}

/** Zeros said no. False while the account isn't known yet. */
export function useComputersRefused(): boolean {
  const { me } = useTeams(), active = useComputersActive();
  return !!me && !active;
}
