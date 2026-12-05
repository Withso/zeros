/** Main → renderer: a worker frame for a cloud terminal on this Mac's direct socket (or a lost-host exit). */
export const CLOUD_TERMINAL_FRAME_EVENT = "cloud-terminal:frame";
/** Main → renderer: a workspace's direct terminal socket came back after a drop; its terminals reattach. */
export const CLOUD_TERMINAL_RECONNECTED_EVENT = "cloud-terminal:reconnected";
export type CloudTerminalFrameEvent = { workspaceId: string; frame: Record<string, unknown> };
export type CloudTerminalReconnectedEvent = { workspaceId: string };
