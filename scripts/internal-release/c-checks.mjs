export const phases = [
  "installed", "paired", "cloneAgain", "publication", "files", "hunks", "stash", "refs", "reset",
  "cherryPick", "revert", "merge", "abort", "rebase", "agentBranch", "liveHistory", "paging",
  "terminal", "setup", "run", "accessLost", "hostKilled", "noSurvivors", "restart",
];

const steps = new Set([...phases, "runner", "cleanup", "enroll", "resume", "reconnect", "access", "worktree", "open-chat", "terminal-job", "terminal-close",
  "ssh-keygen", "ssh-key-acl", "ssh-config", "ssh-listen", "ssh-select", "ssh-grant", "ssh-session", "ssh-unknown", "ssh-clone", "ssh-clear"]);
const commands = new Set(["resolve-conflict", "create-branch", "rename-branch", "switch-branch", "unexpected"]);
const tools = new Set(["entered", "not-found", "refused", "shell-error", "exit", "empty", "other", "no-result"]);
const probes = new Set(["spawn", "path", "program-data", "library", "usage", "credentials", "success", "protocol", "unknown-host", "permissions", "public-key", "configuration", "not-found", "connection", "negotiation", "other"]);
const exit = code => Number.isInteger(code) && code >= 0 && code <= 0xffffffff;
const effects = new Set(["not-started", "started", "git-failed", "git-ok", "conflict-remains", "crlf", "different-text"]);
const files = new Set(["native-c.test.mjs", "shared-release.mjs", "shared-peers.mjs", "c-git.mjs", "c-ssh.mjs", "c-live.mjs", "c-scripts.mjs"]);

// The parent rereads a file in a home where scripts have run. Only closed vocabularies may reach stdout.
const operations = new Set(`clone-key.set clone-key.clear preparation.allow repository.prepare workspace.create workspace.access workspace.list chats.summariesForFolder
chats.upsert chats.attachments messages.window AGENT_PROMPT answer connect PTY_CREATE PTY_WRITE PTY_LIST PTY_KILL workspace.setupInfo workspace.rerunSetup workspace.stopSetup
workspace.startRun workspace.runInfo workspace.runLog workspace.stopRun git.fetch git.push git.status git.diff git.discard
git.clean git.commit git.changeCounts git.changeLineCounts git.restore git.hasChanges git.show git.blame git.log git.stage
git.unstage git.stageHunk git.unstageHunk git.discardHunk git.stashSave git.stashList git.stashApply git.stashPop git.stashDrop
git.tagCreate git.createBranch git.branches git.tagList git.listAllBranches git.remoteBranches git.tagDelete git.renameBranch git.target git.setTarget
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

const cliCommands = new Map([["ssh-select", "clone-key.set"], ["ssh-clear", "clone-key.clear"], ["ssh-grant", "preparation.allow"]]);
const commandReasons = new Map([
  ["Choose a private SSH key file owned by this account, or its public file for an agent.", "clone-key-refused"],
  ["SSH clone keys are only available on an enrolled personal machine.", "personal-host-required"],
  ["This host cannot manage a clone key.", "not-available"],
  ["Expected a local Windows drive path.", "invalid-drive-path"],
  ["The host's admin channel is not private to this user.", "admin-permissions"],
  ["The host's admin channel is unreadable.", "admin-unreadable"],
  ["The host did not answer.", "admin-timeout"],
  ["The host closed the admin connection.", "admin-closed"],
  ["This host profile is in use by another host process that is starting or stopping. Try again in a moment.", "profile-busy"],
]);
for (const reason of commandReasons.values()) reasons.add(reason);
reasons.add("command-failed");
reasons.add("profile-permissions");

function classify(code, text) {
  return code === 0 ? "success" : /host key verification failed|host key is known for|host identification has changed/i.test(text) ? "unknown-host"
    : /cannot run|cannot spawn|cannot exec|unable to fork|CreateProcessW failed|failed to spawn/i.test(text) ? "spawn"
    : /programdata|knownfolderpath|program data/i.test(text) ? "program-data"
    : /failed to (?:load|initialize)|missing dll|loadlibrary/i.test(text) ? "library"
    : /invalid path|filename too long|path too long|bad configuration file|invalid argument/i.test(text) ? "path"
    : /usage: ssh/i.test(text) ? "usage"
    : /could not read username|terminal prompts disabled/i.test(text) ? "credentials"
    : /transport .* not allowed|protocol .* not supported/i.test(text) ? "protocol"
    : /bad permissions|bad owner|unprotected private key|access is denied/i.test(text) ? "permissions"
    : /permission denied|load key|authentication failed/i.test(text) ? "public-key"
    : /config file|configuration option|bad configuration|unknown option|unsupported option|garbage at end/i.test(text) ? "configuration"
    : /not found|no such file|enoent/i.test(text) ? "not-found"
    : /unable to negotiate|no matching/i.test(text) ? "negotiation"
    : /connection|kex_exchange|ssh_exchange|timed out/i.test(text) ? "connection" : "other";
}

function diagnostic(value) {
  const { step, operation, reason, file, line, exitCode, hostAlive, hostExitCode, reconnected } = value ?? {};
  return {
    step: steps.has(step) ? step : "runner",
    ...(Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 0xffffffff && { exitCode }),
    ...(typeof hostAlive === "boolean" && { hostAlive,
      hostExitCode: Number.isInteger(hostExitCode) && hostExitCode >= 0 && hostExitCode <= 0xffffffff ? hostExitCode : null,
      hostResponding: value.hostResponding === true, relayEnded: value.relayEnded === true, reconnected: reconnected === true }),
    ...(commands.has(value?.command) && { command: value.command }),
    ...(tools.has(value?.tool) && { tool: value.tool, ...(exit(value.toolExit) && { toolExit: value.toolExit }) }),
    ...(probes.has(value?.gitProbe) && { gitProbe: value.gitProbe, systemSsh: value.systemSsh === true, ...(exit(value.gitExit) && { gitExit: value.gitExit }) }),
    ...(probes.has(value?.dataProbe) && { dataProbe: value.dataProbe }),
    ...(probes.has(value?.profileProbe) && { profileProbe: value.profileProbe }),
    ...(probes.has(value?.sshProbe) && { sshProbe: value.sshProbe, ...(exit(value.sshExit) && { sshExit: value.sshExit }) }),
    ...(effects.has(value?.effect) && { effect: value.effect }),
    ...(typeof value?.answered === "boolean" && { answered: value.answered, expired: value.expired === true, alreadyAnswered: value.alreadyAnswered === true }),
    ...(operations.has(operation) && { operation }),
    ...(reasons.has(reason) && { reason }),
    ...(files.has(file) && Number.isInteger(line) && line > 0 && line < 10000 && { file, line }),
  };
}

export function journeyTrace() {
  let current = { step: "installed" };
  const answered = new Set();
  return {
    step(step) { current = { step }; },
    command(command) { current.command = command; },
    tool(content) {
      const text = typeof content === "string" ? content : JSON.stringify(content);
      const code = /exit(?:ed)?(?:[ _-]?code| with (?:exit )?code| status)?["':= ]+(\d+)/i.exec(text ?? "");
      current.toolExit = code ? Number(code[1]) : undefined;
      current.tool = text === undefined ? "no-result" : !text.trim() ? "empty"
        : /fixture-started/.test(text) ? "entered"
        : /not found|cannot find|not recognized|no such file|enoent|could not find/i.test(text) ? "not-found"
        : /refused|denied|reject|not allowed|disabled|access is denied/i.test(text) ? "refused"
        : /syntax|unexpected token|invalid switch|cannot be processed|parsererror/i.test(text) ? "shell-error"
        : code ? "exit" : "other";
    },
    sshProbe(code, text) {
      current.sshExit = code;
      current.sshProbe = classify(code, text);
    },
    gitProbe(code, text) {
      current.gitExit = code;
      current.gitProbe = classify(code, text);
      current.systemSsh = /run_command:.*System32[\\/]OpenSSH[\\/]ssh\.exe/i.test(text);
    },
    alternate(key, code, text) {
      if (key === "profileProbe" || key === "dataProbe") current[key] = classify(code, text);
    },
    effect(effect) { current.effect = effect; },
    async attempt(step, check) {
      this.step(step);
      try { await check(); }
      catch (error) { return this.failure(error); }
    },
    watch(peer) {
      const device = { ...peer };
      for (const method of ["read", "operate", "answer", "connect"]) {
        device[method] = async (...args) => {
          const operation = method === "read" || method === "operate" ? args[0] : method;
          const call = { step: current.step, operation, command: current.command };
          if (method === "answer") {
            call.tool = "no-result";
            call.expired = args[0].expiresAt <= Date.now();
            call.alreadyAnswered = answered.has(args[0].requestId);
            call.answered = false;
          }
          current = call;
          const reply = await peer[method](...args);
          if (method === "answer") {
            call.expired ||= reply?.reason === "expired";
            call.answered = reply?.ok === true && reply.result?.answered === true;
            if (call.answered) answered.add(args[0].requestId);
          }
          if (reply?.ok === false) call.reason = reasons.has(reply.error?.code) ? reply.error.code : reply.reason;
          return reply;
        };
      }
      return device;
    },
    async ssh(check) {
      try { await check(); }
      catch (error) { return this.failure(error); }
    },
    failure(error) {
      const command = cliCommands.get(current.step);
      const call = { ...current, exitCode: error?.status ?? error?.code };
      if (command && error) {
        const message = String(error.stderr ?? "").trim().replace(/^zeros host: /, "");
        call.operation = command;
        call.reason = commandReasons.get(message) ?? (message.endsWith(" requires a private Windows access list.") ? "profile-permissions" : "command-failed");
      }
      const reason = call.reason ?? /^Host refused request: ([a-z-]+)$/.exec(error?.message ?? "")?.[1];
      const frames = String(error?.stack ?? "").replaceAll("\\", "/").split("\n");
      for (const frame of frames) {
        const match = /^\s*at .*\/scripts\/internal-release\/([^/:]+):(\d+):\d+\)?$/.exec(frame);
        if (match && files.has(match[1]) && (!command || match[1] === "c-ssh.mjs")) return diagnostic({ ...call, reason, file: match[1], line: Number(match[2]) });
      }
      return diagnostic({ ...call, reason });
    },
  };
}

export function report(platform, observed, completed, cleaned) {
  const checks = Object.fromEntries(phases.map(name => [name, observed?.[name] === true]));
  const ssh = observed?.ssh === "not available" ? "not available" : observed?.ssh === true;
  const failures = Array.isArray(observed?.failures) ? observed.failures.slice(0, phases.length).map(diagnostic) : [];
  const passed = completed && cleaned && !failures.length && Object.values(checks).every(Boolean);
  const sshFailure = observed?.sshFailure && diagnostic(observed.sshFailure);
  return { platform, ok: passed && !!ssh && !sshFailure, checks, ssh, cleaned,
    ...(sshFailure && { sshFailure }), ...(failures.length && { failures }),
    ...((!passed || (!ssh && !sshFailure)) && { failure: failures[0] ?? diagnostic(observed?.failure) }) };
}
