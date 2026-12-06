import { createPrivateKey, type KeyObject } from "node:crypto";

export type IosApnsConfig = { keyId: string; teamId: string; privateKey: KeyObject };

export function loadIosApnsConfig(env: NodeJS.ProcessEnv, iosEnabled: boolean): IosApnsConfig | null {
  const keyId = env.IOS_APNS_KEY_ID?.trim(), teamId = env.IOS_APNS_TEAM_ID?.trim();
  const pem = env.IOS_APNS_PRIVATE_KEY?.trim();
  if (!keyId && !teamId && !pem) return null;
  if (!keyId || !/^[A-Z0-9]{10}$/.test(keyId)) throw new Error("Invalid environment: IOS_APNS_KEY_ID");
  if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) throw new Error("Invalid environment: IOS_APNS_TEAM_ID");
  if (!pem || pem.length > 16_384) throw new Error("Invalid environment: IOS_APNS_PRIVATE_KEY");
  let privateKey: KeyObject;
  try { privateKey = createPrivateKey(pem.replaceAll("\\n", "\n")); }
  catch { throw new Error("Invalid environment: IOS_APNS_PRIVATE_KEY"); }
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new Error("Invalid environment: IOS_APNS_PRIVATE_KEY");
  return iosEnabled ? { keyId, teamId, privateKey } : null;
}
