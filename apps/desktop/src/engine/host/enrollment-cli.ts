import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { RemoteCapabilitySchema } from "@zeros/protocol/remote-host";
import type { RemoteMachineDetail } from "@zeros/protocol/remote-machines";
import { remotePersonLevel } from "@zeros/protocol/remote-person-level";
import { runCliAccount, type CliAccountDependencies } from "../../cli-account";
import { callHostAdmin, HostNotRunningError, type HostAdminOp, type HostAdminResult } from "./admin-channel";
import { hostDeviceSigner } from "./device-key-store";
import { HostDirectoryStore } from "./directory-store";
import { problemsHere } from "./spaces-setting";
import { EnrollmentError, enrollHost, HostEnrollments, MachineAdministration, type Assigned, type EditableWorkspace, type EnrollmentAccount, type EnrollmentView, type MachinePerson, type OwnedWorkspace } from "./enrollment";
import { readHostIdentity } from "./host-db";
import { assertHostProfilePathsSafe, canonicalHostPath, hostLedgerMarkerFile, hostProfileLayout } from "./profile";
import { HostProfileBusyError } from "./profile-lock";
import { HostUpdatingError } from "./update-gate";
import { protectedHostKeys } from "./protected-host";
import { failed, Refused, unlocked, type RelayHostDeps } from "./relay-host";
import { openHostProfile } from "./start";
import { isPlace, wordsHere } from "../../cli-place";

export const ENROLLMENT_USAGE = wordsHere(`Usage:
  zeros host enroll (--personal | --organization <id>) [--name <name>] --preview <slot>/<lease> --profile <dir>
  zeros host release (--preview <slot>/<lease> | --this-computer-only) --profile <dir>
  zeros host enrollment --profile <dir> [--json]
  zeros host people list --preview <slot>/<lease> --profile <dir> [--json]
  zeros host people set <account-id> [--project <id>=<capability,...>]... [--limit <number>] [--own-workspaces] [--isolated | --trusted] [--full-terminal] --preview <slot>/<lease> --profile <dir>
  zeros host people remove <account-id> --preview <slot>/<lease> --profile <dir>
  zeros host people trust (on | off) --preview <slot>/<lease> --profile <dir>
  zeros host projects create <name> --preview <slot>/<lease> --profile <dir>
  zeros host repositories place <repository-id> (--project <id> | --none) --profile <dir>
  zeros host workspaces owners --profile <dir> [--json]
  zeros host workspaces assign <workspace-id> --to <account-id> --profile <dir>`);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VALUED = new Set(["--profile", "--preview", "--organization", "--name", "--project", "--limit", "--to"]);
const PLAIN = new Set(["--personal", "--this-computer-only", "--json", "--own-workspaces", "--isolated", "--trusted", "--full-terminal", "--none"]);

type Command = { root: string } & (
  | { kind: "enroll"; lease: string; organizationId: string | null; name: string }
  | { kind: "release"; lease: string | null }
  | { kind: "enrollment"; json: boolean }
  | { kind: "people-list"; lease: string; json: boolean }
  | { kind: "people-set"; lease: string; accountId: string; person: MachinePerson }
  | { kind: "people-remove"; lease: string; accountId: string }
  | { kind: "people-trust"; lease: string; on: boolean }
  | { kind: "projects-create"; lease: string; name: string }
  | { kind: "place"; repositoryId: string; projectId: string | null }
  | { kind: "owners"; json: boolean }
  | { kind: "assign"; workspaceId: string; accountId: string }
);

export const enrollmentCommand = (args: readonly string[]): boolean =>
  ["enroll", "release", "enrollment", "people", "projects"].includes(args[0] ?? "") || (args[0] === "repositories" && args[1] === "place") ||
  (args[0] === "workspaces" && (args[1] === "owners" || args[1] === "assign"));

/** Null for anything that isn't exactly one of the commands above, so a mistyped option never does less than it says. */
export function parseEnrollment(args: readonly string[]): Command | null {
  const words: string[] = [], given = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    const value = VALUED.has(arg) ? args[index += 1] : PLAIN.has(arg) ? "" : undefined;
    if (value === undefined || value.startsWith("--") || (given.has(arg) && arg !== "--project")) return null;
    given.set(arg, [...given.get(arg) ?? [], value]);
  }
  const only = (...names: string[]) => [...given.keys()].every(name => name === "--profile" || names.includes(name));
  const root = given.get("--profile")?.[0], lease = given.get("--preview")?.[0] ?? "";
  if (!root || !isAbsolute(root) || (given.has("--preview") && !isPlace(lease))) return null;
  const [verb, sub, target, ...extra] = words;
  if (extra.length) return null;
  if (verb === "enroll" && !sub && lease && only("--preview", "--personal", "--organization", "--name")) {
    const organizationId = given.get("--organization")?.[0] ?? null;
    if (given.has("--personal") === (organizationId !== null) || (organizationId && !UUID.test(organizationId))) return null;
    return { kind: "enroll", root, lease, organizationId, name: (given.get("--name")?.[0] ?? hostname()).trim().slice(0, 100) || "Computer" };
  }
  if (verb === "release" && !sub && (lease !== "") !== given.has("--this-computer-only") && only("--preview", "--this-computer-only"))
    return { kind: "release", root, lease: lease || null };
  if (verb === "enrollment" && !sub && only("--json")) return { kind: "enrollment", root, json: given.has("--json") };
  if (verb === "repositories" && sub === "place" && target && only("--project", "--none")) {
    const projects = given.get("--project") ?? [];
    if (projects.length !== Number(!given.has("--none")) || projects.some(id => !UUID.test(id))) return null;
    return { kind: "place", root, repositoryId: target, projectId: projects[0] ?? null };
  }
  if (verb === "workspaces" && sub === "owners" && !target && only("--json")) return { kind: "owners", root, json: given.has("--json") };
  const to = given.get("--to")?.[0] ?? "";
  if (verb === "workspaces" && sub === "assign" && target && UUID.test(target) && UUID.test(to) && only("--to")) return { kind: "assign", root, workspaceId: target, accountId: to };
  if (!lease) return null;
  if (verb === "projects" && sub === "create" && target?.trim() && only("--preview")) return { kind: "projects-create", root, lease, name: target.trim() };
  if (verb !== "people") return null;
  if (sub === "list" && !target && only("--preview", "--json")) return { kind: "people-list", root, lease, json: given.has("--json") };
  if (sub === "trust" && (target === "on" || target === "off") && only("--preview")) return { kind: "people-trust", root, lease, on: target === "on" };
  if (!target || !UUID.test(target)) return null;
  if (sub === "remove" && only("--preview")) return { kind: "people-remove", root, lease, accountId: target };
  if (sub !== "set" || !only("--preview", "--project", "--limit", "--own-workspaces", "--isolated", "--trusted", "--full-terminal")) return null;
  const limit = given.get("--limit")?.[0];
  if (limit !== undefined && !/^(?:0|[1-9][0-9]{0,2}|1000)$/.test(limit)) return null;
  const trusted = given.has("--trusted"), fullTerminal = given.has("--full-terminal"), isolated = given.has("--isolated");
  if ((fullTerminal && !trusted) || (isolated && trusted)) return null;
  const projects = (given.get("--project") ?? []).map(value => {
    const [projectId = "", names = "", ...rest] = value.split("=");
    const capabilities = names.split(",").map(name => RemoteCapabilitySchema.safeParse(name));
    return rest.length || !UUID.test(projectId) || capabilities.some(name => !name.success) ? null
      : { projectId, capabilities: [...new Set(capabilities.map(name => name.data!))], otherWorkspaces: !given.has("--own-workspaces"), workspaceLimit: limit === undefined ? null : Number(limit) };
  });
  if (projects.some(row => !row || (row.capabilities.includes("run-agent") && !row.capabilities.includes("read"))) ||
      new Set(projects.map(row => row!.projectId)).size !== projects.length) return null;
  const terms = projects.map(row => row!);
  if (isolated) {
    // A space is for work, so for the projects they may change.
    for (const { capabilities } of terms) if (capabilities.includes("read") && capabilities.includes("edit") && !capabilities.includes("terminal")) capabilities.push("terminal");
    if (remotePersonLevel({ trusted, fullTerminal, projects: terms }).level !== "isolated" || terms.some(row => row.capabilities.includes("run-agent"))) return null;
  }
  return { kind: "people-set", root, lease, accountId: target, person: { trusted, fullTerminal, projects: terms } };
}

const LEVELS = { limited: "", isolated: "isolated", trusted: "trusted", full: "trusted" } as const;
const levelWord = (person: MachinePerson) => { const { level, partly } = remotePersonLevel(person); return LEVELS[level] + (partly ? " in some projects" : ""); };

export type EnrollmentDeps = Pick<RelayHostDeps, "secret" | "unlockStore" | "storedKeys" | "out" | "err"> & {
  account?: CliAccountDependencies;
  /** What this computer lacks for closed spaces. */
  spacesProblems?: (root: string) => Promise<string[]>;
  /** Runs `work` as the signed-in person of this Dev preview; tests replace it. */
  signedIn?: (lease: string, work: (account: EnrollmentAccount) => Promise<void>) => Promise<number>;
};

function checkedLayout(root: string) {
  const layout = hostProfileLayout(canonicalHostPath(root));
  assertHostProfilePathsSafe(layout);
  if (!existsSync(hostLedgerMarkerFile(layout))) throw new EnrollmentError(`There is no host profile at ${root}.`);
  return layout;
}

/** Asks the host serving this profile, or reads its records when none is. */
async function onHost<T>(root: string, op: HostAdminOp, answer: (result: Extract<HostAdminResult, { ok: true }>) => T | undefined, offline: (records: HostEnrollments) => T): Promise<T> {
  const layout = checkedLayout(root);
  let result: HostAdminResult;
  try {
    result = await callHostAdmin(layout.root, op);
  } catch (error) {
    if (!(error instanceof HostNotRunningError)) throw error;
    const profile = openHostProfile({ root: layout.root });
    try { return offline(new HostEnrollments(profile.hostDb)); } finally { profile.release(); }
  }
  if (!result.ok) throw new EnrollmentError(result.message ?? "The running host did not accept this command. Update it, or stop it and try again.");
  const value = answer(result);
  if (value === undefined) throw new EnrollmentError("The running host answered unexpectedly. Update it, or stop it and try again.");
  return value;
}
export const enrollmentOf = (root: string) => onHost<EnrollmentView | null>(root, { op: "enrollment.show" }, result => "enrollment" in result ? result.enrollment : undefined, records => records.show());
const editable = (root: string, accountId: string) => onHost<EditableWorkspace[]>(root, { op: "enrollment.editable", accountId },
  result => "editable" in result ? result.editable : undefined, records => records.editable(accountId));

async function enrolled(root: string): Promise<EnrollmentView> {
  const view = await enrollmentOf(root);
  if (!view) throw new EnrollmentError("This host is not enrolled. Enroll it with zeros host enroll.");
  return view;
}

const STOP_FIRST = "This host is running. Stop it first: zeros host stop.";
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** Someone not trusted could have left a program in these. Only their owner can tell whether that matters. */
function warnOf(name: string, workspaces: readonly EditableWorkspace[], out: (line: string) => void) {
  if (!workspaces.length) return;
  out(`Until now ${name} could change files in ${plural(workspaces.length, "workspace")} here without being trusted. ` +
    "Look at what they left before anyone runs it:");
  for (const row of workspaces) out(`  ${row.workspaceId}  ${row.repositoryId}`);
}

function describePeople(detail: RemoteMachineDetail, out: (line: string) => void) {
  const { machine, settings, people, organization } = detail;
  const project = new Map(organization?.projects.map(row => [row.projectId, row.name]));
  out(`${machine.name} (${machine.kind}). ${settings.trustedPeople ? "Trusted people are allowed." : "Nobody can be trusted here until you allow it."}`);
  if (!people.length) out("Nobody may use this computer yet.");
  for (const person of people) {
    out(`${person.accountId}  ${person.name}${levelWord(person) && `  ${levelWord(person)}`}${person.fullTerminal ? "  full terminal" : ""}  ${plural(person.devices, "device")}`);
    for (const row of person.projects) out(`    ${project.get(row.projectId) ?? row.projectId}: ${row.capabilities.join(", ")}` +
      `${row.otherWorkspaces ? "" : ", only their own workspaces"}${row.workspaceLimit === null ? "" : `, at most ${plural(row.workspaceLimit, "workspace")}`}`);
  }
  const others = organization?.members.filter(member => !people.some(person => person.accountId === member.accountId)) ?? [];
  if (others.length) out("Others in the organization:");
  for (const member of others) out(`    ${member.accountId}  ${member.name}`);
  if (organization?.projects.length) out("Projects:");
  for (const row of organization?.projects ?? []) out(`    ${row.projectId}  ${row.name}`);
}

/** `zeros host enroll` and what follows from it. The phrase and the sign-in are asked for here, and never printed. */
export async function runEnrollment(args: readonly string[], deps: EnrollmentDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  const command = parseEnrollment(args);
  if (!command) { err(ENROLLMENT_USAGE); return 2; }
  const { root } = command;
  const signedIn = deps.signedIn ?? ((lease, work) => runCliAccount(["whoami", "--preview", lease], { ...deps.account, out: line => err(line) }, async account => { await work(account); return 0; }, { storedKeys: deps.storedKeys }));
  try {
    switch (command.kind) {
      case "enroll": {
        const opened = await unlocked({ root, storedUnlock: false }, deps);
        try {
          const { hostDb } = opened.profile, identity = readHostIdentity(hostDb)!;
          if (new HostDirectoryStore(hostDb).read()) throw new EnrollmentError("This host is already enrolled. Release it first: zeros host release.");
          const keys = protectedHostKeys(hostDb, opened.unlock, "resume");
          keys.invitationKey.fill(0);
          const signer = hostDeviceSigner(hostDb, keys.store);
          const code = await signedIn(command.lease, async account => {
            const machineId = await enrollHost(hostDb, identity, signer, account, command);
            out(`Enrolled this host as computer ${machineId}.`);
          });
          if (code !== 0) return code;
        } finally {
          opened.unlock.fill(0);
          opened.release();
        }
        out(command.organizationId
          ? "Nobody may use it yet, and devices paired before see nothing. Say which project each repository is in with zeros host repositories place, then who may use it with zeros host people set."
          : "Only your own devices may use it, and every workspace on it is yours. Each device is let in when it next connects with Zeros signed in to this account.");
        out("Start the host to use it.");
        return 0;
      }
      case "release": {
        const layout = checkedLayout(root);
        if (await callHostAdmin(layout.root, { op: "status" }).catch(error => { if (error instanceof HostNotRunningError) return null; throw error; }))
          throw new EnrollmentError(STOP_FIRST);
        const { machineId } = await enrolled(root), profile = openHostProfile({ root: layout.root });
        let ended = 0;
        try {
          if (command.lease) {
            const code = await signedIn(command.lease, account => new MachineAdministration(account, machineId).release().catch(error => {
              // An earlier release may have reached Zeros and not this computer.
              throw error instanceof EnrollmentError ? new EnrollmentError(`${error.message} To end its enrollment here anyway, use --this-computer-only.`) : error;
            }));
            if (code !== 0) return code;
          }
          ended = new HostDirectoryStore(profile.hostDb).release(Date.now());
        } finally { profile.release(); }
        out(`Released this host. ${ended ? `${plural(ended, "paired device")} lost access and must pair again.` : "No device was paired."} Repositories, workspaces and chats are untouched, but it no longer knows whose each workspace was.`);
        if (!command.lease) out(`Zeros still lists it as computer ${machineId}. Release it there too when you can sign in: nothing can use it until then.`);
        return 0;
      }
      case "enrollment": {
        const view = await enrollmentOf(root);
        if (command.json) out(JSON.stringify({ enrollment: view }));
        else if (!view) out("This host is not enrolled. Each paired device's own access decides.");
        else {
          out(`Computer ${view.machineId}, ${view.kind ?? "waiting for its first list of people"}, asks ${view.origin}.`);
          if (view.kind !== "personal") for (const row of view.repositories) out(`  ${row.repositoryId}  ${row.projectId ? `project ${row.projectId}` : "in no project, so nobody sees its workspaces"}`);
        }
        return 0;
      }
      case "place": {
        const { repositoryId, projectId } = command;
        await onHost<true>(root, { op: "enrollment.place", repositoryId, projectId }, result => "placed" in result ? true : undefined, records => { records.place(repositoryId, projectId); return true; });
        out(projectId ? `Placed ${repositoryId} in project ${projectId}.` : `${repositoryId} is in no project now, so nobody sees its workspaces.`);
        return 0;
      }
      case "owners": {
        const owners = await onHost<OwnedWorkspace[]>(root, { op: "enrollment.owners" }, result => "owners" in result ? result.owners : undefined, records => records.owners());
        if (command.json) out(JSON.stringify({ workspaces: owners }));
        else if (!owners.length) out("No workspace is in use on this host.");
        else for (const { workspaceId, repositoryId, owner } of owners) out(`${workspaceId}  ${repositoryId}  ` +
          (owner ? `${owner.name ?? "Someone"} (${owner.accountId})${owner.here ? "" : ", no longer here"}` : "nobody: made before this host was enrolled"));
        return 0;
      }
      case "assign": {
        const { workspaceId, accountId } = command;
        const assigned = await onHost<Assigned>(root, { op: "enrollment.assign", workspaceId, accountId }, result => "assigned" in result ? result.assigned : undefined, records => records.assign(workspaceId, accountId));
        out(`Workspace ${workspaceId} is ${assigned.name}'s now.`);
        if (assigned.isolated) out(`${assigned.name} is isolated here. Their terminal shows them every file in it, also those the app hides, such as ignored ones with keys.`);
        if (!assigned.trusted) out("Nobody trusted here had it before. Look at what is in it before anyone runs it.");
        return 0;
      }
      default: {
        const { machineId } = await enrolled(root);
        if (command.kind === "people-set" && remotePersonLevel(command.person).level === "isolated") {
          const missing = await (deps.spacesProblems ?? problemsHere)(root);
          if (missing.length) throw new EnrollmentError(["This computer can't keep a space for them yet. Nothing was changed.", ...missing].join("\n"));
        }
        // Read before the change: afterwards the host no longer says what this person could reach.
        const could = "accountId" in command ? await editable(root, command.accountId) : [];
        return await signedIn(command.lease, async account => {
          const machine = new MachineAdministration(account, machineId);
          if (command.kind === "people-list") {
            const detail = await machine.detail();
            if (command.json) out(JSON.stringify(detail));
            else describePeople(detail, out);
          } else if (command.kind === "people-trust") {
            await machine.settings({ trustedPeople: command.on });
            out(command.on ? "You can now name people to trust here. Someone trusted can run agents, which reach everything this computer's account can."
              : "Nobody is trusted here now. Their running agents end.");
          } else if (command.kind === "projects-create") {
            out(`Created project ${await machine.addProject(command.name)}.`);
          } else {
            const before = (await machine.detail()).people.find(person => person.accountId === command.accountId);
            if (command.kind === "people-remove") {
              if (!before) throw new EnrollmentError("That person does not use this computer.");
              await machine.removePerson(command.accountId);
              out(`${before.name} can no longer use this computer. What they were running ends.`);
            } else {
              await machine.setPerson(command.accountId, command.person);
              const now = (await machine.detail()).people.find(person => person.accountId === command.accountId), name = now?.name ?? before?.name ?? "They";
              out(`${name} may now use ${plural(command.person.projects.length, "project")} here${levelWord(command.person) && `, ${levelWord(command.person)}`}${command.person.fullTerminal ? ", with a full terminal on devices this host allows it for" : ""}.`);
              if (now?.devices === 0) out("A device removed here before must be paired again.");
            }
            if (before && !before.trusted && (command.kind === "people-remove" || command.person.trusted)) warnOf(before.name, could, out);
          }
        });
      }
    }
  } catch (error) {
    if (error instanceof EnrollmentError || error instanceof HostUpdatingError || error instanceof HostProfileBusyError) {
      err(error instanceof HostProfileBusyError ? STOP_FIRST : error.message);
      return 1;
    }
    return error instanceof Refused ? failed(error, err, error.message) : failed(error, err, "That did not finish. Check the profile and your connection, then try again.");
  }
}
