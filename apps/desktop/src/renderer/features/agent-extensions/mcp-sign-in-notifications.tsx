import { useEffect, useRef } from "react";
import { useAuth } from "../auth/use-auth";
import { useActiveOrganization } from "../team/team-store";
import { usableCloudOrganization } from "../team/cloud-owner";
import { captureOrganizationMcpOwner, requestOrganizationMcpConnect } from "../agent/cloud-failure-navigation";
import { useWorkspaceDispatch } from "../../state/store";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { getSetting, setSetting } from "../../platform/settings";
import { toast } from "../../shared/ui/primitives/elements";
import { cloudMcpCache, cloudMcpKey, readCloudMcp } from "./mcp-cloud-api";
import { mcpSignInAlerts, mcpSignInClaimedByChat, mcpSignInToastId, readMcpSignInMemory } from "./mcp-sign-in-alerts";

/** How stale the shared list may be before focusing the app reads it again. */
const LIST_MAX_AGE_MS = 5 * 60_000;

/** One toast with Connect when a cloud MCP server this person uses needs
 * sign-in again. Reads the same keyed list Customize shows. */
export function McpSignInNotifications() {
  const { status, userId } = useAuth();
  const organization = usableCloudOrganization(useActiveOrganization());
  const dispatch = useWorkspaceDispatch();
  const organizationId = status === "authenticated" && userId ? organization?.id ?? null : null;
  const key = organizationId ? cloudMcpKey(organizationId, "local") : null;
  const read = useRecoveringRead(cloudMcpCache, key, readCloudMcp, { enabled: key !== null, maxAgeMs: LIST_MAX_AGE_MS });
  const { refresh, updatedAt } = read;
  const updatedRef = useRef(updatedAt);
  updatedRef.current = updatedAt;

  useEffect(() => {
    if (!key) return;
    const onFocus = () => {
      if (document.visibilityState !== "hidden" && Date.now() - (updatedRef.current ?? 0) > LIST_MAX_AGE_MS) refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [key, refresh]);

  useEffect(() => {
    if (!organizationId || !userId || !read.data || read.data !== cloudMcpCache.getSnapshot(key!).data) return;
    const memoryKey = `mcp-sign-in-alerts:${userId}:${organizationId}`;
    const { alerts, memory } = mcpSignInAlerts(read.data, readMcpSignInMemory(getSetting<unknown>(memoryKey, null)));
    setSetting(memoryKey, memory);
    for (const alert of alerts) {
      if (mcpSignInClaimedByChat(organizationId, alert.id)) continue;
      const owner = captureOrganizationMcpOwner(organizationId);
      toast(`${alert.name} needs sign-in`, {
        id: mcpSignInToastId(organizationId, alert.id),
        description: "Connect it to keep using its tools.",
        action: {
          label: "Connect",
          onClick: () => {
            if (requestOrganizationMcpConnect(organizationId, alert.id, owner)) dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" });
          },
        },
      });
    }
  }, [organizationId, userId, key, read.data, dispatch]);
  return null;
}
