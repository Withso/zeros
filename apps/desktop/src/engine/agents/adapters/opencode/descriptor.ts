import { readOpenCodeSelectedModels } from "@zeros/protocol/opencode-providers";
import type { AcpProviderDescriptor } from "../acp/descriptor";
import { buildSpawnEnvWithLoginPath } from "../shared/login-shell-path";
import { openCodeEnvironment } from "./environment";
import { openCodeRuntime } from "./runtime";
import { openCodePermissionChild, projectOpenCodeTool, receiveOpenCodeChild } from "./updates";

export const openCodeDescriptor: AcpProviderDescriptor = {
  id: "opencode",
  name: "OpenCode",
  description: "Use OpenCode with its free models or connect your own model providers.",
  docsUrl: "https://opencode.ai/docs/",
  runtime: openCodeRuntime,
  processModel: "per-chat",
  followUp: "queue",
  credentialOptional: true,
  selectedModelIds: launch => readOpenCodeSelectedModels(launch.env),
  authProbe: { kind: "none" },
  loginCommand: { binary: "opencode", args: ["auth", "login"] },
  outputTokens: "excludes-thought",
  clientMetadata: { "opencode/child-session-updates": true },
  launch: async context => ({
    args: ["acp"],
    cwd: context.cwd,
    env: await buildSpawnEnvWithLoginPath(context.env),
  }),
  projectEnvironment: openCodeEnvironment,
  notifications: { "opencode/session/child_update": receiveOpenCodeChild },
  onSessionUpdate: projectOpenCodeTool,
  permissionChild: openCodePermissionChild,
};
