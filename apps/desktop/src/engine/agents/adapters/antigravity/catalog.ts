import { homedir } from "node:os";
import { z } from "zod";
import type { AdvertisedModel } from "@zeros/protocol/agent-events";
import { JsonRpcStdioClient } from "../shared/jsonrpc";
import { spawnStdioAgent, type SpawnStdioAgentOptions } from "../shared/stdio-process";

const option = z.object({
  id: z.string(), currentValue: z.unknown(),
  options: z.array(z.object({ value: z.string(), name: z.string() })).optional(),
});
const session = z.object({
  sessionId: z.string(),
  configOptions: z.array(option).optional(),
  models: z.object({ availableModels: z.array(z.object({ modelId: z.string(), name: z.string() })) }).optional(),
  _meta: z.object({ antigravity: z.object({
    tier: z.object({ name: z.string(), upgradeUri: z.string().optional() }).optional(),
  }).optional() }).optional(),
});

export function catalogFromSession(value: unknown) {
  const result = session.parse(value);
  const model = result.configOptions?.find(o => o.id === "model");
  const efforts = result.configOptions?.find(o => o.id === "thought_level")?.options?.map(o => o.value);
  const models: AdvertisedModel[] = model?.options?.map(o => ({
    value: o.value, label: o.name,
    ...(o.value === model.currentValue && efforts ? { effortLevels: efforts } : {}),
  })) ?? result.models?.availableModels.map(o => ({ value: o.modelId, label: o.name })) ?? [];
  const tier = result._meta?.antigravity?.tier;
  return { models, tier };
}

export async function readAntigravityCatalog(opts: Omit<SpawnStdioAgentOptions, "args">) {
  const process = spawnStdioAgent({ ...opts, args: ["acp", "--process-per-session"] });
  process.child.stderr?.resume();
  const rpc = new JsonRpcStdioClient(process.child, { logTag: "antigravity-discovery", defaultTimeoutMs: 45_000 });
  try {
    await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "Zeros", version: "1" } });
    const result = await rpc.request("session/new", { cwd: opts.cwd || homedir(), mcpServers: [] });
    const catalog = catalogFromSession(result);
    await rpc.request("session/close", { sessionId: session.parse(result).sessionId }, { timeoutMs: 3000 }).catch(() => {});
    return catalog;
  } finally {
    await process.stop();
  }
}
