import { createPrivateKey, sign } from "node:crypto";
export type DriveSettings = { key: Buffer; origin: string; desktop?: boolean };
export function driveSettings(env: NodeJS.ProcessEnv): DriveSettings | undefined {
  if (!env.DRIVE_SIGNING_KEY) return;
  const key = Buffer.from(env.DRIVE_SIGNING_KEY, "base64url");
  const origin = env.DRIVE_ROOM_ORIGIN;
  if (
    key.length !== 32 ||
    key.toString("base64url") !== env.DRIVE_SIGNING_KEY ||
    !origin ||
    !origin.startsWith("https://") ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin
  )
    throw new Error("Invalid Drive settings");
  return { key, origin, desktop: env.ZEROS_DRIVE_CLOUD_ENABLED?.trim().toLowerCase() === "true" };
}

export function signer(settings: DriveSettings) {
  const key = createPrivateKey({
    format: "der",
    type: "pkcs8",
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), settings.key]),
  });
  return (domain: "drive-v1." | "drive-remove-v1." | "drive-space-v1." | "drive-empty-v1.", value: object) => {
    const body = Buffer.from(JSON.stringify(value)).toString("base64url");
    return body + "." + sign(null, Buffer.from(domain + body), key).toString("base64url");
  };
}
