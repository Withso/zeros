// Standalone control-plane builds mirror packages/protocol/src/ios-push.ts; contract.test.ts checks the wire shapes.
import { z } from "zod";

export const IOS_PUSH_FEATURE = "ios-push-registration-v1";
export const IOS_PUSH_INSTALLATION_LIMIT = 20;
export const IOS_PUSH_ACTIVITY_LIMIT = 8;
export const IosPushInstallationId = z.uuid().transform(id => id.toLowerCase());
export const IosPushActivityId = z.string().min(1).max(128).regex(/^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/);
const token = z.string().min(2).max(512).regex(/^(?:[A-Fa-f0-9]{2})+$/);
const version = z.string().max(128).refine(value => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(value);
  return !!match && match.slice(1, 4).every(part => Number.isSafeInteger(Number(part))) &&
    !(match[4] ?? "").split(".").some(part => /^0\d+$/.test(part));
});
export const IosPushInstallationSchema = z.object({
  installationId: IosPushInstallationId, deviceToken: token, apnsEnvironment: z.enum(["sandbox", "production"]),
  bundleId: z.enum(["build.zeros.ios.alpha", "build.zeros.ios"]), appVersion: version,
}).strict();
export const IosPushActivitySchema = z.object({ installationId: IosPushInstallationId, activityId: IosPushActivityId, token }).strict();
export const IosPushInstallationPath = z.object({ installationId: IosPushInstallationId }).strict();
export const IosPushActivityPath = IosPushInstallationPath.extend({ activityId: IosPushActivityId }).strict();
export const IosPushReplySchema = z.object({ ok: z.literal(true) }).strict();
export const IosPushErrorSchema = z.union([
  z.object({ error: z.literal("not_found") }),
  z.object({ error: z.object({ code: z.string(), message: z.string(), minimumVersion: version.optional() }) }),
]);
export type IosPushInstallation = z.infer<typeof IosPushInstallationSchema>;
export type IosPushActivity = z.infer<typeof IosPushActivitySchema>;
export type IosPushReply = z.infer<typeof IosPushReplySchema>;
