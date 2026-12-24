import { z } from "zod";

/** A chat in Cloud, as the app's windows name it (renderer/platform/bridge/cloud-workspace-key.ts). */
const place = z.object({ organizationId: z.uuid(), workspaceId: z.uuid(), chatId: z.string().min(1) });
export type CloudSession = z.infer<typeof place>;
export const cloudSessionId = ({ organizationId, workspaceId, chatId }: CloudSession): string =>
  `cloud:${organizationId.toLowerCase()}:${workspaceId.toLowerCase()}:${encodeURIComponent(chatId)}`;
export function parseCloudSessionId(value: string): CloudSession | null {
  const [kind, organizationId, workspaceId, chat, ...more] = value.split(":");
  if (kind !== "cloud" || more.length || !chat) return null;
  try { return place.safeParse({ organizationId, workspaceId, chatId: decodeURIComponent(chat) }).data ?? null; }
  catch { return null; }
}
