import { existsSync } from "node:fs";
import path from "node:path";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import { callHostAdmin, HostAdminChannel, HostNotRunningError, type HostAdminResult, type HostStatus } from "./admin-channel";
import { HostControllers } from "./controllers";
import { ensureHostIdentity } from "./host-db";
import { assertHostProfilePathsSafe, canonicalHostPath, hostLedgerMarkerFile, hostProfileLayout } from "./profile";
import { HostProfileBusyError } from "./profile-lock";
import { HostRepositories } from "./repositories";
import { HOST_SERVICES, hostServeSteps, serveHost } from "./serve";
import { openHostProfile } from "./start";

export interface HostCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface HostCliDeps {
  io?: HostCliIo;
  /** Resolves when a foreground host should stop; by default SIGINT or SIGTERM. */
  untilStopped?: () => Promise<void>;
  /** Told once the host serves and its admin channel listens. */
  onReady?: (status: HostStatus) => void;
}

const USAGE = `Usage:
  zeros host start --profile <dir>
  zeros host status --profile <dir> [--json]
  zeros host grants list --profile <dir> [--json]
  zeros host grants revoke <controller-id> --profile <dir>`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const HOST_CLI_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, notRunning: 3 });

type Command =
  | { kind: "help" }
  | { kind: "start"; profile: string }
  | { kind: "status"; profile: string; json: boolean }
  | { kind: "grants-list"; profile: string; json: boolean }
  | { kind: "grants-revoke"; profile: string; controllerId: string };

class UsageError extends Error {}

/** The `zeros host` grammar only: no flag of another command is accepted here. */
export function parseHostArgs(args: readonly string[]): Command {
  const positional: string[] = [];
  let profile: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--profile") {
      if (profile !== undefined) throw new UsageError("--profile is given twice.");
      const value = args[index + 1];
      if (!value || value.startsWith("-")) throw new UsageError("--profile needs a folder.");
      profile = value;
      index += 1;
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
  if (verb === "start" && positional.length === 1 && !json) return { kind: "start", profile: needProfile() };
  if (verb === "status" && positional.length === 1) return { kind: "status", profile: needProfile(), json };
  if (verb === "grants" && sub === "list" && positional.length === 2) return { kind: "grants-list", profile: needProfile(), json };
  if (verb === "grants" && sub === "revoke" && target && rest.length === 0 && !json) {
    if (!UUID.test(target)) throw new UsageError("A controller id is a lowercase UUID.");
    return { kind: "grants-revoke", profile: needProfile(), controllerId: target };
  }
  throw new UsageError(`Unknown command: zeros host ${positional.join(" ")}`);
}

const consoleIo: HostCliIo = {
  out: line => console.log(line),
  err: line => console.error(line),
};

function untilSignal(): Promise<void> {
  return new Promise(resolve => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

export async function runHostCli(args: readonly string[], deps: HostCliDeps = {}): Promise<number> {
  const io = deps.io ?? consoleIo;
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
      case "status":
        return await status(command.profile, command.json, io);
      case "grants-list":
        return await grantsList(command.profile, command.json, io);
      case "grants-revoke":
        return await grantsRevoke(command.profile, command.controllerId, io);
    }
  } catch (error) {
    io.err(error instanceof HostProfileBusyError
      ? "This host profile is in use by another host process that is starting or stopping. Try again in a moment."
      : `zeros host: ${error instanceof Error ? error.message : "failed"}`);
    return HOST_CLI_EXIT.failed;
  }
}

/** Serves in the foreground until stopped. Controllers are admitted only once recovery finished. */
async function start(profile: string, io: HostCliIo, deps: HostCliDeps): Promise<number> {
  const running = await serveHost(hostServeSteps({ root: profile }));
  const startedAt = Date.now();
  const { admin } = running.services;
  let channel: HostAdminChannel | null = null;
  const statusNow = (): HostStatus => {
    const grants = admin.listControllers();
    const repositories = admin.listRepositories();
    const now = Date.now();
    const revoked = grants.filter(grant => grant.revokedAt !== undefined);
    const expired = grants.filter(grant => grant.revokedAt === undefined && grant.expiresAt !== undefined && grant.expiresAt <= now);
    return {
      pid: process.pid,
      bootId: running.profile.bootId,
      hostId: running.profile.identity.hostId,
      profileId: running.profile.identity.profileId,
      profileRoot: running.profile.layout.root,
      startedAt,
      controllerSocket: running.services.transport.socketPath ?? null,
      adminSocket: channel?.socketPath ?? null,
      services: HOST_SERVICES,
      controllers: { active: grants.length - revoked.length - expired.length, expired: expired.length, revoked: revoked.length },
      repositories: { approved: repositories.filter(row => !row.retired).length, retired: repositories.filter(row => row.retired).length },
    };
  };
  const admitting = new HostAdminChannel({
    profileRoot: running.profile.layout.root, runtimeDir: running.profile.layout.runtimeDir, admin, status: statusNow,
  });
  try {
    try {
      await admitting.start();
      channel = admitting;
      const ready = statusNow();
      io.out(`Zeros host is running for ${ready.profileRoot} (host ${ready.hostId}). Press Ctrl-C to stop.`);
      deps.onReady?.(ready);
      await (deps.untilStopped ?? untilSignal)();
    } finally {
      // Admin first, then controllers. A failure closing the admin channel
      // must never skip draining controllers and releasing the profile, so
      // the host is stopped in its own finally; its own close failure still
      // surfaces.
      await admitting.stop();
    }
  } finally {
    await running.stop();
  }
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
  io.out(json ? JSON.stringify({ running: true, ...s }) : [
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
    const controllers = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id) });
    return { offline: offline(controllers) };
  } finally {
    opened.release();
  }
}

function describeGrant(grant: RemoteGrant): string {
  const repositories = Object.entries(grant.repositories).map(([id, caps]) => `${id} (${caps.join(", ")})`).join("; ");
  const state = grant.revokedAt !== undefined ? `revoked ${new Date(grant.revokedAt).toISOString()}`
    : grant.expiresAt !== undefined ? `expires ${new Date(grant.expiresAt).toISOString()}` : "no expiry";
  return `${grant.controllerId}  epoch ${grant.epoch}  ${state}  ${repositories}`;
}

async function grantsList(profile: string, json: boolean, io: HostCliIo): Promise<number> {
  const outcome = await withGrants(profile, dir => callHostAdmin(dir, { op: "grants.list" }), controllers => controllers.list());
  let grants: RemoteGrant[];
  if ("offline" in outcome) grants = outcome.offline;
  else if (outcome.online.ok && "grants" in outcome.online) grants = outcome.online.grants;
  else throw new Error("The host could not list its grants.");
  if (json) io.out(JSON.stringify({ grants }));
  else io.out(grants.length ? grants.map(describeGrant).join("\n") : "No controllers have been admitted to this host.");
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
