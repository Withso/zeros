import { z } from "zod";
import type { AdvertisedModel } from "@zeros/protocol/agent-events";
import { JsonRpcRequestError, JsonRpcStdioClient } from "../shared/jsonrpc";
import { spawnStdioAgent, type SpawnStdioAgentOptions } from "../shared/stdio-process";
import { antigravityAcpArgs, antigravityAuthenticateMethod } from "./launch";

const DISCOVERY_TIMEOUT_MS = 45_000;
const DISCOVERY_MAX_STDOUT_BYTES = 1024 * 1024;

const selectOption = z.object({
  id: z.string(),
  currentValue: z.string().optional(),
  options: z.array(z.object({ value: z.string().min(1), name: z.string() })),
});
const session = z.object({
  sessionId: z.string().min(1),
  configOptions: z.array(z.unknown()).catch([]),
  models: z.object({
    availableModels: z.array(z.object({ modelId: z.string().min(1), name: z.string() })),
  }).optional().catch(undefined),
  _meta: z.object({
    antigravity: z.object({
      tier: z.object({
        name: z.string().min(1),
        upgradeUri: z.string().optional().catch(undefined),
      }).optional(),
    }).optional(),
  }).optional().catch(undefined),
});

function projectCatalog(result: z.infer<typeof session>) {
  const options = result.configOptions
    .map(option => selectOption.safeParse(option).data)
    .filter(option => option !== undefined);
  const model = options.find(option => option.id === "model");
  const efforts = options.find(option => option.id === "thought_level")?.options.map(option => option.value);
  const models: AdvertisedModel[] = model?.options.map(option => ({
    value: option.value, label: option.name,
    ...(option.value === model.currentValue && efforts ? { effortLevels: efforts } : {}),
  })) ?? result.models?.availableModels.map(option => ({ value: option.modelId, label: option.name })) ?? [];
  return { models, tier: result._meta?.antigravity?.tier };
}

export function catalogFromSession(value: unknown) {
  return projectCatalog(session.parse(value));
}

export class AntigravityCatalogError extends Error {
  constructor(readonly reason: "authenticationRequired" | "unavailable") {
    super(reason === "authenticationRequired" ? "Sign in to Antigravity." : "Antigravity catalog unavailable.");
    this.name = "AntigravityCatalogError";
  }
}

type CatalogOptions = Omit<SpawnStdioAgentOptions, "args" | "env"> & { env: Record<string, string> };

async function probeCatalog(opts: CatalogOptions) {
  const method = antigravityAuthenticateMethod(opts.env);
  const proc = spawnStdioAgent({ ...opts, args: await antigravityAcpArgs(Boolean(method)) });
  try {
    const { child } = proc;
    const rpc = new JsonRpcStdioClient(child, { logTag: "antigravity-discovery" });
    const abort = () => {
      child.stdout?.pause();
      rpc.close("Antigravity discovery unavailable");
    };
    const timer = setTimeout(abort, DISCOVERY_TIMEOUT_MS);
    let size = 0;

    try {
      child.stdin?.on("error", abort);
      child.stderr?.on("error", abort).resume();
      child.stdout?.on("error", abort).prependListener("data", (chunk: string) => {
        size += Buffer.byteLength(chunk);
        if (size > DISCOVERY_MAX_STDOUT_BYTES) abort();
      });

      await rpc.request("initialize", {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "Zeros", version: "1" },
      });
      if (method) await rpc.request("authenticate", { methodId: method });
      const snapshot = session.parse(await rpc.request("session/new", { cwd: opts.cwd, mcpServers: [] }));
      await rpc.request("session/close", { sessionId: snapshot.sessionId }, { timeoutMs: 3_000 }).catch(() => {});

      const catalog = projectCatalog(snapshot);
      return method ? { models: catalog.models, tier: undefined } : catalog;
    } finally {
      clearTimeout(timer);
      rpc.close();
    }
  } finally {
    await proc.stop();
  }
}

export async function readAntigravityCatalog(opts: CatalogOptions) {
  try {
    return await probeCatalog(opts);
  } catch (error) {
    const authRequired = error instanceof JsonRpcRequestError && error.code === -32000
      && /^session\/new: authentication required\.?$/i.test(error.message);
    throw new AntigravityCatalogError(authRequired ? "authenticationRequired" : "unavailable");
  }
}
