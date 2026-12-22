import { z } from "zod";
import { REMOTE_SCRIPT_CHANGES, REMOTE_SCRIPT_READS, type RemoteScriptLog } from "@zeros/protocol/remote-scripts";
import { runSessionId } from "../workspace-run-identity";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { PanelActions } from "./remote-panel-actions";
import { panelFailure, remoteUnsupportedError } from "./remote-unavailable";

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
  "workspace.rerunSetup": z.strictObject(owner),
  "workspace.stopSetup": z.strictObject({ ...owner, operationId }),
  [runs]: z.strictObject({ ...owner, sessionIds: z.array(z.string()) }),
  "workspace.startRun": z.strictObject({ ...run, confirmation: z.undefined().optional() }),
  "workspace.stopRun": z.strictObject({ ...run, operationId }),
  "workspace.runLog": z.strictObject({ ...run, operationId }),
};
export type RemoteRun = z.infer<(typeof scriptResults)[typeof runs]>["actions"][number];
export type RemoteRuns = { available: RemoteRun[]; blocked?: string };
type Params = z.infer<(typeof scriptParams)[keyof typeof scriptParams]>;

async function output(host: PanelActions, id: string, first?: RemoteScriptLog, actionId?: string) {
  let page = first, log = "", cursor = 0, truncated = false;
  for (let n = 0; n < 9; n++) {
    const params = { operationId: id, cursor };
    page ??= actionId ? await host.read<RemoteScriptLog>("workspace.runLog", { ...params, actionId })
      : (await host.read<z.infer<typeof scriptResults[typeof setup]>>(setup, params)).output;
    if (!page || page.operationId !== id || page.cursor < cursor || (page.cursor !== cursor && !page.truncated))
      throw panelFailure("invalid-response");
    if (page.truncated) { truncated = true; log = ""; }
    log += page.log;
    if (!page.more) return { log, truncated };
    cursor = page.nextCursor;
    page = undefined;
  }
  return { log, truncated: true };
}

export async function scriptRequest(host: PanelActions, op: keyof typeof scriptParams, params: Params) {
  const actionId = "actionId" in params ? params.actionId : undefined;
  if ("sessionId" in params && params.sessionId !== runSessionId(remoteWorkspaceKey(host.target), actionId))
    throw panelFailure("invalid-params");
  const stop = op === "workspace.stopRun" || op === "workspace.stopSetup";
  const blocked = !stop && (await host.access()).may.terminal !== "full" ? panelFailure("full-terminal-required").message : undefined;
  if (op === runs) {
    const { actions } = await host.read<{ actions: RemoteRun[] }>(runs);
    const ids = actions.map(row => runSessionId(params.workspaceId, row.actionId));
    if (new Set(ids).size !== ids.length) throw remoteUnsupportedError(op);
    return { available: actions, blocked, actions: Object.fromEntries(actions.flatMap(row => row.latest ? [[row.actionId, {
      ...row.latest, live: row.latest.state === "running", oneShot: row.oneShot, startedAt: null, endedAt: null,
    }]] : [])) };
  }
  if (op === setup) {
    const info = await host.read<z.infer<typeof scriptResults[typeof setup]>>(setup, {
      statusOnly: "statusOnly" in params && params.statusOnly, omitLog: !!blocked || ("omitLog" in params && params.omitLog),
    });
    return { hasCommand: info.hasCommand, command: null, state: info.latest?.state ?? null, blocked,
      operationId: info.latest?.operationId, mayStop: info.latest?.mayStop,
      ...(!blocked && info.output ? await output(host, info.output.operationId, info.output) : { log: "", truncated: false }) };
  }
  if (blocked) throw new Error(blocked);
  const id = "operationId" in params ? params.operationId : undefined;
  if (op === "workspace.runLog") return output(host, id!, undefined, actionId);
  const schema = REMOTE_SCRIPT_CHANGES[op];
  const result = schema.result.parse(await host.change(op, schema.params.parse({ ...(actionId && { actionId }), ...(id && { operationId: id }) })));
  if ("stopped" in result) {
    if (result.operationId !== id || !result.stopped) throw new Error("This run changed. Check its status again.");
    return { ok: true };
  }
  return { ok: true, hasCommand: true, alreadyRunning: result.alreadyRunning };
}
