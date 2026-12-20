// Opening what a Bot produced. Access is checked again on every open: the
// reference in history names a result, never a destination.

import { useCallback, useEffect, useRef } from "react";

import { getBotResult, type BotResult } from "../../platform/cloud-bots";
import { shellOpenUrl } from "../../platform/app";
import { openLocalLink, resolveLocalLinkScheme } from "../../platform/local-links";

/** Opens only while `isCurrent()` still holds after every await: leaving the
 * Bot, the page or the owner before the answer arrives opens nothing. */
export async function openBotResult(
  organizationId: string,
  botId: string,
  result: Pick<BotResult, "id">,
  isCurrent: () => boolean,
): Promise<boolean> {
  const target = await getBotResult(organizationId, botId, result.id);
  if (!isCurrent()) return false;
  if (target.kind === "git") {
    await shellOpenUrl(target.url);
    return true;
  }
  const scheme = await resolveLocalLinkScheme();
  if (!isCurrent()) return false;
  openLocalLink({ scheme, kind: "cloud-workspace", organizationId, workspaceId: target.workspaceId, chatId: target.chatId });
  return true;
}

/** A generation that changes whenever the surface stops being the one the owner acted on. */
export function useCurrentGate(active: boolean, ...identity: readonly unknown[]): () => () => boolean {
  const generation = useRef(0);
  const live = useRef(active);
  const key = JSON.stringify(identity);
  useEffect(() => {
    live.current = active;
    generation.current++;
  }, [active, key]);
  useEffect(() => () => {
    live.current = false;
    generation.current++;
  }, []);
  return useCallback(() => {
    const at = generation.current;
    return () => live.current && generation.current === at;
  }, []);
}
