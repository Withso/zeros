export const phases = [
  "installed", "paired", "cloneAgain", "publication", "files", "hunks", "stash", "refs", "reset",
  "cherryPick", "revert", "merge", "abort", "rebase", "agentBranch", "liveHistory", "paging",
  "setup", "run", "accessLost", "hostKilled", "noSurvivors", "restart",
];

const steps = new Set([...phases, "runner", "cleanup", "enroll", "resume", "reconnect", "access", "worktree", "open-chat",
  "ssh-keygen", "ssh-config", "ssh-listen", "ssh-select", "ssh-grant", "ssh-unknown", "ssh-clone", "ssh-clear"]);
const files = new Set(["native-c.test.mjs", "shared-release.mjs", "shared-peers.mjs", "c-git.mjs", "c-ssh.mjs", "c-live.mjs", "c-scripts.mjs"]);

// The parent rereads a file in a home where scripts have run. Only closed vocabularies may reach stdout.
const operations = new Set(`repository.prepare workspace.create workspace.access workspace.list chats.summariesForFolder
chats.upsert messages.window AGENT_PROMPT answer connect workspace.setupInfo workspace.rerunSetup workspace.stopSetup
workspace.startRun workspace.runInfo workspace.runLog workspace.stopRun git.fetch git.push git.status git.diff git.discard
git.clean git.commit git.changeCounts git.changeLineCounts git.restore git.hasChanges git.show git.blame git.log git.stage
git.unstage git.stageHunk git.unstageHunk git.discardHunk git.stashSave git.stashList git.stashApply git.stashPop git.stashDrop
git.tagCreate git.createBranch git.branches git.tagList git.listAllBranches git.remoteBranches git.tagDelete git.renameBranch
git.checkoutBranch git.deleteBranch git.reset git.cherryPick git.revert git.merge git.rebase git.abort git.continue`.split(/\s+/));
const reasons = new Set(`failed host-operation-failed invalid-response invalid-params invalid-request wrong-host wrong-profile
wrong-controller revoked expired stale-grant repository-not-granted capability-not-granted not-turn-owner identity-changed
payload-changed unknown-operation unknown-workspace binding-changed wrong-request wrong-kind wrong-turn stale-resolver
wrong-workspace not-available outcome-unknown repository-unavailable update-required device-not-listed not-a-member
directory-required directory-expired isolation-unavailable full-terminal-required owner-required access-changed workspace-limit
queue-full payer-unavailable git-actor-missing github-app-required publish-refused fetch-refused github-unavailable
device-clock-wrong github-not-set private-files-staged untracked-files-not-granted git-identity-missing binding-failed
script-not-configured script-dependency-missing script-not-owned no-answer uncertain not-connected host-changed
chat-not-in-workspace chat-unavailable turn-not-owned agent-unavailable agent-choice-invalid agent-choice-unavailable
repository-source-not-allowed repository-ssh-key-missing repository-ssh-host-unknown repository-ssh-not-supported
repository-credentials-required repository-not-available repository-unreachable repository-folder-occupied
repository-not-enough-space repository-incomplete repository-prepare-busy repository-prepare-cancelled`.split(/\s+/));

function diagnostic(value) {
  const { step, operation, reason, file, line } = value ?? {};
  return {
    step: steps.has(step) ? step : "runner",
    ...(operations.has(operation) && { operation }),
    ...(reasons.has(reason) && { reason }),
    ...(files.has(file) && Number.isInteger(line) && line > 0 && line < 10000 && { file, line }),
  };
}

export function journeyTrace() {
  let current = { step: "installed" };
  return {
    step(step) { current = { step }; },
    watch(peer) {
      const device = { ...peer };
      for (const method of ["read", "operate", "answer", "connect"]) {
        device[method] = async (...args) => {
          const operation = method === "read" || method === "operate" ? args[0] : method;
          const call = { step: current.step, operation };
          current = call;
          const reply = await peer[method](...args);
          if (reply?.ok === false) call.reason = reasons.has(reply.error?.code) ? reply.error.code : reply.reason;
          return reply;
        };
      }
      return device;
    },
    failure(error) {
      const reason = current.reason ?? /^Host refused request: ([a-z-]+)$/.exec(error?.message ?? "")?.[1];
      const frames = String(error?.stack ?? "").replaceAll("\\", "/").split("\n");
      for (const frame of frames) {
        const match = /^\s*at .*\/scripts\/internal-release\/([^/:]+):(\d+):\d+\)?$/.exec(frame);
        if (match && files.has(match[1])) return diagnostic({ ...current, reason, file: match[1], line: Number(match[2]) });
      }
      return diagnostic({ ...current, reason });
    },
  };
}

export function report(platform, observed, completed, cleaned) {
  const checks = Object.fromEntries(phases.map(name => [name, observed?.[name] === true]));
  const ssh = observed?.ssh === "not available" ? "not available" : observed?.ssh === true;
  const ok = completed && cleaned && !!ssh && Object.values(checks).every(Boolean);
  return { platform, ok, checks, ssh, cleaned, ...(!ok && { failure: diagnostic(observed?.failure) }) };
}
