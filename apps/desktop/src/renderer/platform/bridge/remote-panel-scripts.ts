import type { RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import { z } from "zod";
import { REMOTE_SCRIPT_LOG_BYTES, REMOTE_SCRIPT_CHANGES, REMOTE_SCRIPT_READS, type RemoteScriptLog } from "@zeros/protocol/remote-scripts";
import { runSessionId } from "../workspace-run-identity";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { notifyRemoteRouter } from "./remote-router";
import type { PanelActions } from "./remote-panel-actions";
import { panelFailure, RemoteRefusedError, remoteUnsupportedError } from "./remote-unavailable";

const setup = "workspace.setupInfo";
const runs = "workspace.runInfo";
export const scriptResults = {
  [setup]: REMOTE_SCRIPT_READS[setup].result,
  [runs]: REMOTE_SCRIPT_READS[runs].result,
  "workspace.runLog": REMOTE_SCRIPT_READS["workspace.runLog"].result,
};
const owner = { workspaceId: z.string(), repoRoot: z.undefined().optional() };
const run = { ...owner, sessionId: z.string(), actionId: z.string().min(1) };
const operationId = z.uuid();
export const scriptParams = {
  [setup]: z.strictObject({ ...owner, statusOnly: z.boolean().optional(), omitLog: z.boolean().optional() }),
  "workspace.rerunSetup": z.strictObject({ ...owner, setupRestoreId: z.uuid().optional() }),
  "workspace.stopSetup": z.strictObject({ ...owner, operationId }),
  [runs]: z.strictObject({ ...owner, sessionIds: z.array(z.string()) }),
  "workspace.startRun": z.strictObject({ ...run, confirmation: z.undefined().optional() }),
  "workspace.stopRun": z.strictObject({ ...run, operationId }),
  "workspace.runLog": z.strictObject({ ...run, operationId }),
};
export type RemoteRun = z.infer<(typeof scriptResults)[typeof runs]>["actions"][number];
export type RemoteRuns = { available: RemoteRun[]; blocked?: string };
type Params = z.infer<(typeof scriptParams)[keyof typeof scriptParams]>;

export interface ScriptOutput { operationId: string; cursor: number; log: string; truncated: boolean }
const retainedBytes = 8 * REMOTE_SCRIPT_LOG_BYTES;

async function output(host: PanelActions, id: string, first?: RemoteScriptLog, actionId?: string) {
  const key = actionId ?? "";
  const saved = host.logs.get(key);
  const last = saved?.operationId === id ? saved : undefined;
  let page = first, log = last?.log ?? "", cursor = last?.cursor ?? 0, truncated = last?.truncated ?? false;
  const start = cursor;
  for (let n = 0; n < 9; n++) {
    const params = { operationId: id, cursor };
    page ??= actionId ? await host.read<RemoteScriptLog>("workspace.runLog", { ...params, actionId })
      : (await host.read<z.infer<typeof scriptResults[typeof setup]>>(setup, params)).output;
    if (!page || page.operationId !== id || page.cursor < cursor || (page.cursor !== cursor && !page.truncated))
      throw panelFailure("invalid-response");
    if (page.truncated) { truncated = true; log = ""; }
    log += page.log;
    cursor = page.nextCursor;
    if (!page.more) break;
    page = undefined;
  }
  if (cursor !== start && cursor > retainedBytes) {
    const bytes = new TextEncoder().encode(log);
    if (bytes.length > retainedBytes) {
      let from = bytes.length - retainedBytes;
      while ((bytes[from]! & 0xc0) === 0x80) from++;
      log = new TextDecoder().decode(bytes.subarray(from));
      truncated = true;
    }
  }
  if (host.logs.get(key) === saved) {
    host.logs.delete(key);
    if (host.logs.size >= 4) host.logs.delete(host.logs.keys().next().value!);
    host.logs.set(key, { operationId: id, cursor, log, truncated });
  }
  return { log, truncated: truncated || !page };
}

async function setupInfo(host: PanelActions, statusOnly: boolean, omitLog: boolean) {
  type Info = z.infer<typeof scriptResults[typeof setup]>;
  const last = host.logs.get("");
  if (!statusOnly && !omitLog && last) {
    try {
      return await host.read<Info>(setup, { operationId: last.operationId, cursor: last.cursor });
    } catch (error) {
      if (!(error instanceof RemoteRefusedError) || (error.reason !== "failed" && error.reason !== "not-available")) throw error;
      if (host.logs.get("") === last) host.logs.delete("");
    }
  }
  const includeRestore = !statusOnly && await host.supports(setup, 2);
  return host.read<Info>(setup, { statusOnly, omitLog, ...(includeRestore && { includeRestore: true }) });
}

/** Someone who may run no agent there has a terminal only in a closed space, and Setup and Run go into the same one. */
const runsScripts = ({ terminal, agents }: RemoteWorkspaceAccess["may"]) => terminal === "full" || (terminal === "isolated" && !agents);

export async function scriptRequest(host: PanelActions, op: keyof typeof scriptParams, params: Params) {
  const actionId = "actionId" in params ? params.actionId : undefined;
  if ("sessionId" in params && params.sessionId !== runSessionId(remoteWorkspaceKey(host.target), actionId))
    throw panelFailure("invalid-params");
  const stop = op === "workspace.stopRun" || op === "workspace.stopSetup";
  const blocked = !stop && !runsScripts((await host.access()).may) ? panelFailure("full-terminal-required").message : undefined;
  if (blocked) host.logs.clear();
  if (op === runs) {
    const { actions } = await host.read<{ actions: RemoteRun[] }>(runs);
    const ids = actions.map(row => runSessionId(params.workspaceId, row.actionId));
    if (new Set(ids).size !== ids.length) throw remoteUnsupportedError(op);
    return { available: actions, blocked, actions: Object.fromEntries(actions.flatMap(row => row.latest ? [[row.actionId, {
      ...row.latest, live: row.latest.state === "running", oneShot: row.oneShot, startedAt: null, endedAt: null,
    }]] : [])) };
  }
  if (op === setup) {
    const info = await setupInfo(host, "statusOnly" in params && !!params.statusOnly, !!blocked || ("omitLog" in params && !!params.omitLog));
    return { ...(info.setupRestoreId && { setupRestoreId: info.setupRestoreId }), hasCommand: info.hasCommand, command: null, state: info.latest?.state ?? null, blocked,
      operationId: info.latest?.operationId, mayStop: info.latest?.mayStop,
      ...(!blocked && info.output ? await output(host, info.output.operationId, info.output) : { log: "", truncated: false }) };
  }
  if (blocked) throw new Error(blocked);
  const id = "operationId" in params ? params.operationId : undefined;
  if (op === "workspace.runLog") return output(host, id!, undefined, actionId);
  const schema = REMOTE_SCRIPT_CHANGES[op];
  const setupRestoreId = "setupRestoreId" in params && params.setupRestoreId;
  const result = schema.result.parse(await host.change(op, schema.params.parse({
    ...(actionId && { actionId }), ...(id && { operationId: id }), ...(setupRestoreId && { setupRestoreId }),
  })));
  if (setupRestoreId) notifyRemoteRouter({ type: "DB_CHANGED", kinds: ["workspaces", "setup"], workspaceIds: [params.workspaceId] });
  if ("stopped" in result) {
    if (result.operationId !== id || !result.stopped) throw new Error("This run changed. Check its status again.");
    return { ok: true };
  }
  return { ok: true, hasCommand: true, alreadyRunning: result.alreadyRunning };
}
