import type { PermissionAsked } from "./chat-asks";
import { PermissionAlone } from "./next/asks/permission-ask";
import { PermissionCard } from "./permission-card";
import { twoSides } from "./two-sides";

/** What an agent of the agent wants to do, in its own tab. */
export const OpenedPermission = twoSides<PermissionAsked>(PermissionCard, PermissionAlone);
