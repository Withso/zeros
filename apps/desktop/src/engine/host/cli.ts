import { installedDevProfile } from "../../../shared/installed-dev-profile";
import type { PersonalProjectChoice } from "./personal-projects";
import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import { existsSync } from "node:fs";
import path from "node:path";
import { RemoteCapabilitySchema, type RemoteCapability, type RemoteGrant, type RemotePreparation } from "@zeros/protocol/remote-host";
import { REMOTE_READ_SCOPE_NOTICE } from "@zeros/protocol/remote-pairing";
import { callHostAdmin, describeHost, HostAdminChannel, HostNotRunningError, type HostAdminResult, type HostStatus } from "./admin-channel";
import { hostApprovalCode, OWN_WORKSPACES_NOTICE } from "./approval-args";
import type { PairingView } from "./pairing";
import { onlyHostHere } from "./computer-here";
import { HostControllers, type ListedController } from "./controllers";
import { askFullTerminal } from "./full-terminal";
import { deviceKeyFingerprint } from "./device-key-fingerprint";
import { ensureHostIdentity } from "./host-db";
import { assertHostProfilePathsSafe, canonicalHostPath, hostLedgerMarkerFile, hostProfileLayout } from "./profile";
import { HostProfileBusyError } from "./profile-lock";
import { HostRepositories, type RepositoryState } from "./repositories";
import { holdPower, type PowerAssertion } from "../power-assertion";
import { HOST_SERVICES, hostServeSteps, serveHost } from "./serve";
import { MachineRemovedError } from "./named-room";
import { SERVICE_EXIT } from "./service-exit";
import { openHostProfile } from "./start";
import { DesktopAttachment } from "./desktop-attachment";
import { registerDirectHost } from "./direct-registration";

declare const __ZEROS_HOST_PACKAGE__: boolean;

export interface HostCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface HostCliDeps {
  platform?: NodeJS.Platform;
  launch?: Pick<Parameters<typeof hostServeSteps>[0], "expectRoot" | "deviceAdmission" | "createPort" | "directory" | "handovers" | "mayAdmit">;
  io?: HostCliIo;
  /** Resolves when a foreground host should stop; by default SIGINT or SIGTERM. */
  untilStopped?: () => Promise<void>;
  /** Resolves once this computer's owner removed it, which ends the host for good. */
  removed?: Promise<void>;
  /** Told once the host serves and its admin channel listens. */
  onReady?: (status: HostStatus) => void;
  /** Asks the owner one question at the terminal; `pairing review` needs it. Resolves to the typed line. */
  prompt?: (question: string) => Promise<string>;
  /** The exit code when another process holds the profile; an unattended start retries later. */
  busyExit?: number;
  /** The folder of the one computer here. */
  here?: () => string | null;
}

const USAGE = `Usage:
  zeros host start --profile <dir>
  zeros host stop --profile <dir>
  zeros host status --profile <dir> [--json]
  zeros host devices [--json] --profile <dir>
  zeros host grants list --profile <dir> [--json]
  zeros host devices projects <controller-id> [--all-personal [--grant <capability,...>] | --selected] --profile <dir>
  zeros host grants revoke <controller-id> --profile <dir>
  zeros host grants (full-terminal | untracked-files) (allow | withdraw | show) <controller-id> --profile <dir>
  zeros host pair <comparison-code> --profile <dir> [--own-workspaces]
  zeros host pairing review --profile <dir>
  zeros host repositories list --profile <dir> [--json]
  zeros host repositories approve <repository-id> <folder> [owner/name] --profile <dir>
  zeros host repositories github <repository-id> <owner/name> --profile <dir>
  zeros host repositories retire <repository-id> --profile <dir>
  zeros host clone-key (set <file> | show | clear) --profile <dir>
  zeros host preparation show --profile <dir> [--json]
  zeros host preparation folder (<folder> | --none) --profile <dir>
  zeros host preparation allow <controller-id> --source <address>... --grant <capability,...> --profile <dir>
  zeros host preparation withdraw <controller-id> --profile <dir>`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const HOST_CLI_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, notRunning: 3 });

type Command =
  | { kind: "help" }
  | { kind: "start"; profile: string }
  | { kind: "stop"; profile: string }
  | { kind: "status"; profile: string; json: boolean }
  | { kind: "grants-list"; profile: string; json: boolean }
  | { kind: "device-projects"; profile: string; controllerId: string; mode: "show" | "all" | "selected"; capabilities?: RemoteCapability[] }
  | { kind: "grants-revoke"; profile: string; controllerId: string }
  | { kind: "grants-consent"; profile: string; controllerId: string; consent: "untracked-files" | "full-terminal"; action: "allow" | "withdraw" | "show" }
  | { kind: "pairing-review"; profile: string }
  | { kind: "repositories-list"; profile: string; json: boolean }
  | { kind: "repositories-approve"; profile: string; repositoryId: string; root: string; github?: string }
  | { kind: "repositories-github"; profile: string; repositoryId: string; project: string }
  | { kind: "repositories-retire"; profile: string; repositoryId: string }
  | { kind: "clone-key"; profile: string; file?: string | null }
  | { kind: "preparation-show"; profile: string; json: boolean }
  | { kind: "preparation-folder"; profile: string; folder: string | null }
  | { kind: "preparation-allow"; profile: string; controllerId: string; preparation: RemotePreparation }
  | { kind: "preparation-withdraw"; profile: string; controllerId: string };

const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

class UsageError extends Error {}

/** The `zeros host` grammar only: no flag of another command is accepted here. */
export function parseHostArgs(args: readonly string[]): Command {
  const positional: string[] = [];
  let profile: string | undefined;
  let json = false;
  let none = false;
  let projects: "all" | "selected" | undefined;
  let grant: string | undefined;
  const sources: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--profile") {
      if (profile !== undefined) throw new UsageError("--profile is given twice.");
      const value = args[index + 1];
      if (!value || value.startsWith("-")) throw new UsageError("--profile needs a folder.");
      profile = value;
      index += 1;
    } else if (arg === "--source" || (arg === "--grant" && grant === undefined)) {
      const value = args[index + 1];
      if (!value || value.startsWith("-")) throw new UsageError(`${arg} needs a value.`);
      if (arg === "--source") sources.push(value);
      else grant = value;
      index += 1;
    } else if (!projects && (arg === "--all-personal" || arg === "--selected")) {
      projects = arg === "--selected" ? "selected" : "all";
    } else if (arg === "--none" && !none) {
      none = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new UsageError(`Unknown option ${arg}.`);
    } else {
      positional.push(arg);
    }
  }
  const [verb, sub, target, ...rest] = positional;
  if (!verb || verb === "help") return { kind: "help" };
  const needProfile = () => {
    if (profile === undefined) throw new UsageError("--profile is required.");
    return path.resolve(profile);
  };
  if (projects || (verb === "devices" && sub === "projects")) {
    if (verb !== "devices" || sub !== "projects" || !target || !UUID.test(target) || rest.length || json || none || sources.length ||
        (grant !== undefined && projects !== "all")) throw new UsageError("Choose one paired controller and one project setting.");
    const capabilities = grant === undefined ? undefined : parseCapabilities(grant);
    if (capabilities === null || capabilities?.length === 0) throw new UsageError("Choose one or more valid capabilities.");
    return { kind: "device-projects", profile: needProfile(), controllerId: target, mode: projects ?? "show", capabilities };
  }
  if (verb === "clone-key" && !json && !none && !sources.length && !grant && !rest.length) {
    if (sub === "set" && target) return { kind: "clone-key", profile: needProfile(), file: path.resolve(target) };
    if (!target && (sub === "show" || sub === "clear"))
      return { kind: "clone-key", profile: needProfile(), ...(sub === "clear" && { file: null }) };
  }
  if (verb === "preparation" && (json ? sub === "show" : true)) {
    const plain = !sources.length && grant === undefined;
    if (sub === "show" && !target && plain && !none) return { kind: "preparation-show", profile: needProfile(), json };
    if (sub === "folder" && plain && rest.length === 0 && none !== (target !== undefined))
      return { kind: "preparation-folder", profile: needProfile(), folder: none ? null : path.resolve(target!) };
    if ((sub === "allow" || sub === "withdraw") && target && rest.length === 0 && !none) {
      if (!UUID.test(target)) throw new UsageError("A controller id is a lowercase UUID.");
      if (sub === "withdraw" && plain) return { kind: "preparation-withdraw", profile: needProfile(), controllerId: target };
      const capabilities = grant === undefined ? null : parseCapabilities(grant);
      if (sub === "allow" && sources.length && capabilities?.length)
        return { kind: "preparation-allow", profile: needProfile(), controllerId: target, preparation: { sources, capabilities } };
    }
  }
  if (sources.length || grant !== undefined || none) throw new UsageError("--source, --grant and --none belong to zeros host preparation.");
  if (verb === "start" && positional.length === 1 && !json) return { kind: "start", profile: needProfile() };
  if (verb === "stop" && positional.length === 1 && !json) return { kind: "stop", profile: needProfile() };
  if (verb === "status" && positional.length === 1) return { kind: "status", profile: needProfile(), json };
  if (verb === "grants" && sub === "list" && positional.length === 2) return { kind: "grants-list", profile: needProfile(), json };
  if (verb === "grants" && sub === "revoke" && target && rest.length === 0 && !json) {
    if (!UUID.test(target)) throw new UsageError("A controller id is a lowercase UUID.");
    return { kind: "grants-revoke", profile: needProfile(), controllerId: target };
  }
  if (verb === "grants" && (sub === "full-terminal" || sub === "untracked-files") && (target === "allow" || target === "withdraw" || target === "show") && rest.length === 1 && !json) {
    if (!UUID.test(rest[0]!)) throw new UsageError("A controller id is a lowercase UUID.");
    return { kind: "grants-consent", profile: needProfile(), controllerId: rest[0]!, consent: sub, action: target };
  }
  if (verb === "pairing" && sub === "review" && positional.length === 2 && !json) return { kind: "pairing-review", profile: needProfile() };
  if (verb === "repositories" && sub === "list" && positional.length === 2) return { kind: "repositories-list", profile: needProfile(), json };
  if (verb === "repositories" && (sub === "approve" || sub === "github" || sub === "retire") && target && !json) {
    if (!REPOSITORY_ID.test(target)) throw new UsageError("A repository id is 1 to 256 letters, digits, dots, dashes or underscores.");
    if (sub === "retire" && rest.length === 0) return { kind: "repositories-retire", profile: needProfile(), repositoryId: target };
    const project = sub === "github" ? rest[0] : rest[1];
    if (project !== undefined && !RemoteGithubProjectSchema.safeParse(project).success) throw new UsageError("Use a GitHub repository name like owner/name.");
    if (sub === "github" && rest.length === 1 && project) return { kind: "repositories-github", profile: needProfile(), repositoryId: target, project };
    if (sub === "approve" && (rest.length === 1 || rest.length === 2))
      return { kind: "repositories-approve", profile: needProfile(), repositoryId: target, root: path.resolve(rest[0]), ...(project && { github: project }) };
  }
  throw new UsageError(`Unknown command: zeros host ${positional.join(" ")}`);
}

const consoleIo: HostCliIo = {
  out: line => console.log(line),
  err: line => console.error(line),
};

const DEVICE_USAGE = `Usage:
  zeros host pair <comparison-code> --profile <dir> [--own-workspaces]   (also: zeros connect <comparison-code> --profile <dir> [--own-workspaces])
  zeros connect zc-<code> --preview <slot>/<lease> [--name <name>]
  zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <new-absolute-folder> [--once]
  zeros disconnect --cloud <workspace-id> --preview <slot>/<lease>
  zeros devices [--json] --profile <dir>
  zeros disconnect <controller-id> --profile <dir>`;

/** The comparison code only selects a pending signed request. It never
 * substitutes for the owner's interactive grant or a device signature. */
export async function runDeviceCli(args: readonly string[], deps: HostCliDeps = {}): Promise<number> {
  const io = deps.io ?? consoleIo;
  const [command, ...rest] = args;
  if (rest.length === 1 && rest[0] === "--help") {
    io.out(DEVICE_USAGE);
    return HOST_CLI_EXIT.ok;
  }
  const index = rest.indexOf("--profile");
  const profile = rest[index + 1];
  if (index >= 0 && profile && !profile.startsWith("-") && !profile.includes("\0")) {
    rest.splice(index, 2);
    const root = path.resolve(profile);
    try {
      const code = hostApprovalCode(args);
      if (code) {
        return await pairingReview(root, io, deps.prompt ?? (process.stdin.isTTY ? terminalPrompt : undefined),
          normalizeCode(code), rest.includes("--own-workspaces"));
      }
      if (command === "devices" && (!rest.length || (rest.length === 1 && rest[0] === "--json")))
        return await grantsList(root, rest.length === 1, io, true);
      if (command === "disconnect" && rest.length === 1 && UUID.test(rest[0]!))
        return await grantsRevoke(root, rest[0]!, io);
    } catch {
      io.err("Device operation failed. Check the host status and grants before retrying.");
      return HOST_CLI_EXIT.failed;
    }
  }
  io.err(DEVICE_USAGE);
  return HOST_CLI_EXIT.usage;
}

export async function runHostCli(args: readonly string[], deps: HostCliDeps = {}): Promise<number> {
  const io = deps.io ?? consoleIo;
  if (args[0] === "invite" && installedDevProfile()) {
    const { inviteMachine } = await import("./machine-invite");
    return inviteMachine(args.slice(1), { out: line => io.out(line), err: line => io.err(line), prompt: deps.prompt });
  }
  // These two only read.
  if ((args[0] === "status" || args[0] === "devices") && args.slice(1).every(arg => arg === "--json")) {
    const root = (deps.here ?? onlyHostHere)();
    if (root) args = [...args, "--profile", root];
  }
  // Approving a device's pairing with its comparison code; `zeros connect <code> --profile` is the older name.
  if (args[0] === "devices" && args[1] !== "projects") return runDeviceCli(args, deps);
  if (args[0] === "pair") return runDeviceCli(["connect", ...args.slice(1)], deps);
  let command: Command;
  try {
    command = parseHostArgs(args);
  } catch (error) {
    io.err(error instanceof UsageError ? `${error.message}\n${USAGE}` : USAGE);
    return HOST_CLI_EXIT.usage;
  }
  try {
    switch (command.kind) {
      case "help":
        io.out(USAGE);
        return HOST_CLI_EXIT.ok;
      case "start":
        return await start(command.profile, io, deps);
      case "stop": {
        const layout = checkedLayout(command.profile);
        const result = await callHostAdmin(layout.root, { op: "stop" }).catch(error => {
          if (error instanceof HostNotRunningError) return null;
          throw error;
        });
        if (!result) {
          io.out("No host is running.");
          return HOST_CLI_EXIT.notRunning;
        }
        if (!result.ok || !("stopping" in result)) throw new Error("Could not request shutdown.");
        io.out("Shutdown requested. The host will drain pending work before releasing the profile.");
        return HOST_CLI_EXIT.ok;
      }
      case "status":
        return await status(command.profile, command.json, io);
      case "device-projects":
        return await deviceProjects(command, io, deps.prompt ?? (process.stdin.isTTY ? terminalPrompt : undefined));
      case "grants-list":
        return await grantsList(command.profile, command.json, io);
      case "grants-consent":
        return await consentCommand(command, io, deps.prompt ?? terminalPrompt, deps.platform ?? process.platform);
      case "grants-revoke":
        return await grantsRevoke(command.profile, command.controllerId, io);
      case "pairing-review":
        return await pairingReview(command.profile, io, deps.prompt ?? (process.stdin.isTTY ? terminalPrompt : undefined));
      case "repositories-list":
        return await repositoriesList(command.profile, command.json, io);
      case "repositories-approve":
        return await repositoriesApprove(command.profile, command.repositoryId, command.root, io, command.github);
      case "repositories-github":
        return await repositoriesGithub(command.profile, command.repositoryId, command.project, io);
      case "repositories-retire":
        return await repositoriesRetire(command.profile, command.repositoryId, io);
      case "clone-key": {
        const result = await withRepositories(command.profile,
          dir => callHostAdmin(dir, { op: "clone-key", file: command.file }), repositories => repositories.preparations.cloneKey(command.file));
        if ("online" in result && (!result.online.ok || !("cloneKeySet" in result.online)))
          throw new Error(!result.online.ok && result.online.message || "This host cannot manage a clone key.");
        const selected = "offline" in result ? result.offline : "cloneKeySet" in result.online && result.online.cloneKeySet;
        io.out(selected ? "An SSH clone key is selected." : "No SSH clone key is selected.");
        return HOST_CLI_EXIT.ok;
      }
      case "preparation-show":
        return await preparationShow(command.profile, command.json, io);
      case "preparation-folder":
        return await preparationFolder(command.profile, command.folder, io);
      case "preparation-allow":
        return await preparationChange(command.profile, command.controllerId, command.preparation, io);
      case "preparation-withdraw":
        return await preparationChange(command.profile, command.controllerId, null, io);
    }
  } catch (error) {
    if (error instanceof MachineRemovedError) {
      io.err(error.message);
      return SERVICE_EXIT.ended;
    }
    io.err(error instanceof HostProfileBusyError
      ? "This host profile is in use by another host process that is starting or stopping. Try again in a moment."
      : `zeros host: ${error instanceof Error ? error.message : "failed"}`);
    return error instanceof HostProfileBusyError ? deps.busyExit ?? HOST_CLI_EXIT.failed : HOST_CLI_EXIT.failed;
  }
}

/** Serves in the foreground until stopped. Controllers are admitted only once recovery finished. */
async function start(profile: string, io: HostCliIo, deps: HostCliDeps): Promise<number> {
  // A direct host listens on Unix sockets with owner-only modes; Windows serves only as a Relay host.
  if (process.platform === "win32") {
    io.err("Direct SSH hosting requires macOS or Linux.");
    return HOST_CLI_EXIT.failed;
  }
  const running = await serveHost(hostServeSteps({
    ...deps.launch,
    root: profile,
    diagnostic: entry => io.err(JSON.stringify({ type: "host-diagnostic", ...entry })),
  }));
  const startedAt = Date.now();
  const { admin } = running.services;
  let channel: HostAdminChannel | null = null;
  const statusNow = (): HostStatus => describeHost({
    admin, profile: running.profile, startedAt, services: HOST_SERVICES,
    controllerSocket: running.services.transport.socketPath ?? null, adminSocket: channel?.socketPath ?? null,
  });
  let requestStop!: () => void;
  const stopped = new Promise<void>(resolve => { requestStop = resolve; });
  const admitting = new HostAdminChannel({
    prepareUpdate: () => running.services.transport.prepareUpdate(() => running.services.adapter.idleForUpdate()),
    leftRunning: () => running.services.adapter.leftRunning(),
    requestStop,
    profileRoot: running.profile.layout.root, runtimeDir: running.profile.layout.runtimeDir, admin, status: statusNow,
  });
  let unregister: (() => void) | undefined;
  let power: PowerAssertion | undefined;
  let removed = false;
  void deps.removed?.then(() => { removed = true; requestStop(); });
  try {
    try {
      await admitting.start();
      channel = admitting;
      power = holdPower(io.err);
      const ready = statusNow();
      if (typeof __ZEROS_HOST_PACKAGE__ !== "undefined" && __ZEROS_HOST_PACKAGE__ && deps.launch?.deviceAdmission) {
        try { unregister = registerDirectHost(ready.profileRoot, ready.profileId); }
        catch { io.err("Local desktop discovery unavailable. The host can still accept direct connections."); }
      }
      io.out(`Zeros host is running for ${ready.profileRoot} (host ${ready.hostId}). Press Ctrl-C to stop.`);
      if (!deps.untilStopped) {
        process.once("SIGTERM", requestStop);
        process.once("SIGINT", requestStop);
      }
      try {
        deps.onReady?.(ready);
        await (deps.untilStopped ? Promise.race([stopped, deps.untilStopped()]) : stopped);
      } finally {
        process.off("SIGTERM", requestStop);
        process.off("SIGINT", requestStop);
      }
    } finally {
      power?.release();
      try { unregister?.(); } catch { io.err("Could not remove the local desktop registration."); }
      // Admin first, then controllers. A failure closing the admin channel
      // must never skip draining controllers and releasing the profile, so
      // the host is stopped in its own finally; its own close failure still
      // surfaces.
      await admitting.stop();
    }
  } finally {
    await running.stop();
  }
  if (removed) throw new MachineRemovedError();
  io.out("Zeros host stopped.");
  return HOST_CLI_EXIT.ok;
}

/** The profile as the host resolves it, with its paths checked before any admin socket is touched. */
function checkedLayout(profile: string) {
  const layout = hostProfileLayout(canonicalHostPath(profile));
  assertHostProfilePathsSafe(layout);
  return layout;
}

async function status(profile: string, json: boolean, io: HostCliIo): Promise<number> {
  const layout = checkedLayout(profile);
  let result: HostAdminResult;
  try {
    result = await callHostAdmin(layout.root, { op: "status" });
  } catch (error) {
    if (!(error instanceof HostNotRunningError)) throw error;
    io.out(json ? JSON.stringify({ running: false }) : `No host is running for ${profile}.`);
    return HOST_CLI_EXIT.notRunning;
  }
  if (!result.ok || !("status" in result)) throw new Error("The host could not report its status.");
  const s = result.status;
  io.out(json ? JSON.stringify({ running: true, ...s }) : s.updating ? [
    `Running for ${s.profileRoot} (pid ${s.pid})`,
    "Zeros is being updated. No device can use this computer until that is finished.",
  ].join("\n") : [
    `Running for ${s.profileRoot} (pid ${s.pid})`,
    `Host ${s.hostId}, profile ${s.profileId}, boot ${s.bootId}`,
    `Controllers: ${s.controllers.active} active, ${s.controllers.expired} expired, ${s.controllers.revoked} revoked`,
    `Repositories: ${s.repositories.approved} approved, ${s.repositories.retired} retired`,
    `Listening only on ${[s.controllerSocket, s.adminSocket].filter(Boolean).join(" and ") || "no socket"}`,
  ].join("\n"));
  return HOST_CLI_EXIT.ok;
}

/**
 * Grant changes reach a running host through its admin channel, which closes
 * the controller's sessions at once. With no host running they are written to
 * the profile directly, under its lock, and apply from the next start; no
 * network is involved either way.
 */
async function withGrants<T>(
  profile: string,
  online: (profileRoot: string) => Promise<HostAdminResult>,
  offline: (controllers: HostControllers) => T,
): Promise<{ online: HostAdminResult } | { offline: T }> {
  const layout = checkedLayout(profile);
  try {
    return { online: await online(layout.root) };
  } catch (error) {
    if (!(error instanceof HostNotRunningError)) throw error;
  }
  if (!existsSync(hostLedgerMarkerFile(layout))) throw new Error(`There is no host profile at ${profile}.`);
  const opened = openHostProfile({ root: layout.root });
  try {
    const identity = ensureHostIdentity(opened.hostDb);
    const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
    const controllers: HostControllers = new HostControllers(opened.hostDb, identity, {
      repositoryActive: id => repositories.isActive(id), derived: id => attachment.derived(id), retired: id => repositories.isRetired(id),
    });
    const attachment = new DesktopAttachment({ root: opened.layout.root, controllers, repositories, pairings: null });
    return { offline: offline(controllers) };
  } finally {
    opened.release();
  }
}

const describePreparation = ({ sources, capabilities }: RemotePreparation) =>
  `may bring repositories from ${sources.join(", ")} (${capabilities.join(", ")})`;

function describeGrant(grant: ListedController): string {
  const repositories = Object.entries(grant.repositories)
    .map(([id, caps]) => `${id} (${caps.join(", ")}${grant.prepared?.includes(id) ? "; brought by this device" : ""})`).join("; ");
  const personal = grant.allPersonalProjects ? `all personal projects, now and later (${grant.allPersonalProjects.join(", ")})` : "";
  const projects = grant.organizationProjects ? "follows organization projects" : personal;
  const access = [projects, repositories, grant.preparation ? describePreparation(grant.preparation) : ""].filter(Boolean).join("  ");
  const state = grant.revokedAt !== undefined ? `revoked ${new Date(grant.revokedAt).toISOString()}`
    : grant.expiresAt !== undefined ? `expires ${new Date(grant.expiresAt).toISOString()}` : "no expiry";
  const scope = `${grant.ownWorkspaces ? "  own workspaces only" : ""}${grant.fullTerminal ? "  full terminal" : ""}${grant.untrackedFiles ? "  untracked files" : ""}`;
  const wanted = grant.wanted ? `  last requested: ${grant.wanted}` : "";
  return `${grant.controllerId}  epoch ${grant.epoch}  ${state}${scope}${wanted}  ${access}`;
}

async function deviceProjects(command: Extract<Command, { kind: "device-projects" }>, io: HostCliIo, prompt?: HostCliDeps["prompt"]) {
  const { profile, controllerId, mode } = command;
  const ask = async (choice?: PersonalProjectChoice) => {
    const outcome = await withGrants(profile, dir => callHostAdmin(dir, { op: "devices.projects", controllerId, choice }),
      controllers => controllers.personalProjects(controllerId, choice));
    if ("offline" in outcome) return outcome.offline;
    const reply = outcome.online;
    if (!reply.ok || !("projects" in reply)) throw new Error(!reply.ok && reply.message || "This host cannot change personal projects.");
    return reply.projects;
  };
  if (mode === "selected") {
    await ask(null);
    io.out("Only separately granted repositories remain available. Work that depended on this setting stops.");
    return HOST_CLI_EXIT.ok;
  }
  const view = await ask();
  io.out(`Device ${controllerId}: ${view.capabilities ? "all personal projects (" + view.capabilities.join(", ") + ")" : "selected projects"}.`);
  io.out(`Separate grants stay unchanged: ${view.selected.join(", ") || "none"}.`);
  if (view.capabilities || mode === "all") {
    io.out(view.covered.length ? `This adds ${view.covered.join(", ")}.` : "No additional repositories are approved yet.");
    io.out("This includes repositories you approve later on this personal computer.");
    io.out(view.ownWorkspaces ? OWN_WORKSPACES_NOTICE : REMOTE_READ_SCOPE_NOTICE);
  }
  if (mode === "show") return HOST_CLI_EXIT.ok;
  if (!prompt) throw new Error("Use an interactive terminal to confirm access to personal projects.");
  const capabilities = command.capabilities ?? parseCapabilities(await prompt(`Choose permissions (${RemoteCapabilitySchema.options.join(", ")}): `));
  if (!capabilities?.length) throw new Error("Choose one or more valid capabilities.");
  const answer = await prompt(`Allow ${capabilities.join(", ")} on all these projects, now and later? Type yes to approve: `);
  if (answer.trim() !== "yes") throw new Error("Access unchanged.");
  await ask({ capabilities, preview: view.preview });
  io.out("Allowed all personal projects on this device.");
  return HOST_CLI_EXIT.ok;
}

async function listedGrants(profile: string) {
  const outcome = await withGrants(profile, dir => callHostAdmin(dir, { op: "grants.list" }), controllers => controllers.list(true));
  let grants: ListedController[];
  if ("offline" in outcome) grants = outcome.offline;
  else if (outcome.online.ok && "grants" in outcome.online) grants = outcome.online.grants;
  else throw new Error("The host could not list its grants.");
  return grants;
}

async function grantsList(profile: string, json: boolean, io: HostCliIo, devicesOnly = false): Promise<number> {
  let grants = await listedGrants(profile);
  if (devicesOnly) grants = grants.filter(grant => grant.revokedAt === undefined);
  if (json) io.out(JSON.stringify({ grants }));
  else io.out(grants.length ? grants.map(describeGrant).join("\n") : "No controllers have been admitted to this host.");
  return HOST_CLI_EXIT.ok;
}

async function consentCommand(command: Extract<Command, { kind: "grants-consent" }>, io: HostCliIo, ask: NonNullable<HostCliDeps["prompt"]>, platform: NodeJS.Platform) {
  const { profile, controllerId, consent, action } = command;
  const full = consent === "full-terminal", allowed = action === "allow";
  const grant = (await listedGrants(profile)).find(row => row.controllerId === controllerId && row.revokedAt === undefined);
  if (!grant?.deviceName) throw new Error("Choose a paired device.");
  if (action === "show") {
    io.out(`${consent}: ${(full ? grant.fullTerminal : grant.untrackedFiles) ? "allowed" : "not allowed"}`);
    return HOST_CLI_EXIT.ok;
  }
  const capabilities = [...Object.values(grant.repositories).flat(), ...grant.preparation?.capabilities ?? [], ...grant.allPersonalProjects ?? []];
  if (allowed && full && !capabilities.includes("terminal")) throw new Error("This device has no terminal access.");
  const { hostId, profileId, epoch } = grant;
  const change = async () => {
    const outcome = await withGrants(profile, dir => callHostAdmin(dir, {
      op: full ? "grants.full-terminal" : "grants.untracked-files", controllerId, allowed, expect: { hostId, profileId, epoch },
    }), controllers => {
      const current = controllers.record(controllerId);
      if (current?.hostId !== hostId || current.profileId !== profileId || current.epoch !== epoch) throw new Error("The device changed. Try again.");
      if (full) controllers.setFullTerminal(controllerId, allowed);
      else controllers.setUntrackedFiles(controllerId, allowed);
    });
    if ("online" in outcome && !outcome.online.ok) throw new Error(outcome.online.message ?? "The host refused the change.");
    return true;
  };
  if (allowed && platform === "darwin") {
    const answer = await withGrants(profile, dir => callHostAdmin(dir, { op: "grants.ask", controllerId, epoch, consent }, 95_000), () => null);
    if ("online" in answer) {
      const reply = answer.online;
      if (!reply.ok || !("decision" in reply) || reply.decision === "deny") {
        io.out("Access unchanged.");
        return HOST_CLI_EXIT.failed;
      }
      if (reply.decision === "allow") {
        await change();
        io.out(`${consent}: allowed`);
        return HOST_CLI_EXIT.ok;
      }
    }
  }
  if (allowed && full) {
    return await askFullTerminal({ device: grant.deviceName, capabilities, enrolled: true, ask, allow: change, out: io.out })
      ? HOST_CLI_EXIT.ok : HOST_CLI_EXIT.failed;
  }
  if (allowed) {
    io.out("Show untracked files?");
    io.out("Paired devices see only files Git tracks. Untracked files can hold passwords and keys, such as .env.");
    if ((await ask(`Type yes to show them to "${grant.deviceName}", or press Enter to keep them hidden: `)).trim() !== "yes") {
      io.out("Kept hidden.");
      return HOST_CLI_EXIT.failed;
    }
  }
  await change();
  io.out(`${consent}: ${allowed ? "allowed" : "not allowed"}`);
  return HOST_CLI_EXIT.ok;
}

async function grantsRevoke(profile: string, controllerId: string, io: HostCliIo): Promise<number> {
  const outcome = await withGrants(profile,
    dir => callHostAdmin(dir, { op: "grants.revoke", controllerId }),
    controllers => controllers.revoke(controllerId) ?? null);
  const grant = "offline" in outcome ? outcome.offline
    : outcome.online.ok && "grant" in outcome.online ? outcome.online.grant : null;
  if (!grant) {
    io.err(`No controller ${controllerId} was admitted to this host.`);
    return HOST_CLI_EXIT.failed;
  }
  io.out(`Revoked ${controllerId} (epoch ${grant.epoch}).`);
  return HOST_CLI_EXIT.ok;
}

// ── Pairing review ──────────────────────────────────────

/** One line from the owner's terminal. Only used when stdin is a TTY. */
async function terminalPrompt(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** Crockford base32 as people type it: case-insensitive, with the usual look-alikes folded. */
export function normalizeCode(typed: string): string {
  return typed.trim().toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

function parseCapabilities(typed: string): RemoteCapability[] | null {
  const words = typed.split(/[\s,]+/).filter(Boolean);
  const parsed = words.map(word => RemoteCapabilitySchema.safeParse(word));
  if (parsed.some(result => !result.success)) return null;
  return [...new Set(parsed.map(result => result.data as RemoteCapability))];
}

/**
 * The owner reviews the waiting pairing at the host's own terminal. Nothing
 * is preselected: the owner types the code the controller shows (the host
 * never prints it), then chooses capabilities repository by repository, each
 * starting empty. An empty or wrong code, an unknown capability, no
 * repository chosen, or anything but "yes" at the end refuses the pairing.
 */
async function pairingReview(profile: string, io: HostCliIo, prompt: HostCliDeps["prompt"], suppliedCode?: string, ownWorkspaces = false): Promise<number> {
  if (!prompt) {
    io.err("Pairing review needs an interactive terminal.");
    return HOST_CLI_EXIT.usage;
  }
  const layout = checkedLayout(profile);
  let listed: HostAdminResult;
  try {
    listed = await callHostAdmin(layout.root, { op: "pairing.pending" });
  } catch (error) {
    if (!(error instanceof HostNotRunningError)) throw error;
    io.out(`No host is running for ${profile}, so no pairing can be waiting.`);
    return HOST_CLI_EXIT.notRunning;
  }
  if (!listed.ok || !("pairings" in listed)) throw new Error("The host could not list pairing requests.");
  const pairing: PairingView | undefined = listed.pairings[0];
  if (!pairing) {
    io.out("No pairing request is waiting.");
    return suppliedCode ? HOST_CLI_EXIT.failed : HOST_CLI_EXIT.ok;
  }
  if (pairing.state !== "confirmed") {
    io.out(`"${pairing.controllerName}" asked to pair and has not confirmed on its screen yet. Run this again once it has.`);
    return suppliedCode ? HOST_CLI_EXIT.failed : HOST_CLI_EXIT.ok;
  }
  // Reports only what the host confirmed: a refusal it recorded, a pairing that
  // had already ended some other way, or that the outcome is unknown.
  const refuse = async (why: string) => {
    let result: HostAdminResult;
    try {
      result = await callHostAdmin(layout.root, { op: "pairing.refuse", pairingId: pairing.pairingId });
    } catch (error) {
      io.err(`Could not confirm that the pairing was refused (${(error as Error).message}). ` +
        "It may still be waiting; it ends on its own at its deadline. Check with `zeros host pairing review` and `zeros host grants list`.");
      return HOST_CLI_EXIT.failed;
    }
    if (result.ok && "refused" in result) {
      io.err(`Pairing refused: ${why}`);
      return HOST_CLI_EXIT.failed;
    }
    io.err("Nothing was refused: the pairing had already ended (approved, cancelled or expired). " +
      "Check `zeros host grants list` to see whether it was approved.");
    return HOST_CLI_EXIT.failed;
  };
  io.out([
    `Pairing request from "${pairing.controllerName}"`,
    `  Controller device key  ${deviceKeyFingerprint(pairing.controllerKey)}`,
    `  This host's device key ${deviceKeyFingerprint(pairing.hostKey)}`,
    `  Expires                ${new Date(pairing.expiresAt).toISOString()}`,
  ].join("\n"));
  const code = suppliedCode ?? normalizeCode(await prompt("Type the 6-character code shown on the controller (Enter to refuse): "));
  if (!code) return refuse("no code was entered.");
  if (code !== pairing.comparisonCode) return refuse("the code does not match. Someone else may be in the middle of this connection.");

  const reposResult = await callHostAdmin(layout.root, { op: "repositories.list" });
  if (!reposResult.ok || !("repositories" in reposResult)) throw new Error("The host could not list its repositories.");
  // Only repositories usable now: a grant naming any other is refused.
  const active = reposResult.repositories.filter(row => !row.retired && row.state === "approved");
  // Offered only once the owner chose where such repositories go.
  const chosen = await callHostAdmin(layout.root, { op: "preparation.show" });
  const preparing = chosen.ok && "preparation" in chosen && chosen.preparation.usable;
  if (!active.length && !preparing)
    return refuse("this host has no approved repositories. Approve one with `zeros host repositories approve`, " +
      "or let the device bring its own: choose where they go with `zeros host preparation folder`.");
  io.out(`Capabilities: ${RemoteCapabilitySchema.options.join(", ")}. Each is separate; none is implied by another.`);
  io.out(ownWorkspaces ? OWN_WORKSPACES_NOTICE : REMOTE_READ_SCOPE_NOTICE);
  const status = await callHostAdmin(layout.root, { op: "enrollment.show" });
  if (!status.ok || !("enrollment" in status)) return refuse("this host could not confirm its enrollment.");
  const missingAgentGrants = (caps: readonly string[]) => status.enrollment !== null &&
    caps.includes("run-agent") && (!caps.includes("edit") || !caps.includes("terminal"));
  const repositories: RemoteGrant["repositories"] = {};
  for (const row of active) {
    const typed = await prompt(`Capabilities for ${row.repositoryId} (Enter for none): `);
    const capabilities = parseCapabilities(typed);
    if (!capabilities) return refuse(`"${typed.trim()}" is not a list of capabilities.`);
    if (capabilities.includes("run-agent") && !capabilities.includes("read"))
      return refuse(`run-agent on ${row.repositoryId} needs read on the same repository. Choose both, or neither.`);
    if (missingAgentGrants(capabilities))
      return refuse(`run-agent on ${row.repositoryId} also needs edit and terminal on this enrolled host.`);
    if (capabilities.length) repositories[row.repositoryId] = capabilities;
  }
  let preparation: RemotePreparation | undefined;
  if (preparing) {
    const sources = (await prompt("Addresses it may bring repositories from, separated by spaces (Enter for none): ")).split(/\s+/).filter(Boolean);
    if (sources.length) {
      const typed = await prompt("Capabilities in the repositories it brings (Enter for none): ");
      const capabilities = parseCapabilities(typed);
      if (!capabilities) return refuse(`"${typed.trim()}" is not a list of capabilities.`);
      if (!capabilities.includes("create-workspace")) return refuse("bringing repositories needs create-workspace among the capabilities it gives.");
      if (missingAgentGrants(capabilities)) return refuse("run-agent also needs edit and terminal on this enrolled host.");
      preparation = { sources, capabilities };
    }
  }
  if (!Object.keys(repositories).length && !preparation) return refuse("no repository was chosen.");
  const summary = [
    ...Object.entries(repositories).map(([id, caps]) => `${id} (${caps.join(", ")})`), ...(preparation ? [describePreparation(preparation)] : []),
  ].join("; ");
  const answer = await prompt(`Allow "${pairing.controllerName}": ${summary}? Type yes to approve: `);
  if (answer.trim() !== "yes") return refuse("not confirmed.");
  const approved = await callHostAdmin(layout.root, {
    op: "pairing.approve", pairingId: pairing.pairingId, repositories, ...(preparation && { preparation }), ...(ownWorkspaces && { ownWorkspaces: true }),
  });
  if (!approved.ok) {
    io.err(`The pairing was not approved (${approved.reason}${approved.message ? `: ${approved.message}` : ""}).`);
    return HOST_CLI_EXIT.failed;
  }
  if (!("approved" in approved)) throw new Error("The host answered the approval unexpectedly.");
  io.out(`Approved "${pairing.controllerName}" as controller ${approved.approved.controllerId}: ${summary}.`);
  const { controllerId } = approved.approved;
  await askFullTerminal({
    device: `"${pairing.controllerName}"`, capabilities: [...Object.values(repositories).flat(), ...(preparation?.capabilities ?? [])],
    enrolled: status.enrollment !== null, ask: prompt, out: io.out,
    allow: async () => (await callHostAdmin(layout.root, { op: "grants.full-terminal", controllerId, allowed: true })).ok,
  });
  return HOST_CLI_EXIT.ok;
}

// ── Repositories ────────────────────────────────────────

/** Repository changes reach a running host through its admin channel; otherwise they are written under the profile lock. */
async function withRepositories<T>(
  profile: string,
  online: (profileRoot: string) => Promise<HostAdminResult>,
  offline: (repositories: HostRepositories) => T,
): Promise<{ online: HostAdminResult } | { offline: T }> {
  const layout = checkedLayout(profile);
  try {
    return { online: await online(layout.root) };
  } catch (error) {
    if (!(error instanceof HostNotRunningError)) throw error;
  }
  if (!existsSync(hostLedgerMarkerFile(layout))) throw new Error(`There is no host profile at ${profile}.`);
  const opened = openHostProfile({ root: layout.root });
  try {
    return { offline: offline(new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots })) };
  } finally {
    opened.release();
  }
}

type RepositoryRow = { repositoryId: string; root: string; retired: boolean; state?: RepositoryState };

async function repositoriesList(profile: string, json: boolean, io: HostCliIo): Promise<number> {
  const outcome = await withRepositories(profile, dir => callHostAdmin(dir, { op: "repositories.list" }), repositories => repositories.list());
  let rows: RepositoryRow[];
  if ("offline" in outcome) rows = outcome.offline;
  else if (outcome.online.ok && "repositories" in outcome.online) rows = outcome.online.repositories;
  else throw new Error("The host could not list its repositories.");
  if (json) io.out(JSON.stringify({ repositories: rows }));
  else io.out(rows.length ? rows.map(row => `${row.repositoryId}  ${(row.state ?? (row.retired ? "retired" : "approved")).replace("-", " ")}  ${row.root}`).join("\n") : "No repositories are approved on this host.");
  return HOST_CLI_EXIT.ok;
}

async function repositoriesGithub(profile: string, repositoryId: string, project: string, io: HostCliIo) {
  const outcome = await withRepositories(profile,
    dir => callHostAdmin(dir, { op: "repositories.github", repositoryId, project }),
    repositories => repositories.confirmGithub(repositoryId, project));
  if ("online" in outcome && !outcome.online.ok) {
    io.err(outcome.online.message ?? outcome.online.reason);
    return HOST_CLI_EXIT.failed;
  }
  io.out(`Confirmed GitHub repository ${project} for ${repositoryId}.`);
  return HOST_CLI_EXIT.ok;
}

async function repositoriesApprove(profile: string, repositoryId: string, root: string, io: HostCliIo, github?: string): Promise<number> {
  const outcome = await withRepositories(profile,
    dir => callHostAdmin(dir, { op: "repositories.approve", repositoryId, root, github }),
    repositories => {
      repositories.approve(repositoryId, root, undefined, github);
      return github ? null : repositories.suggestedGithub(repositoryId);
    });
  if ("online" in outcome && !outcome.online.ok) {
    io.err(`Not approved: ${outcome.online.message ?? outcome.online.reason}`);
    return HOST_CLI_EXIT.failed;
  }
  io.out(`Approved repository ${repositoryId}.`);
  const suggestion = "offline" in outcome ? outcome.offline : "suggestion" in outcome.online && outcome.online.suggestion;
  if (suggestion) io.out(`To confirm its GitHub origin, run zeros host repositories github ${repositoryId} ${suggestion} --profile ${JSON.stringify(profile)}`);
  return HOST_CLI_EXIT.ok;
}

async function repositoriesRetire(profile: string, repositoryId: string, io: HostCliIo): Promise<number> {
  const outcome = await withRepositories(profile,
    dir => callHostAdmin(dir, { op: "repositories.retire", repositoryId }),
    repositories => repositories.retire(repositoryId));
  const retired = "offline" in outcome ? outcome.offline : outcome.online.ok;
  if (!retired) {
    io.err(`No approved repository ${repositoryId} is on this host.`);
    return HOST_CLI_EXIT.failed;
  }
  io.out(`Retired repository ${repositoryId}. Its id is never reused.`);
  return HOST_CLI_EXIT.ok;
}

// ── Bringing repositories to this host ──────────────────

async function preparationShow(profile: string, json: boolean, io: HostCliIo): Promise<number> {
  const outcome = await withRepositories(profile, dir => callHostAdmin(dir, { op: "preparation.show" }), repositories => repositories.preparations.chosen());
  const chosen = "offline" in outcome ? outcome.offline : outcome.online.ok && "preparation" in outcome.online ? outcome.online.preparation : null;
  if (!chosen) throw new Error("The host could not report its clone folder.");
  if (json) io.out(JSON.stringify(chosen));
  else if (chosen.folder === null) io.out("No folder is chosen, so no device can bring a repository to this host.");
  else io.out(`Repositories brought by a paired device go in ${chosen.folder}${chosen.usable ? "." : ", which can't be used now. Choose it again to see why."}`);
  return HOST_CLI_EXIT.ok;
}

async function preparationFolder(profile: string, folder: string | null, io: HostCliIo): Promise<number> {
  const outcome = await withRepositories(profile, dir => callHostAdmin(dir, { op: "preparation.folder", folder }), repositories => {
    repositories.preparations.setFolder(folder);
    return repositories.preparations.chosen();
  });
  if ("online" in outcome && !outcome.online.ok) {
    io.err(`Not changed: ${outcome.online.message ?? outcome.online.reason}`);
    return HOST_CLI_EXIT.failed;
  }
  const chosen = "offline" in outcome ? outcome.offline.folder : folder;
  io.out(chosen === null ? "No device can bring a repository to this host now." : `Repositories brought by a paired device go in ${chosen}.`);
  return HOST_CLI_EXIT.ok;
}

/** Null takes the permission back, with the access it gave. */
async function preparationChange(profile: string, controllerId: string, preparation: RemotePreparation | null, io: HostCliIo): Promise<number> {
  const outcome = await withGrants(profile,
    dir => callHostAdmin(dir, preparation ? { op: "preparation.allow", controllerId, preparation } : { op: "preparation.withdraw", controllerId }),
    controllers => preparation ? controllers.allowPreparation(controllerId, preparation) : controllers.withdrawPreparation(controllerId) ?? null);
  const grant = "offline" in outcome ? outcome.offline : outcome.online.ok && "grant" in outcome.online ? outcome.online.grant : null;
  if (!grant) {
    const refused = "online" in outcome && !outcome.online.ok && outcome.online.reason !== "unknown-controller" ? outcome.online : undefined;
    io.err(refused ? refused.message ?? `The host could not change that (${refused.reason}). Nothing was changed.` : `No controller ${controllerId} was admitted to this host.`);
    return HOST_CLI_EXIT.failed;
  }
  io.out(preparation ? `${controllerId} ${describePreparation(preparation)} (epoch ${grant.epoch}).`
    : grant.revokedAt !== undefined ? `${controllerId} has no other access and is revoked (epoch ${grant.epoch}).`
      : `${controllerId} can't bring repositories, and has none it brought (epoch ${grant.epoch}).`);
  return HOST_CLI_EXIT.ok;
}
