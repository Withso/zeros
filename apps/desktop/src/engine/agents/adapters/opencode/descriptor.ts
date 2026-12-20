import { readOpenCodeSelectedModels } from "@zeros/protocol/opencode-providers";
import type { AcpProviderDescriptor } from "../acp/descriptor";
import { buildSpawnEnvWithLoginPath } from "../shared/login-shell-path";
import { openCodeEmptyPromptNotice, projectOpenCodeCommands } from "./commands";
import { openCodeEnvironment, openCodeLaunchEnvironment } from "./environment";
import { openCodeOutsideInstructionLink, shownPath } from "./instruction-links";
import { prepareOpenCodePermissions } from "./permission-defaults";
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
  async checkCheckout(cwd) {
    const link = await openCodeOutsideInstructionLink(cwd);
    if (link) throw new Error(`OpenCode can't run in this checkout: ${shownPath(link)} links outside it, and OpenCode would read that file as instructions. Replace the link with a plain file.`);
  },
  launch: async context => ({
    args: ["acp"],
    cwd: context.cwd,
    env: openCodeLaunchEnvironment(await buildSpawnEnvWithLoginPath(context.env), await prepareOpenCodePermissions()),
  }),
  projectEnvironment: openCodeEnvironment,
  notifications: { "opencode/session/child_update": receiveOpenCodeChild },
  onSessionUpdate(update, context) {
    projectOpenCodeCommands(update, context.runtimeVersion);
    projectOpenCodeTool(update, context);
  },
  emptyPromptNotice: openCodeEmptyPromptNotice,
  permissionChild: openCodePermissionChild,
};
