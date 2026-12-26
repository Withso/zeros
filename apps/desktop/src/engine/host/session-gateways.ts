import type { HostSessionGateway } from "./agent-sessions";

/**
 * Two gateways as one: the first closes its sessions off as a host does, the
 * second runs them as in Local, for a person with the host account's own shell
 * who chose that. The second is made with its first session. A session stays
 * with the gateway that opened it, and so do the questions its agent asks.
 */
export function hostGateways(make: (open: boolean) => HostSessionGateway): HostSessionGateway {
  const closed = make(false), theirs = new Set<string>();
  let open: HostSessionGateway | undefined;
  const of = (sessionId: string) => open && theirs.has(sessionId) ? open : closed;
  const begin = async <T>(input: { open?: true; onExecutionCreated?: (id: string) => void }, start: (gateway: HostSessionGateway, created: (id: string) => void) => Promise<T>): Promise<T> => {
    const gateway = input.open ? open ??= make(true) : closed;
    return start(gateway, id => {
      if (input.open) theirs.add(id);
      input.onExecutionCreated?.(id);
    });
  };
  return {
    newSession: (agent, input) => begin(input, async (gateway, onExecutionCreated) => {
      const made = await gateway.newSession(agent, { ...input, onExecutionCreated });
      if (input.open) theirs.add(made.sessionId);
      return made;
    }),
    loadSession: (agent, binding, input) => begin(input, async (gateway, onExecutionCreated) => {
      const loaded = await gateway.loadSession(agent, binding, { ...input, onExecutionCreated });
      if (input.open && loaded.executionId) theirs.add(loaded.executionId);
      return loaded;
    }),
    setMode: (agent, id, mode) => of(id).setMode(agent, id, mode),
    setModel: (agent, id, model) => of(id).setModel(agent, id, model),
    updateConfig: (agent, id, env) => of(id).updateConfig(agent, id, env),
    currentAgentInitialize: async agent => await closed.currentAgentInitialize(agent) ?? await open?.currentAgentInitialize(agent) ?? null,
    prompt: (agent, id, prompt, turnId) => of(id).prompt(agent, id, prompt, turnId),
    ...(closed.steer && { steer: (agent, id, prompt, current) => of(id).steer!(agent, id, prompt, current) }),
    ...(closed.compactContext && { compactContext: (agent, id) => of(id).compactContext!(agent, id) }),
    ...(closed.stopBackgroundTask && { stopBackgroundTask: (agent, id, task) => of(id).stopBackgroundTask!(agent, id, task) }),
    ...(closed.readBackgroundTaskOutput && { readBackgroundTaskOutput: (agent, id, task) => of(id).readBackgroundTaskOutput!(agent, id, task) }),
    cancel: (agent, id) => of(id).cancel(agent, id),
    endSession: (agent, id, options) => of(id).endSession(agent, id, options).finally(() => { theirs.delete(id); }),
    answerPermission: (id, response) => closed.answerPermission(id, response) || !!open?.answerPermission(id, response),
    answerQuestion: (id, response, native) => closed.answerQuestion(id, response, native) || !!open?.answerQuestion(id, response, native),
    dispose: async () => { await Promise.all([closed.dispose(), open?.dispose()]); },
  } satisfies HostSessionGateway;
}
