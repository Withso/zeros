import { generateKeyPairSync } from "node:crypto";

// Inert credentials for exercising the hosted boot contract. No provider is contacted.
const signingKey = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
export function hostedTestEnv(channel: string | undefined = "alpha"): NodeJS.ProcessEnv {
  if (channel !== "alpha" && channel !== "production") return {};
  return {
    REMOTE_DIRECTORY_SECRETS: `1:${"ab".repeat(32)}`, REMOTE_RELAY_SECRET: "cd".repeat(32),
    BOAT_API_KEY: "fixture", CLOUD_V2_WORKER_SIGNING_KEY: signingKey,
    CLOUD_V2_API_URL: "https://api.example.test", CLOUD_V2_REALTIME_URL: "wss://realtime.example.test",
    CLOUD_V2_RUNTIME_SHA256: "a".repeat(64), CLOUD_V2_RUNTIME_STORE_ENDPOINT: "https://storage.example.test",
    CLOUD_V2_RUNTIME_STORE_BUCKET: "test", CLOUD_V2_RUNTIME_STORE_ACCESS_KEY_ID: "fixture", CLOUD_V2_RUNTIME_STORE_SECRET_ACCESS_KEY: "fixture",
  };
}
