import {
  cloudScopedId,
  cloudTargetForValue,
  cloudWorkspaceKey,
  parseCloudScopedId,
  parseCloudWorkspaceKey,
  isCloudWorkspace,
  type CloudWorkspaceTarget,
} from "./cloud-workspace-key";
import { runSessionId } from "@zeros/protocol/run-actions";
import { turnIdentitySchema } from "@zeros/protocol/changes-history";
import { isCodeReviewOperation } from "@zeros/protocol/code-review";
import { isRemoteDestinationValue, parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { isRemoteUnavailableError, remoteUnavailableError } from "./remote-unavailable";
import { remoteRouter } from "./remote-router";

export type WireRecord = Record<string, unknown>;
export interface CloudRuntimeScope extends CloudWorkspaceTarget {
  /** Confirmed by this engine's workspace.list, never supplied by a picker. */
  root: string;
  engineWorkspaceId: string;
}

export function record(value: unknown): WireRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as WireRecord)
    : {};
}

/** Local resolver envelopes stay compatible. Cloud replies always select the
 * owning peer and carry the native execution captured with the request. */
export function cloudReplyOwnership(cwd: string | null | undefined, chatId: string, request: { sessionId: string; executionId?: string }): { chatId?: string; executionId?: string } {
  return isCloudWorkspace(cwd) ? { chatId, executionId: request.executionId ?? request.sessionId } : {};
}

/** Only envelope identities select a runtime. Prompt text, tools, provider
 * bindings and arbitrary file content are never traversed or interpreted. */
export function requestIdentityValues(message: WireRecord): unknown[] {
  const candidates: unknown[] = [];
  const collect = (value: WireRecord) => {
    for (const key of [
      "workspaceId",
      "cwd",
      "folder",
      "repoRoot",
      "chatId",
      "conversationId",
      "sourceChatId",
      "destinationChatId",
      "parentChatId",
      "rootChatId",
      "sessionId",
      "executionId",
      "excludeChatId",
      "id",
    ])
      candidates.push(value[key]);
    for (const key of ["chatIds", "sessionIds"])
      if (Array.isArray(value[key])) candidates.push(...(value[key] as unknown[]));
  };
  collect(message);
  const params = record(message.params);
  collect(params);
  collect(record(params.chat));
  collect(record(params.initialChat));
  if (message.type === "WORKSPACE_REQUEST") {
    if (message.op === "turns.undoReset") candidates.push(params.resetId);
    if (message.op === "turns.list") collect(record(params.after));
    if (message.op === "git.diff" && record(params.history).kind === "turn-range") {
      collect(record(record(params.history).from));
      collect(record(record(params.history).to));
    }
  }
  return candidates;
}

/** Identity-bearing keys that never select a Cloud peer but still name a
 * place. Remote preflight reads them; Cloud target detection does not. */
const REMOTE_ONLY_KEYS = [
  "repoSlug",
  "mainRepoRoot",
  "worktreePath",
  "projectId",
  "organizationId",
  "ownerOrganizationId",
  "fromOrganizationId",
  "toOrganizationId",
  "optimisticChatId",
] as const;
const REMOTE_ROW_KEYS = ["chats", "projects", "workspaces", "chatDeletions"] as const;
/** Ops whose params name a host filesystem location rather than a path inside
 * a workspace, where a `remote:` file name could be legitimate. */
const HOST_PATH_PARAMS: Record<string, readonly string[]> = {
  "fs.listDir": ["path"],
  "workspace.locate": ["path"],
  "mcp.validateWorkingDirectory": ["directory", "workspace"],
};

/** Every identity in the envelope, including each batch row, before any
 * grouping or dispatch. A row may be a bare id or a typed record. */
export function remoteIdentityValues(message: WireRecord): unknown[] {
  const values = requestIdentityValues(message);
  const params = record(message.params);
  for (const row of [message, params, record(params.chat), record(params.initialChat)])
    for (const key of REMOTE_ONLY_KEYS) values.push(row[key]);
  if (message.type === "WORKSPACE_REQUEST" && typeof message.op === "string" && Object.hasOwn(HOST_PATH_PARAMS, message.op))
    for (const key of HOST_PATH_PARAMS[message.op]!) values.push(params[key]);
  for (const key of ["ids", "repoRoots", "workspaceIds"])
    if (Array.isArray(params[key])) values.push(...(params[key] as unknown[]));
  for (const key of REMOTE_ROW_KEYS) {
    if (!Array.isArray(params[key])) continue;
    for (const entry of params[key] as unknown[]) {
      if (!entry || typeof entry !== "object") {
        values.push(entry);
        continue;
      }
      const row = record(entry);
      values.push(...requestIdentityValues(row), row.path);
      for (const name of REMOTE_ONLY_KEYS) values.push(row[name]);
    }
  }
  return values;
}

export { REMOTE_UNAVAILABLE_MESSAGE, remoteUnavailableError, isRemoteUnavailableError } from "./remote-unavailable";

/** For native and direct paths that never pass through cloudRequestTarget:
 * a value naming a remote host is refused before any IPC or socket. */
export function refuseRemoteValues(...values: unknown[]): void {
  if (values.some(namesRemote)) throw remoteUnavailableError();
}

/** A remote value, or a Cloud-scoped id that decodes into one. */
export function namesRemote(value: unknown): boolean {
  if (isRemoteDestinationValue(value)) return true;
  try {
    parseCloudScopedId(value);
    return false;
  } catch (error) {
    return isRemoteUnavailableError(error);
  }
}

/** A workspace-relative file name is data, so `remote:notes.md` is an
 * ordinary file. Only a remote workspace key (any `remote://` form), a remote
 * scoped id, or a Cloud id wrapping one names another machine. */
export function fileNameNamesRemote(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (/^remote:\/\//i.test(value)) return true;
  try {
    if (parseRemoteScopedId(value)) return true;
  } catch {
    return true;
  }
  return !isRemoteDestinationValue(value) && namesRemote(value);
}

/** Refuses a file call whose workspace is remote or whose file name is itself
 * a remote destination. */
export function refuseRemoteFile(cwd: unknown, ...fileNames: unknown[]): void {
  if (namesRemote(cwd) || fileNames.some(fileNameNamesRemote)) throw remoteUnavailableError();
}

/** Whether a read of this workspace goes to a paired host. True means the bridge
 * and never a native call: the folder isn't on this computer. */
export function routesToRemote(cwd: unknown, ...fileNames: unknown[]): boolean {
  const routed = isRemoteDestinationValue(cwd) && remoteRouter() !== null && !fileNames.some(fileNameNamesRemote);
  if (!routed) refuseRemoteFile(cwd, ...fileNames);
  return routed;
}

/** Refuses the whole envelope when any identity in it names a remote host. */
export function assertNoRemoteIdentity(message: WireRecord): void {
  if (remoteIdentityValues(message).some(namesRemote)) throw remoteUnavailableError();
}

export function cloudRequestTarget(
  message: WireRecord,
): CloudWorkspaceTarget | null {
  // A remote value belongs to another machine. No host adapter exists yet, so
  // it fails here instead of reaching the Local engine or a Cloud peer.
  assertNoRemoteIdentity(message);
  const candidates = requestIdentityValues(message);
  let target: CloudWorkspaceTarget | null = null;
  for (const value of candidates) {
    const next = cloudTargetForValue(value);
    if (!next) continue;
    if (target && cloudWorkspaceKey(target) !== cloudWorkspaceKey(next))
      throw new Error("A request cannot cross cloud workspace boundaries");
    target = next;
  }
  assertCloudRelayOperation(message, target);
  return target;
}

/** A desktop Design request for a cloud checkout (direct-design-engine-v1): its VM answers it on the workspace's
 * direct Design socket, never the relay. */
export function isCloudDesignEngineRequest(message: WireRecord): boolean {
  return message.type === "WORKSPACE_REQUEST" && typeof message.op === "string" && message.op.startsWith("design.") &&
    isCloudWorkspace(record(message.params).workspaceId);
}

function assertCloudRelayOperation(message: WireRecord, target: CloudWorkspaceTarget | null = null): void {
  // Direct source and preview or layer requests cannot enter either generic transport, even with an unscoped VM ID;
  // no cloud Design request enters the relay: its VM answers it on the direct Design socket.
  if (typeof message.op === "string" && (/^design\.(?:source|preview|layers)\./.test(message.op) || (target && message.op.startsWith("design."))))
    throw new Error("Design requires a direct workspace connection.");
}

function nativeValue(
  scope: CloudRuntimeScope,
  value: unknown,
  kind: "id" | "path" | "session" = "id",
): unknown {
  // Defense in depth for transports that translate without cloudRequestTarget.
  if (isRemoteDestinationValue(value)) throw remoteUnavailableError();
  const target = cloudTargetForValue(value);
  if (!target) return value;
  if (cloudWorkspaceKey(scope) !== cloudWorkspaceKey(target))
    throw new Error("Cloud workspace changed before dispatch");
  const id = parseCloudScopedId(value);
  if (id) {
    if (kind !== "session") return id.id;
    const base = runSessionId(cloudWorkspaceKey(scope));
    return id.id === base || id.id.startsWith(`${base}-`)
      ? runSessionId(scope.root) + id.id.slice(base.length)
      : id.id;
  }
  const folder = parseCloudWorkspaceKey(value)!;
  if (kind !== "path") return scope.engineWorkspaceId;
  return folder.relativePath
    ? `${scope.root.replace(/\/$/, "")}/${folder.relativePath}`
    : scope.root;
}

function mapFields(
  scope: CloudRuntimeScope,
  value: WireRecord,
  direction: "in" | "out",
  chat = false,
): WireRecord {
  const mapped = { ...value };
  // A Cloud peer never owns a remote identity; refuse before wrapping it as Cloud.
  if (direction === "in")
    refuseRemoteValues(...requestIdentityValues(value));
  for (const key of [
    "chatId",
    "conversationId",
    "sourceChatId",
    "destinationChatId",
    "excludeChatId",
    ...(chat ? ["id"] : ["sessionId", "executionId"]),
  ]) {
    if (typeof value[key] !== "string" || !value[key]) continue;
    const session = key === "sessionId" || key === "executionId";
    if (direction === "out") {
      mapped[key] = nativeValue(scope, value[key], session ? "session" : "id");
      continue;
    }
    const base = session && runSessionId(scope.root);
    const incoming = base && (value[key] === base || value[key].startsWith(`${base}-`))
      ? runSessionId(cloudWorkspaceKey(scope)) + value[key].slice(base.length)
      : value[key];
    mapped[key] = cloudScopedId(scope, incoming);
  }
  if (typeof value.workspaceId === "string")
    mapped.workspaceId =
      direction === "in"
        ? cloudWorkspaceKey(scope)
        : nativeValue(scope, value.workspaceId);
  for (const key of ["cwd", "folder", "repoRoot"]) {
    if (typeof value[key] !== "string") continue;
    if (direction === "out") mapped[key] = nativeValue(scope, value[key], "path");
    else if (
      value[key] === scope.root ||
      value[key] === scope.engineWorkspaceId
    )
      mapped[key] = cloudWorkspaceKey(scope);
    else if (value[key].startsWith(`${scope.root}/`))
      mapped[key] =
        cloudWorkspaceKey(scope) + value[key].slice(scope.root.length);
    // Any other folder is that machine's too, such as the project folder while nobody has said yet that there are
    // several repositories. Left bare, it would name a folder of this Mac.
    else if (/^(?:\/|~(?:\/|$))/.test(value[key]))
      mapped[key] = cloudWorkspaceKey(scope);
  }
  return mapped;
}

/** Only the protocol's turn identity fields are translated. Native turn IDs,
 * timestamps, provider metadata and diff contents remain opaque. */
function mapTurnIdentity(
  scope: CloudRuntimeScope,
  value: unknown,
  direction: "in" | "out",
): WireRecord {
  const identity = turnIdentitySchema.parse(value);
  const row = record(value);
  const chatId = nativeValue(scope, identity.chatId) as string;
  // Validate nested owners before replacing native identities with UI keys.
  nativeValue(scope, row.workspaceId);
  nativeValue(scope, row.folder, "path");
  const owner: WireRecord = {};
  if ("workspaceId" in row) owner.workspaceId = row.workspaceId;
  if ("folder" in row) owner.folder = row.folder;
  return {
    ...row,
    ...mapFields(scope, owner, direction),
    chatId: direction === "in" ? cloudScopedId(scope, chatId) : chatId,
  };
}

export function cloudOutgoing(
  scope: CloudRuntimeScope,
  message: WireRecord,
): WireRecord {
  assertCloudRelayOperation(message, scope);
  const out = mapFields(scope, message, "out");
  if (message.params) {
    const original = record(message.params);
    const params = mapFields(scope, original, "out");
    if (message.op === "turns.undoReset")
      params.resetId = nativeValue(scope, original.resetId);
    if (message.op === "turns.list" && original.after)
      params.after = mapTurnIdentity(scope, original.after, "out");
    if (message.op === "git.diff" && record(original.history).kind === "turn-range") {
      const history = record(original.history);
      params.history = {
        ...history,
        from: mapTurnIdentity(scope, history.from, "out"),
        to: mapTurnIdentity(scope, history.to, "out"),
      };
    }
    if (message.op === "chats.delete")
      params.id = nativeValue(scope, original.id);
    for (const key of ["chat", "initialChat"])
      if (original[key])
        params[key] = mapFields(scope, record(original[key]), "out", true);
    if (Array.isArray(original.chats))
      params.chats = original.chats.map((row) =>
        mapFields(scope, record(row), "out", true),
      );
    if (Array.isArray(original.sessionIds))
      params.sessionIds = original.sessionIds.map((id) =>
        nativeValue(scope, id, "session"),
      );
    if (Array.isArray(original.chatIds))
      params.chatIds = original.chatIds.map((id) => nativeValue(scope, id));
    out.params = params;
  }
  // A Mac executable path has no meaning in the cloud runtime.
  delete out.cliBinary;
  return out;
}

export function cloudIncoming(
  scope: CloudRuntimeScope,
  message: WireRecord,
): WireRecord {
  const out = mapFields(scope, message, "in");
  if (message.session)
    out.session = mapFields(scope, record(message.session), "in");
  if (message.response)
    out.response = mapFields(scope, record(message.response), "in");
  if (message.notification)
    out.notification = mapFields(scope, record(message.notification), "in");
  if (message.request)
    out.request = mapFields(scope, record(message.request), "in");
  if (Array.isArray(message.chatIds))
    out.chatIds = message.chatIds.map((id) => cloudScopedId(scope, String(id)));
  if (Array.isArray(message.terminals))
    out.terminals = message.terminals.map((row) =>
      mapFields(scope, record(row), "in"),
    );
  if (message.type === "WORKSPACE_RESOURCES") out.workspaceId = cloudWorkspaceKey(scope);
  if (message.type === "DB_CHANGED") {
    out.workspaceId = cloudWorkspaceKey(scope);
    out.workspaceIds = [cloudWorkspaceKey(scope)];
    out.cloudWorkspace = cloudWorkspaceKey(scope);
  }
  if (message.type === "WORKSPACE_RESPONSE" && message.op === "git.listAllBranches" && Array.isArray(message.result)) {
    return { ...out, result: message.result.map(value => {
      const branch = record(value);
      if (branch.worktreePath == null) return branch;
      if (branch.worktreePath !== scope.root) throw new Error("Invalid cloud branch worktree identity");
      return { ...branch, worktreePath: cloudWorkspaceKey(scope) };
    }) };
  }
  if (message.result && typeof message.result === "object") {
    if (typeof message.op === "string" && isCodeReviewOperation(message.op)) {
      const native = record(message.result);
      if (native.workspaceId !== scope.engineWorkspaceId ||
          message.op === "codeReview.list" && Array.isArray(native.threads) && native.threads.some(thread => record(thread).workspaceId !== scope.engineWorkspaceId) ||
          message.op === "codeReview.deleteComment" && native.thread !== null && record(native.thread).workspaceId !== scope.engineWorkspaceId)
        throw new Error("Invalid cloud review owner.");
    }
    const result = mapFields(scope, record(message.result), "in");
    if (message.op === "chats.titleSeeds" && Array.isArray(result.seeds))
      result.seeds = result.seeds.map((seed) => mapFields(scope, record(seed), "in"));
    if (message.op === "turns.reset" && typeof result.resetId === "string" && result.resetId)
      result.resetId = cloudScopedId(scope, result.resetId);
    if (message.op === "turns.get" && result.turn)
      result.turn = mapTurnIdentity(scope, result.turn, "in");
    if (message.op === "turns.list" && Array.isArray(result.turns))
      result.turns = result.turns.map((turn) => mapTurnIdentity(scope, turn, "in"));
    if (message.op === "turns.commits" && Array.isArray(result.commits))
      result.commits = result.commits.map((link) => mapTurnIdentity(scope, link, "in"));
    if (message.op === "codeReview.list" && Array.isArray(result.threads))
      result.threads = result.threads.map((thread) => mapFields(scope, record(thread), "in"));
    if (message.op === "codeReview.deleteComment" && result.thread !== null)
      result.thread = mapFields(scope, record(result.thread), "in");
    const workspace = (row: unknown) => ({
      ...record(row),
      id: cloudWorkspaceKey(scope),
      path: cloudWorkspaceKey(scope),
      repoRoot: cloudWorkspaceKey(scope),
      placement: "cloud",
      organizationId: scope.organizationId,
    });
    if (message.op === "workspace.get")
      return { ...out, result: workspace(message.result) };
    if (Array.isArray(result.workspaces))
      result.workspaces = result.workspaces.map(workspace);
    if (result.workspace) result.workspace = workspace(result.workspace);
    for (const key of ["chats", "summaries"])
      if (Array.isArray(result[key]))
        result[key] = result[key].map((row) =>
          mapFields(scope, record(row), "in", true),
        );
    // A deletion names the same chat as its row, so it takes the row's id mapping.
    if (Array.isArray(result.chatDeletions))
      result.chatDeletions = result.chatDeletions.map((id) => mapFields(scope, { id: String(id) }, "in", true).id);
    if (Array.isArray(result.messageResets))
      result.messageResets = result.messageResets.map((id) => cloudScopedId(scope, String(id)));
    if (message.type === "WORKSPACE_RESPONSE" && message.op === "messages.search" && Array.isArray(result.hits))
      result.hits = result.hits.map((value) => {
        const hit = record(value);
        if (typeof hit.chatId !== "string" || !hit.chatId || parseCloudWorkspaceKey(hit.chatId))
          throw new Error("Invalid cloud search result identity");
        // Validate the hit's owner before scoping its chat ID; message IDs and payloads stay opaque.
        const chatId = nativeValue(scope, hit.chatId);
        return { ...hit, ...mapFields(scope, { chatId }, "in") };
      });
    if (Array.isArray(result.messages) && message.op === "db.pull")
      result.messages = result.messages.map((row) =>
        mapFields(scope, record(row), "in"),
      );
    // File arrays and patch strings are returned exactly as received.
    out.result = Array.isArray(message.result) ? message.result : result;
  }
  return out;
}
