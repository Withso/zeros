import type { AcpProviderDescriptor } from "../acp/descriptor";
import { resolveAcpRuntime } from "../acp/runtime";
import { antigravityAcpArgs, antigravityAuthenticateMethod, antigravityCredentialReady, antigravityEnvironment } from "./launch";
import { antigravityPackage } from "./runtime";
import { readAntigravityCatalog } from "./catalog";
import { enrichAntigravityUpdate } from "./updates";
import { readAntigravityUsage } from "./usage";

export const antigravityProvider: AcpProviderDescriptor = {
  ...antigravityPackage,
  name: "Antigravity",
  description: "Google Antigravity CLI",
  docsUrl: "https://antigravity.google/docs/cli/acp",
  processModel: "per-chat",
  followUp: "steer",
  outputTokens: "includes-thought",
  authProbe: { kind: "file", paths: ["~/.gemini/antigravity-cli/cache/acp-auth-state.json"] },
  loginCommand: { binary: "agy", args: ["acp", "--login"] },
  credentialReady: antigravityCredentialReady,
  projectEnvironment: antigravityEnvironment,
  authenticateMethod: antigravityAuthenticateMethod,
  async launch(context, credential) {
    return { cwd: context.cwd, env: context.env ?? {}, args: await antigravityAcpArgs(credential?.method === "apiKey") };
  },
  async discoverModels(context) {
    const { executable } = await resolveAcpRuntime(antigravityPackage, context.cliBinary, context);
    return (await readAntigravityCatalog({
      command: executable, cwd: context.cwd, env: context.env, executionBoundary: context.executionBoundary,
    })).models;
  },
  account: {
    async readQuota(opts) {
      if (opts.env?.GEMINI_API_KEY) return null;
      const { executable, version } = await resolveAcpRuntime(antigravityPackage, opts.cliBinary, opts);
      const [primary, secondary] = await readAntigravityUsage({
        command: executable, version, cwd: opts.cwd, env: opts.env, executionBoundary: opts.executionBoundary,
      });
      return primary ? { providerId: "antigravity", primary, secondary, fetchedAt: Date.now() } : null;
    },
  },
  onSessionUpdate(update, context) {
    enrichAntigravityUpdate(update, context.nativeSessionId);
  },
};
