import { scriptParams, scriptRequest, type ScriptOutput } from "./remote-panel-scripts";
import { z } from "zod";
import type { RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { checkoutReadResults, checkoutWriteResults, checkoutWrites } from "../../../../shared/remote-checkout-contract";
import { branchTarget, type PanelHost } from "./remote-panel-requests";
import type { RemoteWireRecord } from "./remote-router";
import { panelFailure, remoteUnavailableError, remoteUnsupportedError } from "./remote-unavailable";

export interface PanelActions extends PanelHost {
  access(): Promise<RemoteWorkspaceAccess>;
  change(operation: string, params: Record<string, unknown>): Promise<unknown>;
  /** The branch's commit on GitHub as last told here. `newer`: GitHub refused a push because this branch lacks one of its commits. */
  publication: { project?: string; branch?: string; sha?: string | null; newer?: boolean };
  logs: Map<string, ScriptOutput>;
  checkPending(operation: string): Promise<void>;
  /** Goes on from this message of a chat. The number undoes it. */
  rewind(chatKey: string, messageId: string): Promise<string | null>;
  undoRewind(resetId: string): Promise<number>;
}

const workspaceId = z.string();
const disabled = z.literal(false).optional();
const noRemote = z.undefined().optional();
const requests = {
  ...scriptParams,
  "file.write": z.strictObject({ workspaceId, path: z.string(), content: z.string(), expectedContent: z.string().optional() }),
  "git.push": z.strictObject({ workspaceId, setUpstream: disabled, force: disabled, remote: noRemote }),
  "git.fetch": z.strictObject({ workspaceId, prune: disabled, remote: noRemote }),
  "git.pull": z.strictObject({ workspaceId, strategy: noRemote, autoStash: disabled, remote: noRemote }),
  "git.changeTarget": z.strictObject({ workspaceId, newTarget: z.string().min(1), rebase: disabled }),
  "git.renameBranch": z.strictObject({ workspaceId, expectedBranch: z.string().min(1), newName: z.string().min(1) }),
};
type Operation = keyof typeof requests;
/** Of a chat. Its computer keeps no picture of the files at each turn. */
const chatRequests = {
  "turns.reset": z.strictObject({ chatId: z.string(), turnId: z.string().min(1), mode: z.literal("transcriptOnly") }),
  "turns.undoReset": z.strictObject({ resetId: z.string() }),
};

async function head(host: PanelHost) {
  const { commits } = await host.read<z.infer<typeof checkoutReadResults["git.log"]>>("git.log", { limit: 1 });
  if (!commits[0]) throw new Error("This branch has no commits.");
  return commits[0].sha;
}

async function transfer(host: PanelActions, op: string) {
  const pull = op === "git.pull", push = op === "git.push";
  const needed = push ? "git.push" : "git.fetch";
  if (!await host.supports(needed, 2) || (pull && !await host.supports("git.merge", 2))) throw remoteUnsupportedError(op);
  const { github: project, may } = await host.access();
  if (!may.capabilities.includes("push-publish") || (pull && !may.capabilities.includes("commit-local")))
    throw panelFailure("capability-not-granted");
  if (!project) throw panelFailure("github-not-set");
  const [expectedHead, target] = await Promise.all([head(host), branchTarget(host)]);
  const own = target?.published && { branch: target.published }, branch = target?.published ?? "zeros/" + host.target.workspaceId;
  const publication = host.publication;
  const fetch = async () => {
    const result = checkoutWriteResults["git.fetch"].parse(await host.change("git.fetch", { project, ...own }));
    if (result.project !== project || result.branch !== branch) throw panelFailure("invalid-response");
    Object.assign(publication, { project, branch, sha: result.sha });
    return result;
  };
  if (push) {
    let expectedRemote = publication.project === project && publication.branch === branch ? publication.sha : undefined;
    if (expectedRemote === undefined) {
      if (!await host.supports("git.fetch", 2)) throw remoteUnsupportedError(op);
      await host.checkPending("git.push");
      expectedRemote = (await fetch()).sha;
    }
    const send = async () => {
      const result = checkoutWriteResults["git.push"].parse(await host.change("git.push", { project, ...own, expectedHead, expectedRemote }));
      if (result.project !== project || result.branch !== branch) throw panelFailure("invalid-response");
      return result;
    };
    let result = await send();
    // Another device or person pushed since. A conflict pushed nothing, and the host itself proves that this branch contains the commit it named.
    if (result.state === "conflict" && result.sha !== expectedRemote) {
      expectedRemote = result.sha;
      Object.assign(publication, { project, branch, sha: result.sha });
      result = await send();
    }
    if (result.state === "conflict") {
      Object.assign(publication, { project, branch, sha: result.sha, newer: true });
      throw new Error("GitHub has newer commits. Pull them first.");
    }
    if (result.state === "rejected") throw new Error("GitHub refused this push. Check the branch’s rules on GitHub.");
    if (result.sha !== expectedHead) throw panelFailure("invalid-response");
    Object.assign(publication, { project, branch, sha: result.sha, newer: false });
    return { remoteRef: branch, ahead: 0, behind: 0 };
  }
  if (pull) await host.checkPending("git.merge");
  const result = await fetch();
  if (!pull) return { summary: result.state === "missing" ? "This branch hasn’t been published." : "Fetched" };
  if (!result.sha) {
    publication.newer = false;
    throw new Error("This branch hasn’t been published.");
  }
  if (result.sha === expectedHead) {
    publication.newer = false;
    return { applied: 0, conflicts: [] };
  }
  const merged = checkoutWriteResults["git.merge"].parse(await host.change("git.merge", {
    mode: "merge", ...own, expectedHead, expectedTarget: result.sha,
  }));
  if (merged.state !== "merged" && merged.state !== "conflicted") throw new Error("Commit or discard your changes, then pull again.");
  publication.newer = false;
  if (merged.state === "conflicted") return { applied: 1, conflicts: merged.conflicts };
  return { applied: merged.sha === expectedHead ? 0 : 1, conflicts: [] };
}

export function remotePanelAction(message: RemoteWireRecord) {
  const { op } = message;
  if (message.type !== "WORKSPACE_REQUEST" || typeof op !== "string") return;
  if (Object.hasOwn(chatRequests, op)) {
    const asked = chatRequests[op as keyof typeof chatRequests].safeParse(message.params);
    if (!asked.success) throw remoteUnsupportedError(op);
    return async (host: PanelActions) => ({ type: "WORKSPACE_RESPONSE", op, result: "resetId" in asked.data
      ? { restored: [], transcriptRestored: true, messagesRestored: await host.undoRewind(asked.data.resetId) }
      : { applied: [], conflicts: [], skipped: [], preResetSnapshot: null, resetPaths: [], truncated: 0, resetId: await host.rewind(asked.data.chatId, asked.data.turnId) } });
  }
  if (!Object.hasOwn(requests, op)) return;
  const parsed = requests[op as Operation].safeParse(message.params);
  if (!parsed.success) throw remoteUnsupportedError(op);
  return async (host: PanelActions) => {
    const params = parsed.data;
    if (params.workspaceId !== remoteWorkspaceKey(host.target)) throw remoteUnavailableError();
    const reply = (result: unknown) => ({ type: "WORKSPACE_RESPONSE", op, result });
    if (Object.hasOwn(scriptParams, op)) return reply(await scriptRequest(host, op as keyof typeof scriptParams, params));
    if ("content" in params) {
      const { path, content: text, expectedContent } = params;
      const op = expectedContent === undefined ? "checkout.create" : "checkout.write";
      const input = checkoutWrites[op].safeParse({ path, text, ...(expectedContent !== undefined && { expectedDigest: await digest(expectedContent) }) });
      if (!input.success) throw new Error("This file is too large or its path isn’t supported.");
      if (!(await host.access()).may.capabilities.includes("edit")) throw panelFailure("capability-not-granted");
      const result = checkoutWriteResults[op].parse(await host.change(op, input.data));
      if (result.path !== path || result.digest !== await digest(text)) throw panelFailure("invalid-response");
      return reply({ kind: "success", bytes: new TextEncoder().encode(text).length, path });
    }
    if ("newTarget" in params) {
      if (!await host.supports("git.setTarget", 1)) throw remoteUnsupportedError(op);
      if (!(await host.access()).may.capabilities.includes("commit-local")) throw panelFailure("capability-not-granted");
      const { base: expectedBase } = await host.read<{ base: string }>("git.target");
      const input = checkoutWrites["git.setTarget"].parse({ base: params.newTarget, expectedBase });
      const { base } = checkoutWriteResults["git.setTarget"].parse(await host.change("git.setTarget", input));
      if (base !== params.newTarget) throw panelFailure("invalid-response");
      return reply({ baseBranch: base, conflicts: [] });
    }
    if ("newName" in params) {
      if (!(await host.access()).may.capabilities.includes("commit-local")) throw panelFailure("capability-not-granted");
      const row = await host.read<{ branch: string }>("workspace.get");
      if (row.branch !== params.expectedBranch) throw new Error("The checked-out branch changed.");
      const input = checkoutWrites["git.renameBranch"].parse({ name: row.branch, to: params.newName, expectedTarget: await head(host) });
      const renamed = checkoutWriteResults["git.renameBranch"].parse(await host.change("git.renameBranch", input));
      if (renamed.name !== params.newName || renamed.sha !== input.expectedTarget) throw panelFailure("invalid-response");
      return reply({ branch: renamed.name });
    }
    return reply(await transfer(host, op));
  };
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
}

// Keep the index with the status the panel actually rendered, never the latest status of that folder.
export const reviewedStatus = new WeakMap<object, PanelActions>();

async function checkDiscard(host: PanelActions, kind: "tracked" | "staged" | "untracked") {
  const { may } = await host.access();
  if (!may.capabilities.includes("edit")) throw panelFailure("capability-not-granted");
  if (kind !== "tracked" && !may.untrackedFiles) throw panelFailure("untracked-files-not-granted");
  const operation = kind === "tracked" ? "git.discard" : "git.clean";
  if (!await host.supports(operation, kind === "staged" ? 2 : 1)) throw remoteUnsupportedError(operation);
}

export function reviewUntracked(host: PanelActions, path: string, text: string, expectedIndexFingerprint: string) {
  const observed = digest(text);
  return async () => {
    await checkDiscard(host, "untracked");
    const params = checkoutWrites["git.clean"].parse({ paths: [path], expectedDigests: [await observed], expectedIndexFingerprint });
    await host.change("git.clean", params);
  };
}

export async function discardReviewed(host: PanelActions, path: string, patch: string, expectedIndexFingerprint: string, staged = false) {
  if (!patch || !await host.supports("git.diff", 2)) throw remoteUnsupportedError("git.discard");
  await checkDiscard(host, staged ? "staged" : "tracked");
  const deleted = /^deleted file mode /m.test(patch);
  const file = deleted ? null : await host.read<{ path: string; digest: string }>("checkout.read", { path, encoding: "base64", offset: 0, maxBytes: 1 });
  const current = await host.read<{ files: { path: string }[]; patch: string; truncated: boolean }>("git.diff", { path });
  if ((file && file.path !== path) || current.truncated || current.files.length !== 1 || current.files[0]?.path !== path || current.patch !== patch)
    throw new Error("This file changed. Review it again before discarding.");
  const op = staged ? "git.clean" : "git.discard";
  const params = checkoutWrites[op].parse({ paths: [path], expectedDigests: [file?.digest ?? null], expectedIndexFingerprint, ...(staged && { staged }) });
  await host.change(op, params);
}
