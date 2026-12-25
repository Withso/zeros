// The pull request of a workspace on another computer. Zeros looks on GitHub as this person; that computer has no part in it.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemotePullRequestActionSchema, type RemotePullRequestAction, type RemotePullRequestState } from "@zeros/protocol/remote-github";
import { getStoredAuthUser } from "../../features/auth/auth-store";
import { controlPlane } from "../../features/team/control-plane";
import { githubErrorCode } from "../../platform/cloud-github-pr";
import { useDocumentActive } from "../../state/use-document-active";
import { PR_STATUS_FULL_POLL_MS, PR_STATUS_RESUME_MIN_AGE_MS } from "./pr-status-refresh";

export interface RemotePullRequest {
  /** Undefined until the first answer. Then what was last known, also while the computer or GitHub is away. */
  pull?: RemotePullRequestState["pullRequest"];
  url: string | null;
  /** The first look is over, also when it failed. */
  settled: boolean;
}
interface Known extends RemotePullRequest { project: string; head: string; at: number }
const LIMIT = 200;
const known = new Map<string, Known>(), listeners = new Set<() => void>();
const nothing: RemotePullRequest = { url: null, settled: false };

/** Whose view of GitHub it is. */
export function remotePullRequestAccount(): string {
  const user = getStoredAuthUser();
  return user?.accountId ?? user?.sub ?? "";
}

const asking = new Map<string, Promise<unknown>>();
/** One question to GitHub for all who show the workspace. */
function ask<T>(question: object, send: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([remotePullRequestAccount(), question]);
  let open = asking.get(key) as Promise<T> | undefined;
  if (!open) asking.set(key, open = send().finally(() => asking.delete(key)));
  return open;
}

/** Workspaces whose person just pressed for a pull request, and until when to look for it. */
const expected = new Map<string, number>();
const EXPECTED_MS = 60_000, EXPECTED_POLL_MS = 3_000;
const tell = () => { for (const listener of listeners) listener(); };

/** That computer opens it after the press, and its agent may go on for long after that. */
export function expectRemotePullRequest(id: string) {
  expected.set(id, Date.now() + EXPECTED_MS);
  tell();
}

function keep(key: string, next: Known) {
  known.delete(key);
  known.set(key, next);
  if (known.size > LIMIT) known.delete(known.keys().next().value!);
  tell();
}

/** Reads or changes the pull request that was found for this workspace. A change names both commits its view shows. */
export async function requestRemotePullRequest(id: string, op: RemotePullRequestAction["op"], input: object): Promise<unknown> {
  const key = `${remotePullRequestAccount()}/${id}`, target = parseRemoteWorkspaceKey(id), found = known.get(key);
  const { workspaceId: _workspaceId, revision, ...params } = input as { workspaceId?: string; revision?: object; prNumber?: number };
  const asked = RemotePullRequestActionSchema.safeParse({ hostId: target?.hostId, project: found?.project, head: found?.head, op, params: { ...params, ...revision } });
  if (!asked.success) throw new Error("Refresh this pull request before applying this action.");
  const send = () => controlPlane.remotePullRequestAct(asked.data);
  let result: unknown;
  try { result = await (op === "gh.prGet" || op === "gh.prChecks" ? ask(asked.data, send) : send()); }
  catch (error) {
    const code = githubErrorCode(error);
    throw code ? Object.assign(new Error((error as Error).message), { code }) : error;
  }
  const said = op === "gh.prMerge" ? "merged" : op === "gh.prGet" || op === "gh.prMarkReady" ? (result as { state: "ready" | "draft" | "merged" | "closed" }).state : null;
  const now = known.get(key);
  if (said && now?.pull && now.pull.number === params.prNumber) {
    const state = said === "ready" ? "open" : said;
    if (now.pull.state !== state) keep(key, { ...now, pull: { number: now.pull.number, state }, at: Date.now() });
  }
  return result;
}

/** `project`: null until that computer named it. `head`: the branch's name there. `busy`: a turn or a Git action, whose end can change the pull request. */
export function useRemotePullRequest(id: string, project: string | null, head: string, active: boolean, busy: boolean): RemotePullRequest {
  const account = remotePullRequestAccount(), key = `${account}/${id}`;
  const subscribe = useCallback((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, []);
  const view = useSyncExternalStore(subscribe, () => known.get(key) ?? nothing, () => nothing);
  const awaited = useSyncExternalStore(subscribe, () => expected.get(id) ?? 0, () => 0);
  const visible = useDocumentActive(active, true), looked = useRef(busy);
  useEffect(() => {
    const target = parseRemoteWorkspaceKey(id);
    if (!visible || (busy && !awaited) || !project || !target) { looked.current = busy; return; }
    let current = true, timer: ReturnType<typeof setTimeout> | undefined;
    const ended = looked.current;
    looked.current = false;
    const before = () => { const last = known.get(key); return last?.project === project && last.head === head ? last : undefined; };
    /** Not again where another view of the same workspace looked less than `age` ago. */
    const look = async (age: number) => {
      if (Date.now() - (before()?.at ?? 0) >= age) try {
        const question = { hostId: target.hostId, project, head };
        const { pullRequest } = await ask(question, () => controlPlane.remotePullRequest(question));
        if (!current) return;
        // GitHub's list can be behind its own merge, and nothing opens a merged one again.
        const last = before()?.pull, pull = last?.state === "merged" && last.number === pullRequest?.number ? last : pullRequest;
        keep(key, { project, head, pull, url: pull && `https://github.com/${project}/pull/${pull.number}`, settled: true, at: Date.now() });
      } catch {
        // GitHub or Zeros is away, or this person may not look: what was known stays, without a word.
        if (!current) return;
        keep(key, { url: null, ...before(), project, head, settled: true, at: Date.now() });
      }
      const state = before()?.pull?.state, open = state === "open" || state === "draft";
      if (awaited && (open || Date.now() > awaited)) { expected.delete(id); tell(); }
      else if (awaited) timer = setTimeout(() => void look(EXPECTED_POLL_MS / 2), EXPECTED_POLL_MS);
      else if (open) timer = setTimeout(() => void look(PR_STATUS_RESUME_MIN_AGE_MS / 2), PR_STATUS_FULL_POLL_MS);
    };
    const wait = ended || awaited ? 0 : Math.max(0, (before()?.at ?? 0) + PR_STATUS_RESUME_MIN_AGE_MS - Date.now());
    if (wait) timer = setTimeout(() => void look(PR_STATUS_RESUME_MIN_AGE_MS / 2), wait); else void look(0);
    return () => { current = false; clearTimeout(timer); };
  }, [visible, busy, awaited, project, head, id, key, account]);
  return view;
}
