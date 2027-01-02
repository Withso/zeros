import { randomUUID } from "node:crypto";
import { providerBindingForResume } from "@zeros/protocol/identities";
import type {
  AdvertisedModel,
  AgentSessionConfigOption,
  InitializeResponse,
} from "@zeros/protocol/agent-events";
import type { AgentManifestEntry } from "../../registry";
import {
  AgentFailureError,
  type AgentAdapter,
  type AgentAdapterContext,
  type AgentFailureStage,
  type ProviderCredentialUpdate,
} from "../../types";
import {
  acpCredentialSnapshot,
  acpCredentialUnavailable,
} from "../../provider-credentials";
import { spawnStdioAgent } from "../shared/stdio-process";
import type { AcpLaunchContext, AcpProviderDescriptor } from "./descriptor";
import { resolveAcpRuntime } from "./runtime";
import { JsonRpcRequestError } from "../shared/jsonrpc";
import { acpRequestFailure } from "./failure";
import { AcpSession } from "./session";

export {
  resolveAcpRuntime,
  inspectAcpRuntime,
  acpRuntimeLocation,
} from "./runtime";
export type {
  AcpProviderDescriptor,
  AcpRuntimeManifest,
  AcpRuntimeTarget,
  AcpLaunchContext,
  AcpExtensionContext,
} from "./descriptor";

const IDLE_MS = 30 * 60_000;

interface Slot {
  executionId: string;
  launch: AcpLaunchContext;
  resumeId?: string;
  native?: AcpSession;
  opening?: Promise<AcpSession>;
  retiring?: Promise<void>;
  idle?: NodeJS.Timeout;
  restart: boolean;
  admission?: AbortController;
  fork?: boolean;
  resumedFresh: boolean;
  hasLocalTranscript: boolean;
  settings: { revision: number; posture: string; asksEachStep?: boolean };
}

function metadata(
  session: AcpSession,
  selectedModelIds?: string[],
): InitializeResponse {
  const option = session.options.find((o) => o.category === "model");
  return option?.type === "select"
    ? {
        ...session.initialize,
        _meta: {
          modelsAccountScoped: true,
          selectedModelIds,
          models: option.options.map((c) => ({
            value: c.value,
            label: c.name,
            description: c.description,
          })),
        },
      }
    : session.initialize;
}

export function createAcpAdapter(
  ctx: AgentAdapterContext,
  provider: AcpProviderDescriptor,
) {
  const slots = new Map<string, Slot>();
  const agentId = provider.id;

  function checkConnection(launch: AcpLaunchContext) {
    if (acpCredentialUnavailable(agentId)) {
      throw new Error(
        "Re-enter the saved connection for " + provider.name + ".",
      );
    }
    if (
      launch.authenticationContext &&
      ctx.authenticationContext &&
      launch.authenticationContext !== ctx.authenticationContext()
    ) {
      throw new Error(
        "The agent connection changed during startup. Retry this action.",
      );
    }
  }

  function requireSlot(id: string) {
    const slot = slots.get(id);
    if (!slot) throw new Error("ACP execution is closed");
    return slot;
  }

  async function retire(slot: Slot) {
    clearTimeout(slot.idle);
    if (slot.native) {
      const native = slot.native;
      slot.native = undefined;
      slot.retiring = native.close();
    }
    await slot.retiring;
  }

  function armIdle(slot: Slot) {
    clearTimeout(slot.idle);
    if (
      slots.get(slot.executionId) !== slot ||
      !slot.native ||
      slot.native.busy ||
      slot.native.backgroundCommands?.hasWork ||
      slot.native.workingChildren.size
    )
      return;
    slot.idle = setTimeout(() => {
      void retire(slot).catch(() => {});
    }, IDLE_MS);
    slot.idle.unref();
  }

  async function checkCheckout({ cwd, env }: AcpLaunchContext, stage: AgentFailureStage) {
    const message = await provider.checkoutRefusal?.(cwd, env);
    if (message) throw new AgentFailureError({ kind: "protocol-error", agentId, stage, message });
  }

  async function open(slot: Slot) {
    const { launch, executionId } = slot;
    slot.restart = false;
    await retire(slot);
    checkConnection(launch);
    const runtime = await resolveAcpRuntime(provider, launch.cliBinary, launch);
    checkConnection(launch);
    await checkCheckout(launch, slot.resumeId ? "loadSession" : "newSession");
    checkConnection(launch);
    const credential = acpCredentialSnapshot(agentId);
    const { guard, ...input } = await provider.launch(launch, credential);
    const childEnv =
      provider.projectEnvironment?.(input.env, credential) ?? input.env;
    checkConnection(launch);
    if (slots.get(executionId) !== slot)
      throw new Error("ACP admission was cancelled");
    const child = spawnStdioAgent({
      ...input,
      env: childEnv,
      command: runtime.executable,
      executionBoundary: launch.executionBoundary,
    });
    const session = new AcpSession(
      executionId,
      ctx,
      provider,
      child,
      () => armIdle(slot),
      () => {
        if (slot.native === session) slot.native = undefined;
      },
      slot.settings,
      guard,
    );
    slot.native = session;
    try {
      slot.resumedFresh = await session.open(
        input.cwd,
        input.env,
        launch.mcpServers ?? ctx.mcpServers,
        slot.resumeId,
        provider.authenticateMethod?.(childEnv),
        slot.fork,
        slot.hasLocalTranscript,
      );
      slot.hasLocalTranscript = true;
      checkConnection(launch);
      if (slots.get(executionId) !== slot || slot.native !== session)
        throw new Error("ACP admission was cancelled");
      if (slot.resumeId && slot.resumeId !== session.nativeId) {
        ctx.emit.onSessionUpdate(agentId, {
          executionId,
          sessionId: executionId,
          update: {
            sessionUpdate: "provider_binding_update",
            providerBinding: providerBindingForResume(
              agentId,
              session.nativeId!,
            ),
            resumedFresh: slot.resumedFresh,
          },
        });
      }
      if (slot.resumeId && !slot.fork) {
        ctx.emit.onSessionUpdate(agentId, {
          sessionId: executionId,
          executionId,
          update: {
            sessionUpdate: "session_config_options_update",
            configOptions: session.options,
            configRevision: session.configRevision,
          },
        });
      }
      slot.resumeId = session.nativeId;
      armIdle(slot);
      return session;
    } catch (error) {
      await session.close();
      if (slot.native === session) slot.native = undefined;
      if (error instanceof JsonRpcRequestError)
        throw acpRequestFailure(error, agentId, slot.resumeId ? "loadSession" : "newSession");
      throw error;
    }
  }

  function live(id: string): Promise<AcpSession> {
    const slot = requireSlot(id);
    if (slot.opening) return slot.opening;
    if (slot.native && (!slot.restart || slot.native.busy || slot.native.backgroundCommands?.hasWork))
      return Promise.resolve(slot.native);
    slot.opening = open(slot).finally(() => {
      slot.opening = undefined;
    });
    return slot.opening;
  }

  /** The chat's effort (ZEROS_THINKING_EFFORT) as the provider's own effort
   *  option, when it names one. Agents reset it on a model switch, so it is
   *  sent again after each. A level the model lacks, or a busy session, leaves
   *  the agent's own choice. */
  async function applyEffort(native: AcpSession, env: Record<string, string> | undefined) {
    const value = env?.ZEROS_THINKING_EFFORT;
    if (!provider.effortConfigId || !value) return;
    const option = native.options.find((o) => o.id === provider.effortConfigId);
    if (option?.type !== "select" || option.currentValue === value || !option.options.some((o) => o.value === value)) return;
    await native.setConfig(option.id, value).catch(() => {});
  }

  async function create(
    launch: AcpLaunchContext,
    resumeId?: string,
    fork?: boolean,
    hasLocalTranscript = true,
  ) {
    const id = launch.executionId ?? randomUUID();
    if (slots.has(id)) throw new Error("ACP execution already exists");
    const slot: Slot = {
      launch,
      executionId: id,
      resumeId,
      fork,
      resumedFresh: false,
      hasLocalTranscript,
      restart: false,
      settings: { revision: 0, posture: "ask" },
    };
    slots.set(id, slot);
    try {
      const native = await live(id);
      await applyEffort(native, launch.env);
      const session = {
        executionId: id,
        sessionId: id,
        providerBinding: providerBindingForResume(agentId, native.nativeId!),
        configOptions: native.options,
        configRevision: native.configRevision,
        followUpPolicy: provider.followUp,
        modes: native.modes,
        ...(slot.resumedFresh
          ? { resumedFresh: true, replacementSessionId: native.nativeId }
          : {}),
      };
      return {
        session,
        initialize: metadata(native, provider.selectedModelIds?.(launch)),
      };
    } catch (error) {
      if (slots.get(id) === slot) slots.delete(id);
      throw error;
    }
  }

  async function disposeSession(id: string) {
    const slot = slots.get(id);
    if (!slot) return;
    slots.delete(id);
    slot.admission?.abort();
    await retire(slot);
    await slot.opening?.catch(() => {});
  }

  function updateCredentials(update: ProviderCredentialUpdate) {
    const slot = requireSlot(update.sessionId);
    const env = { ...slot.launch.env };
    for (const key of update.keys) {
      if (update.env[key] === undefined) delete env[key];
      else env[key] = update.env[key];
    }
    slot.launch = {
      ...slot.launch,
      env,
      cliBinary: update.cliBinary,
      authenticationContext: update.authenticationContext,
    };
    slot.restart = true;
    return Promise.resolve();
  }

  return {
    agentId,
    acceptsGatewayPrefixLength: true,
    capabilityPorts: {
      account: provider.account,
      backgroundWork: provider.backgroundCommands && !ctx.onHost ? {
        stopTask: async ({ sessionId, taskId }) => {
          const commands = slots.get(sessionId)?.native?.backgroundCommands;
          if (!commands) throw new Error("This command is no longer running.");
          await commands.stop(taskId);
        },
        readTaskOutput: async ({ sessionId, taskId }) => {
          const commands = slots.get(sessionId)?.native?.backgroundCommands;
          if (!commands) throw new Error("This task's output is no longer available.");
          return commands.output(taskId);
        },
        promptAdmission: ({ sessionId }) => {
          const slot = slots.get(sessionId);
          if (slot?.native?.backgroundCommands?.hasWork) return slot.restart ? "restart" : "reuse";
          return undefined;
        },
      } : undefined,
      eachStep: {
        begin: ({ sessionId }) => { requireSlot(sessionId).settings.asksEachStep = true; },
        end: ({ sessionId }) => {
          const slot = slots.get(sessionId);
          if (slot) slot.settings.asksEachStep = false;
        },
      },
      conversation: {
        forkProviderBinding: async (opts) => {
          if (opts.providerBinding.providerId !== agentId)
            throw new Error("Invalid ACP fork binding");
          const executionId = randomUUID();
          try {
            const { session } = await create(
              { ...opts, executionId },
              opts.providerBinding.resumeId,
              true,
            );
            return { providerBinding: session.providerBinding };
          } finally {
            await disposeSession(executionId);
          }
        },
      },
      interaction: {
        respondToPermission: ({ permissionId, response }) => {
          for (const slot of slots.values())
            if (slot.native?.respond(permissionId, response)) return true;
          return false;
        },
      },
      turnControl: {
        steer: async ({ sessionId, prompt, gatewayPrefixLength }) =>
          requireSlot(sessionId).native?.steer(prompt, gatewayPrefixLength) ?? "queued",
        setMode: async ({ sessionId, modeId }) =>
          (await live(sessionId)).setMode(modeId),
      },
      runtimeConfiguration: {
        setConfigOption: async ({ sessionId, configId, value, revision }) => {
          const native = await live(sessionId);
          await native.setConfig(configId, value, revision);
          return {
            configOptions: native.options,
            configRevision: native.configRevision,
          };
        },
        setModel: async ({ sessionId, model }) => {
          const native = await live(sessionId);
          const option = native.options.find((o) => o.category === "model");
          if (!option)
            throw new Error("This ACP agent did not offer a model option");
          await native.setConfig(option.id, model);
          await applyEffort(native, requireSlot(sessionId).launch.env);
        },
        ...(provider.effortConfigId
          ? {
              updateConfig: async ({ sessionId, env }: { sessionId: string; env: Record<string, string> }) => {
                const slot = requireSlot(sessionId);
                const effort = env.ZEROS_THINKING_EFFORT;
                if (!effort) return;
                slot.launch = { ...slot.launch, env: { ...slot.launch.env, ZEROS_THINKING_EFFORT: effort } };
                await applyEffort(await live(sessionId), slot.launch.env);
              },
            }
          : {}),
        updateCredentials,
      },
    },
    initialize: async (): Promise<InitializeResponse> => ({
      protocolVersion: 1,
      agentInfo: { name: provider.name },
      agentCapabilities: {
        steering: provider.followUp === "steer",
        followUpPolicy: provider.followUp,
      },
    }),
    initializeSession: async (id: string) => {
      const slot = requireSlot(id);
      const session = slot.native;
      return session
        ? metadata(session, provider.selectedModelIds?.(slot.launch))
        : {
            protocolVersion: 1,
            agentCapabilities: {
              followUpPolicy: provider.followUp,
              steering: provider.followUp === "steer",
            },
          };
    },
    discoverProviderModels: async (
      launch: AcpLaunchContext,
    ): Promise<AdvertisedModel[]> => {
      checkConnection(launch);
      if (provider.discoverModels) {
        const env =
          provider.projectEnvironment?.(
            launch.env ?? {},
            acpCredentialSnapshot(agentId),
          ) ?? launch.env;
        const models = await provider.discoverModels({ ...launch, env }, ctx);
        checkConnection(launch);
        return models;
      }
      if (provider.effortConfigId)
        return discoverAcpModelEfforts(provider, ctx, launch, provider.effortConfigId);
      const options = await discoverAcpSessionOptions(provider, ctx, launch);
      const model = options.find((option) => option.category === "model");
      return model?.type === "select"
        ? model.options.map((choice) => ({
            value: choice.value,
            label: choice.name,
            description: choice.description,
            group: choice.group,
          }))
        : [];
    },
    newSession: (opts: AcpLaunchContext) => create(opts),
    loadSession: async (opts: Parameters<AgentAdapter["loadSession"]>[0]) => {
      if (opts.providerBinding && opts.providerBinding.providerId !== agentId)
        throw new Error("ACP provider binding belongs to another agent");
      return (
        await create(
          opts,
          opts.providerBinding?.resumeId ?? opts.sessionId,
          false,
          opts.hasLocalTranscript,
        )
      ).session;
    },
    listSessions: async () => ({
      sessions: [...slots.values()]
        .filter((s) => s.resumeId)
        .map((s) => ({
          sessionId: s.executionId,
          cwd: s.launch.cwd,
          providerBinding: providerBindingForResume(agentId, s.resumeId!),
        })),
    }),
    prompt: async (opts: Parameters<AgentAdapter["prompt"]>[0]) => {
      const slot = requireSlot(opts.sessionId);
      if (slot.admission) throw new Error("An ACP turn is already in progress");
      const admission = new AbortController();
      slot.admission = admission;
      try {
        await checkCheckout(slot.launch, "prompt");
        const session = await live(opts.sessionId);
        return await session.prompt(opts, admission.signal);
      } finally {
        if (slot.admission === admission) slot.admission = undefined;
      }
    },
    cancel: async ({ sessionId, foregroundPrompt }: Parameters<AgentAdapter["cancel"]>[0]) => {
      const slot = slots.get(sessionId);
      if (slot?.native?.backgroundCommands?.hasWork && !foregroundPrompt && !slot.admission && !slot.native.busy) {
        return slot.native.backgroundCommands.stopAll();
      }
      slot?.admission?.abort();
      slot?.native?.cancel();
    },
    disposeSession,
    dispose: async () => {
      await Promise.all([...slots.keys()].map(disposeSession));
    },
  } satisfies AgentAdapter;
}

export function acpManifestEntry(
  provider: AcpProviderDescriptor,
): AgentManifestEntry {
  return {
    id: provider.id,
    name: provider.name,
    description: provider.description,
    cliBinary: provider.id,
    authProbe: provider.authProbe,
    loginCommand: provider.loginCommand,
    managedAcp: provider,
    minCliVersion: provider.runtime.minimumVersion,
    createAdapter: (ctx) => createAcpAdapter(ctx, provider),
  };
}

const quietEmit: AgentAdapterContext["emit"] = {
  onSessionUpdate() {},
  onAgentStderr() {},
  onAgentExit() {},
  onQuestionRequest() {},
  onPermissionRequest() {},
};

type ProbeOptions = readonly AgentSessionConfigOption[];

function levelsOf(options: ProbeOptions, effortConfigId: string): string[] | undefined {
  const effort = options.find((option) => option.id === effortConfigId);
  return effort?.type === "select" ? effort.options.map((choice) => choice.value) : undefined;
}

/** Lists every model with its own reasoning levels by switching one probe
 *  session through the models in turn. A model whose switch fails keeps no
 *  levels rather than failing the whole list. */
export async function discoverAcpModelEfforts(
  provider: AcpProviderDescriptor,
  ctx: AgentAdapterContext,
  launch: AcpLaunchContext,
  effortConfigId: string,
): Promise<AdvertisedModel[]> {
  const probe = createAcpAdapter({ ...ctx, emit: quietEmit, mcpServers: [] }, provider);
  try {
    const { session } = await probe.newSession({ ...launch, mcpServers: [], executionId: randomUUID() });
    const sessionId = session.sessionId;
    const model = session.configOptions.find((option) => option.category === "model");
    if (model?.type !== "select") return [];
    const levels = new Map<string, string[] | undefined>();
    levels.set(model.currentValue, levelsOf(session.configOptions, effortConfigId));
    for (const choice of model.options) {
      if (levels.has(choice.value)) continue;
      try {
        const result = await probe.capabilityPorts.runtimeConfiguration.setConfigOption({ sessionId, configId: model.id, value: choice.value });
        levels.set(choice.value, result ? levelsOf(result.configOptions, effortConfigId) : undefined);
      } catch {
        levels.set(choice.value, undefined);
      }
    }
    return model.options.map((choice) => {
      const effortLevels = levels.get(choice.value);
      return {
        value: choice.value,
        label: choice.name,
        description: choice.description,
        group: choice.group,
        ...(effortLevels ? { effortLevels } : {}),
      };
    });
  } finally {
    await probe.dispose();
  }
}

export async function discoverAcpSessionOptions(
  provider: AcpProviderDescriptor,
  ctx: AgentAdapterContext,
  launch: AcpLaunchContext,
) {
  const probe = createAcpAdapter(
    { ...ctx, emit: quietEmit, mcpServers: [] },
    provider,
  );
  try {
    const { session } = await probe.newSession({
      ...launch,
      mcpServers: [],
      executionId: randomUUID(),
    });
    return session.configOptions;
  } finally {
    await probe.dispose();
  }
}
