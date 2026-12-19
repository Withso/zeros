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
import { antigravityFailureNotice, enrichAntigravityUpdate, markAntigravityMcpCall } from "./updates";
import { readAntigravityUsage } from "./usage";

export const antigravityProvider: AcpProviderDescriptor = {
  ...antigravityPackage,
  name: "Antigravity",
  description: "Google Antigravity CLI",
  docsUrl: "https://antigravity.google/docs/cli/acp",
  processModel: "per-chat",
  followUp: "steer",
  mcpSchemaDialect: "re2",
  outputTokens: "includes-thought",
  effortConfigId: "thought_level",
  authProbe: {
    kind: "any-of",
    probes: [
      {
        kind: "file",
        paths: ["~/.gemini/antigravity-cli/antigravity-oauth-token"],
      },
      { kind: "keychain", service: "gemini", account: "antigravity" },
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
    const failure = antigravityFailureNotice(update);
    if (failure) {
      context.emit(failure);
      return false;
    }
    enrichAntigravityUpdate(update, context.nativeSessionId);
    markAntigravityMcpCall(update, context.mcpServers ?? []);
  },
};
