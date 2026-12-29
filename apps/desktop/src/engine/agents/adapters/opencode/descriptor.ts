import { readOpenCodeSelectedModels } from "@zeros/protocol/opencode-providers";
import type { AcpProviderDescriptor } from "../acp/descriptor";
import { buildSpawnEnvWithLoginPath } from "../shared/login-shell-path";
import { OpenCodeBackgroundCommands } from "./background-commands";
import { openCodeEmptyPromptNotice, projectOpenCodeCommands } from "./commands";
import { OPENCODE_CHECKOUT_INSTRUCTIONS_ENV, openCodeCheckoutInstructions, writeOpenCodeInstructions } from "./checkout-instructions";
import { openCodeEnvironment, openCodeLaunchEnvironment } from "./environment";
import { outsideInstructionRefusal } from "./instruction-links";
import { OPENCODE_HOST_QUESTIONS_ENV, prepareOpenCodeHostQuestions, prepareOpenCodePermissions } from "./permission-defaults";
import { openCodeRuntime } from "./runtime";
import { openCodePermissionChild, projectOpenCodeTool, receiveOpenCodeChild } from "./updates";

export const openCodeDescriptor: AcpProviderDescriptor = {
  id: "opencode",
  name: "OpenCode",
  description: "Use OpenCode with its free models or connect your own model providers.",
  docsUrl: "https://opencode.ai/docs/",
  runtime: openCodeRuntime,
  processModel: "per-chat",
  backgroundCommands: options => new OpenCodeBackgroundCommands(options),
  followUp: "queue",
  credentialOptional: true,
  selectedModelIds: launch => readOpenCodeSelectedModels(launch.env),
  authProbe: { kind: "none" },
  loginCommand: { binary: "opencode", args: ["auth", "login"] },
  outputTokens: "excludes-thought",
  clientMetadata: { "opencode/child-session-updates": true },
  checkoutRefusal: cwd => outsideInstructionRefusal("OpenCode", cwd),
  launch: async context => {
    const env = await buildSpawnEnvWithLoginPath(context.env);
    const text = env[OPENCODE_CHECKOUT_INSTRUCTIONS_ENV] === "1" ? openCodeCheckoutInstructions(context.cwd) : "";
    const plugins = [await prepareOpenCodePermissions(), ...(env[OPENCODE_HOST_QUESTIONS_ENV] === "1" ? [await prepareOpenCodeHostQuestions()] : [])];
    return {
      args: ["acp"],
      cwd: context.cwd,
      env: openCodeLaunchEnvironment(env, plugins, text ? await writeOpenCodeInstructions(text) : undefined),
    };
  },
  projectEnvironment: openCodeEnvironment,
  notifications: { "opencode/session/child_update": receiveOpenCodeChild },
  onSessionUpdate(update, context) {
    projectOpenCodeCommands(update, context.runtimeVersion);
    projectOpenCodeTool(update, context);
  },
  emptyPromptNotice: openCodeEmptyPromptNotice,
  permissionChild: openCodePermissionChild,
};
