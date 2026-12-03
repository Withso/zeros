import type { AcpProviderDescriptor } from "../acp/descriptor";
import { resolveAcpRuntime } from "../acp/runtime";
import {
  antigravityAcpArgs,
  antigravityAuthenticateMethod,
  antigravityCredentialReady,
  antigravityEnvironment,
} from "./launch";
import { antigravityPackage } from "./runtime";
import { acpCredentialSnapshot } from "../../provider-credentials";
import { enrichAntigravityUpdate } from "./updates";
import { readAntigravityUsage } from "./usage";

const nativeKeychain = {
  kind: "keychain",
  service: "gemini",
  account: "antigravity",
} as const;

export const antigravityProvider: AcpProviderDescriptor = {
  ...antigravityPackage,
  name: "Antigravity",
  description: "Google Antigravity CLI",
  docsUrl: "https://antigravity.google/docs/cli/acp",
  processModel: "per-chat",
  followUp: "steer",
  outputTokens: "includes-thought",
  authProbe: {
    kind: "any-of",
    probes: [
      { kind: "file", paths: ["~/.gemini/antigravity-cli/antigravity-oauth-token"] },
      nativeKeychain,
    ],
  },
  loginCommand: { binary: "agy", args: ["acp", "--login"] },
  credentialReady: antigravityCredentialReady,
  projectEnvironment: antigravityEnvironment,
  authenticateMethod: antigravityAuthenticateMethod,
  async launch(context, credential) {
    return {
      cwd: context.cwd,
      env: context.env ?? {},
      args: await antigravityAcpArgs(credential?.method === "api-key"),
    };
  },
  account: {
    async readQuota(opts) {
      const credential = acpCredentialSnapshot("antigravity");
      if (credential?.method === "api-key") return null;
      const env = antigravityEnvironment(opts.env ?? {}, credential);
      const { executable, version } = await resolveAcpRuntime(
        antigravityPackage,
        opts.cliBinary,
        { ...opts, env },
      );
      const [primary, secondary] = await readAntigravityUsage({
        command: executable,
        version,
        cwd: opts.cwd,
        env,
        executionBoundary: opts.executionBoundary,
      });
      return primary
        ? {
            providerId: "antigravity",
            primary,
            secondary,
            fetchedAt: Date.now(),
          }
        : null;
    },
  },
  onSessionUpdate(update, context) {
    enrichAntigravityUpdate(update, context.nativeSessionId);
  },
};
