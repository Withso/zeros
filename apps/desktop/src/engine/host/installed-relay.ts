import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { RemoteCapabilitySchema, RemotePreparationSchema } from "@zeros/protocol/remote-host";
import { deviceKey, encoded, uuid } from "@zeros/protocol/relay/credentials";
import { RelayChildLink } from "../transport/relay-child";
import { RelayIngress } from "../transport/relay-ingress";
import type { RelayPairingAdmin } from "./admin";
import { describeHost, HostAdminChannel } from "./admin-channel";
import { enrolledAccount } from "./desktop-attachment";
import { registerDirectHost } from "./direct-registration";
import { askDirectoryAt, DIRECTORY_PROBLEM_TEXT, type AskDirectory } from "./directory-requests";
import { HostDirectoryStore } from "./directory-store";
import { enrolledRoom } from "./enrollment";
import { NamedRoom } from "./named-room";
import { SERVICE_EXIT } from "./service-exit";
import { cloudGrant, requestCloudText } from "./cloud-text";
import { HostControllerError, OutdatedControllerError, type DeviceApproval } from "./controllers";
import { devAgentLogin } from "./dev-agent-login";
import { HostTerminals } from "./terminals";
import { hostExecutable, installedAgent, installedTurns, verifiedExecutable } from "./installed-agent";
import { hostAgentInventory, hostPrivateRoots } from "./agent-inventory";
import { HostSignIns } from "./agent-sign-in";
import { hostSessions, HostPackageIncompleteError } from "./agent-gateway";
import { checkedBubblewrap, DEFAULT_BUBBLEWRAP, linuxBubblewrap, type LinuxBubblewrap } from "./bubblewrap-setting";
import { linuxWorkspaceCommand, linuxWorkspaceShell } from "./linux-workspace-shell";
import { macWorkspaceCommand, macWorkspaceShell } from "./mac-workspace-shell";
import { windowsWorkspaceShell } from "./windows-workspace-shell";
import { RealHostEnginePort } from "./engine-port";
import { publishBinding } from "./publish-branch";
import { protectedHostKeys } from "./protected-host";
import {
  assertHostProfileIsolated, assertHostProfilePathsSafe, assertNoDesktopOverlap, canonicalHostPath,
  captureDesktopRoots, hostLedgerMarkerFile, hostProfileLayout, hostStateDbFile,
} from "./profile";
import { holdPower } from "../power-assertion";
import { HOST_SERVICES, hostServeSteps, serveHost } from "./serve";
import { HostRepositoryError } from "./stored-path";
import { createPrivateWindowsProfile } from "./windows-profile";

declare const __ZEROS_HOST_PACKAGE__: boolean;

const request = z.strictObject({ channel: z.literal("host-admin"), id: z.uuid() });
const folder = z.string().min(1).max(4096).refine(path => isAbsolute(path) && !path.includes("\0"));
const repo = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/);
/** What the private parent starts a Relay host with, over the inherited channel. */
export const installedRelayStart = request.extend({
  ownWorkspaces: z.literal(true).optional(),
  action: z.literal("start"), root: folder, mode: z.enum(["provision", "resume"]),
  terminal: z.boolean().default(false), publishing: publishBinding.optional(), agent: installedAgent.optional(), cloud: cloudGrant.optional(), bubblewrap: hostExecutable.optional(),
  unlock: z.instanceof(Buffer).refine(value => value.length === 32), token: encoded(32),
  environment: z.enum(["dev", "staging"]), roomId: encoded(16), slot: encoded(16).optional(), roomKey: deviceKey,
});
const command = z.discriminatedUnion("action", [
  request.extend({ action: z.literal("publish") }),
  /** Whether Zeros says this computer was removed. */
  request.extend({ action: z.literal("removed") }),
  request.extend({ action: z.literal("invite") }),
  request.extend({ action: z.literal("review") }),
  request.extend({ action: z.literal("refuse"), invitationId: encoded(16) }),
  request.extend({ action: z.literal("approve-repository"), repositoryId: repo, root: folder }),
  request.extend({ action: z.literal("retire-repository"), repositoryId: repo }),
  /** Chooses where repositories a device brings go, or only reports it. */
  request.extend({ action: z.literal("preparation-folder"), folder: folder.optional() }),
  request.extend({ action: z.literal("revoke"), controllerId: uuid }),
  request.extend({ action: z.literal("full-terminal"), controllerId: uuid }),
  request.extend({
    action: z.literal("approve"), pairingId: uuid, code: z.string().min(6).max(7),
    repositories: z.record(repo, z.array(RemoteCapabilitySchema).min(1).max(16)),
    preparation: RemotePreparationSchema.optional(),
    ownWorkspaces: z.literal(true).optional(),
    expiresAt: z.int().positive().optional(),
  }),
]);

function checkRoot({ root, mode }: z.infer<typeof installedRelayStart>) {
  if (canonicalHostPath(root) !== root) throw new Error();
  const layout = hostProfileLayout(root);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  if (mode === "provision") {
    if (process.platform === "win32") createPrivateWindowsProfile(root);
    else mkdirSync(root, { mode: 0o700 });
  }
  const expected = lstatSync(root, { bigint: true });
  if (!expected.isDirectory()) throw new Error();
  if (mode === "provision" && readdirSync(root).length) throw new Error();
  assertHostProfilePathsSafe(layout);
  if (mode === "resume" && (!lstatSync(hostStateDbFile(layout)).isFile() || !lstatSync(hostLedgerMarkerFile(layout)).isFile()))
    throw new Error();
  return expected;
}

/** Only the parent process has this inherited channel. Socket traffic cannot submit admin commands. */
export async function runInstalledRelay() {
  if (!process.send || !process.connected) return 2;
  try { return await runChild(); }
  finally { if (process.connected) process.disconnect(); }
}

async function runChild() {
  const input = await new Promise<unknown>(resolve => {
    const disconnect = () => { process.off("message", received); resolve(null); };
    const received = (value: unknown) => { process.off("disconnect", disconnect); resolve(value); };
    process.once("disconnect", disconnect);
    process.once("message", received);
  });
  const options = installedRelayStart.parse(input);
  const { unlock } = options;
  const link = new RelayChildLink(process);
  try { return await serve(options, link); }
  catch (error) {
    // The parent shows this child's errors; this one names what the owner can do.
    if (error instanceof HostPackageIncompleteError) process.stderr.write(`${error.message}\n`);
    throw error;
  } finally {
    if (options.publishing?.target.kind === "github") options.publishing.target.token.fill(0);
    unlock.fill(0);
    if (options.agent && "credential" in options.agent) options.agent.credential.fill(0);
    link.close();
  }
}

/** The parent's own pinned Bubblewrap (tests), else the profile's. */
export async function relayBubblewrap(root: string, pinned: z.infer<typeof hostExecutable> | undefined, report: (line: string) => void,
  fallback = DEFAULT_BUBBLEWRAP): Promise<LinuxBubblewrap> {
  if (!pinned) return linuxBubblewrap(root, report, fallback);
  const binary = verifiedExecutable(pinned);
  return { confirm: () => checkedBubblewrap(binary, report) };
}

async function serve(options: z.infer<typeof installedRelayStart>, link: RelayChildLink) {
  const { id, root, mode, unlock, environment, token, roomId, roomKey } = options;
  // Safeguard 3: a session turn that repeats one of these, or a provider login, is stopped.
  const sessions = hostSessions();
  sessions.tripwire.add("Relay token", token);
  sessions.tripwire.add("Relay room key", roomKey);
  if (options.publishing?.target.kind === "github") sessions.tripwire.add("publishing token", options.publishing.target.token);
  let ingress!: RelayIngress;
  const expectRoot = checkRoot(options);
  // The parent shows this child's errors to the owner; controllers are only told terminals are unavailable.
  const bubblewrap = options.terminal && process.platform === "linux"
    ? await relayBubblewrap(root, options.bubblewrap, message => process.stderr.write(`${message}\n`)) : undefined;
  let requestStop!: () => void;
  const stopRequested = new Promise<void>(resolve => { requestStop = resolve; });
  const over = new AbortController();
  let removed = false, named: NamedRoom | undefined, people: HostDirectoryStore | undefined, ask: AskDirectory | undefined;
  const listed = () => people?.read()?.directory?.members.some(member => member.devices.length > 0) ?? null;
  let letIn: boolean | null = null;
  const service = await serveHost(hostServeSteps({
    root, expectRoot,
    directory: {
      problem: reason => {
        process.stderr.write(`${DIRECTORY_PROBLEM_TEXT[reason]}\n`);
        if (reason === "refused") void named?.tell();
      },
      ask(question, signal) {
        // The answer before this one is saved by now.
        const before = letIn;
        letIn = listed();
        if (letIn === false && before !== false) void named?.tell();
        return (ask ??= askDirectoryAt(people!.read()!.origin))(question, signal);
      },
    },
    createPort: (repos, emit, signer) => {
      const { cloud, agent } = options;
      if (cloud && (agent || !signer || cloud.hostKey !== signer.publicKey || cloud.expiresAt <= Date.now() ||
          cloud.expiresAt > Date.now() + 300_000)) throw new Error("Invalid Cloud approval");
      const provider = cloud && signer
        ? devAgentLogin({ ...cloud, source: "cloud", signer, execute: requestCloudText }, emit)
        : agent && installedTurns(agent, emit);
      const agents = hostAgentInventory(hostPrivateRoots(repos));
      const signIns = new HostSignIns(agents);
      if (!options.terminal) {
        if (options.agent?.commands) throw new Error("Agent commands require a sandbox");
        return new RealHostEnginePort(repos, emit, Date.now, provider ?? null, undefined, undefined, options.publishing, agents, sessions, signIns);
      }
      if (process.platform === "win32") {
        if (options.agent?.commands) throw new Error("Agent commands unavailable");
        return new RealHostEnginePort(repos, emit, Date.now, provider ?? null,
          new HostTerminals(windowsWorkspaceShell(join(__dirname, "terminal.exe"))), undefined, options.publishing, agents, sessions, signIns);
      }
      if (process.platform === "darwin") return new RealHostEnginePort(repos, emit, Date.now, provider ?? null,
        new HostTerminals(macWorkspaceShell()), macWorkspaceCommand(), options.publishing, agents, sessions, signIns);
      const binary = bubblewrap!.confirm();
      return new RealHostEnginePort(repos, emit, Date.now, provider ?? null,
        new HostTerminals((...args) => linuxWorkspaceShell(binary())(...args)),
        (...args) => linuxWorkspaceCommand(binary())(...args), options.publishing, agents, sessions, signIns);
    },
    deviceAdmission(_, db) {
      const { store, invitationKey } = protectedHostKeys(db, unlock, mode);
      sessions.tripwire.addHostKeys({ unlock, store, invitationKey });
      const own = options.slot ? enrolledRoom(db, store, { roomId, slot: options.slot }, over.signal) : null;
      if (own) {
        people = new HostDirectoryStore(db);
        letIn = listed();
        named = new NamedRoom({ signal: over.signal, name: own.name, removed() { removed = true; requestStop(); } });
      }
      return { store, enrolled: enrolledAccount(root), relay: controllers => ingress = new RelayIngress({
        link, enabled: true, token, environment, roomId, roomKey, db, controllers, invitationKey,
      }) };
    },
  })).finally(() => unlock.fill(0));
  const { admin } = service.services;
  const reply = (id: string, data: Record<string, unknown>) => {
    if (process.connected) process.send!({ channel: "host-admin", id, ...data });
  };
  const approve = (pairingId: string, code: string, input: DeviceApproval) =>
    ingress.authority.approve(pairingId, code, {
      organizationMachine: input.organizationMachine, repositories: input.repositories, preparation: input.preparation, expiresAt: input.expiresAt, ownWorkspaces: options.ownWorkspaces ?? input.ownWorkspaces,
    });
  const execute = async (message: z.infer<typeof command>) => {
    switch (message.action) {
      case "publish": await ingress.publish(); break;
      case "removed": return { removed: await named?.tell() === "removed" };
      case "invite": return { invitation: await ingress.authority.invite(await ingress.publish()) };
      case "review": return { offer: ingress.authority.review() };
      case "refuse": ingress.authority.cancel(message.invitationId); break;
      case "approve-repository": admin.approveRepository(message.repositoryId, message.root); break;
      case "retire-repository": return { retired: admin.retireRepository(message.repositoryId) };
      case "preparation-folder": return { preparation: message.folder === undefined ? admin.preparationFolder() : admin.setPreparationFolder(message.folder) };
      case "revoke": return { revoked: !!admin.revokeController(message.controllerId) };
      case "full-terminal": admin.setFullTerminal(message.controllerId, true); break;
      case "approve":
        try { return { ...approve(message.pairingId, message.code, message), enrolled: !!admin.enrollment?.show() }; }
        catch (error) {
          if (!(error instanceof OutdatedControllerError)) throw error;
          return { outdated: error.message };
        }
    }
    return {};
  };
  const relay: RelayPairingAdmin = {
    invite: async mode => ingress.authority.invite(await ingress.publish(), mode),
    inviting: id => ingress.authority.inviting(id),
    review: () => ingress.authority.review(),
    approve(pairingId, code, input) {
      const offer = ingress.authority.review();
      if (offer?.state !== "connected" || offer.pairingId !== pairingId || !offer.confirmed) return "not-confirmed";
      try { return approve(pairingId, code, input); }
      catch (error) {
        ingress.authority.cancel(offer.invitationId);
        return error instanceof OutdatedControllerError ? "outdated-controller" : "refused";
      }
    },
    refuse: invitationId => ingress.authority.cancel(invitationId),
  };
  const startedAt = Date.now();
  const controllerSocket = service.services.transport.socketPath;
  const RELAY_SERVICES = Object.freeze({ ...HOST_SERVICES, controllerSocket: controllerSocket !== null, relay: true });
  const channel = new HostAdminChannel({
    prepareUpdate: () => service.services.transport.prepareUpdate(() => service.services.adapter.idleForUpdate()),
    profileRoot: service.profile.layout.root, runtimeDir: service.profile.layout.runtimeDir, requestStop,
    // The host's own limit holds on both pairing routes. Only this computer's desktop app is attached without it.
    admin: { ...admin, relay, approvePairing: (pairingId, input) =>
      admin.approvePairing(pairingId, { ...input, ownWorkspaces: options.ownWorkspaces ?? input.ownWorkspaces }) },
    status: () => describeHost({
      admin, profile: service.profile, startedAt, services: RELAY_SERVICES, controllerSocket, adminSocket: channel.socketPath,
    }),
  });
  const power = holdPower(line => process.stderr.write(`${line}\n`));
  let active: Promise<void> | undefined;
  function receive(value: unknown) {
    if (!value || typeof value !== "object" || !("channel" in value) || value.channel !== "host-admin") return;
    const parsed = command.safeParse(value);
    if (!parsed.success || active) {
      if ("id" in value && typeof value.id === "string" && uuid.safeParse(value.id).success)
        reply(value.id, { ok: false });
      return;
    }
    const message = parsed.data;
    active = execute(message).then(
      data => reply(message.id, { ok: true, ...data }),
      // The owner named that folder or grant on this terminal, so why it was refused is theirs to read.
      error => reply(message.id, { ok: false,
        ...(error instanceof HostRepositoryError || error instanceof HostControllerError ? { message: error.message } : {}) }),
    ).finally(() => { active = undefined; });
  }
  let unregister: (() => void) | undefined;
  try {
    if (process.connected) {
      process.on("message", receive);
      const ended = new Promise<void>(resolve => process.once("disconnect", resolve));
      // The terminal still administers the host when the channel cannot open. The cause can name a path, so it is not shown.
      await channel.start().catch(() => {
        process.stderr.write("Commands from other terminals are unavailable for this host. Use this terminal, or stop the host first.\n");
      });
      // Discovery needs both sockets: the desktop finds the host here and asks the admin channel to attach.
      if (typeof __ZEROS_HOST_PACKAGE__ !== "undefined" && __ZEROS_HOST_PACKAGE__ && controllerSocket && channel.socketPath) {
        try { unregister = registerDirectHost(service.profile.layout.root, service.profile.identity.profileId); }
        catch { process.stderr.write("Local desktop discovery unavailable. The host still serves through Relay.\n"); }
      }
      reply(id, { ok: true, identity: service.profile.identity });
      void named?.tell();
      await Promise.race([ended, stopRequested]);
    }
    return removed ? SERVICE_EXIT.ended : SERVICE_EXIT.stopped;
  } finally {
    over.abort();
    process.off("message", receive);
    power.release();
    try { unregister?.(); } catch { process.stderr.write("Could not remove the local desktop registration.\n"); }
    await channel.stop();
    link.close();
    await active;
    await service.stop();
  }
}
