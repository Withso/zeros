import { createHash } from "node:crypto";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { devAgentLogin } from "../../host/dev-agent-login";
// Disposable offline engine for the native host journey. Only the inherited
// control channel can approve a comparison code. No provider login is used.
import { RealHostEnginePort } from "../../host/engine-port";
import type { HostAgentInventory } from "../../host/agent-inventory";
import { HostTerminals } from "../../host/terminals";
import { macWorkspaceShell, macWorkspaceCommand } from "../../host/mac-workspace-shell";
import { linuxWorkspaceCommand, linuxWorkspaceShell } from "../../host/linux-workspace-shell";
import { protectedHostKeys } from "../../host/protected-host";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { hostServeSteps, serveHost } from "../../host/serve";
import { createPrivateWindowsProfile } from "../../host/windows-profile";
import { RelayChildLink } from "../relay-child";
import { RelayIngress } from "../relay-ingress";

/**
 * A Claude Code session against a synthetic loopback model: the runtime to
 * pin, the model's origin, the account home, and the agent process supervisor
 * a host package ships beside its engine.
 */
type Claude = { cli: string; model: string; home: string; supervisor: string };
type Setup = { claude?: Claude; macShell?: boolean; agentOwner?: RemotePrincipal; bwrap?: string; mode: "provision" | "resume"; unlock: Buffer; folder: string; token: string; roomId: string; roomKey: string };

/** The host's own sessions, as a package composes them, with only the pinned Claude Code to run and a model that needs no login. */
async function claudeSessions({ cli, model, home, supervisor }: Claude) {
  Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), ANTHROPIC_BASE_URL: model,
    ANTHROPIC_API_KEY: "offline", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  // Loaded only for this check: the gateway is the bulk of a session-running host.
  const { hostSessions } = await import("../../host/agent-gateway");
  const { HostCredentialTripwire } = await import("../../host/credential-sources");
  const runtime = { provider: "claude", source: "installed", executable: cli, version: null,
    sha256: createHash("sha256").update(readFileSync(cli)).digest("hex") } as const;
  const agents = { list: async () => ({ agents: [], checkedAt: Date.now() }),
    runtime: (provider: string) => provider === "claude" ? runtime : undefined } as unknown as HostAgentInventory;
  // No login to read: the model is synthetic.
  return { agents, sessions: hostSessions(new HostCredentialTripwire([], {}, () => {}), supervisor) };
}

async function start({ claude, macShell, agentOwner, bwrap, mode, unlock, folder, token, roomId, roomKey }: Setup) {
  const root = join(folder, "host");
  const repo = join(folder, "web");
  if (mode === "provision") {
    if (process.platform === "win32") createPrivateWindowsProfile(root);
    else mkdirSync(root, { mode: 0o700 });
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: repo, stdio: "ignore",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    git("init", "-b", "main");
    writeFileSync(join(repo, "README.md"), "fixture\n");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "test@example.invalid");
    git("add", "README.md");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
  }
  const link = new RelayChildLink(process);
  let ingress!: RelayIngress;
  const backend = macShell ? { shell: macWorkspaceShell(), command: macWorkspaceCommand() }
    : bwrap ? { shell: linuxWorkspaceShell(bwrap), command: linuxWorkspaceCommand(bwrap) } : undefined;
  const claudeHost = claude && agentOwner ? await claudeSessions(claude) : undefined;
  const service = await serveHost(hostServeSteps({
    createPort: backend ? (repos, emit) => {
      const terminals = new HostTerminals(backend.shell);
      if (claudeHost) {
        const { agents, sessions } = claudeHost;
        return new RealHostEnginePort(repos, emit, Date.now, undefined, terminals, undefined, undefined, agents, sessions);
      }
      // Only the harness can supply this approval. The tool check runs one command through the isolated backend.
      const agent = agentOwner && devAgentLogin({
        provider: "cursor", source: "host", scope: { ...agentOwner, repositoryId: "web" }, agentCommands: true,
        generate: async function* ({ runCommand }) {
          if (!runCommand) throw new Error("tool unavailable");
          const result = await runCommand("echo tool-check >> README.md && tail -1 README.md");
          yield result.output;
        },
      }, emit);
      return new RealHostEnginePort(repos, emit, Date.now, agent, terminals, agent && backend.command);
    } : undefined,
    root, diagnostic: diagnostic => process.send!({ diagnostic }),
    deviceAdmission: (_, db) => {
      const { store, invitationKey } = protectedHostKeys(db, unlock, mode);
      unlock.fill(0);
      return {
        store,
        relay: controllers => ingress = new RelayIngress({
          link, enabled: true, environment: "staging", token, roomId, roomKey, db, controllers, invitationKey,
        }),
      };
    },
  }));
  if ((service.services.transport.socketPath === null) !== (process.platform === "win32")) throw new Error("unexpected controller socket");
  if (mode === "provision") service.services.repositories.approve("web", repo);
  process.once("disconnect", () => { void service.stop(); });
  process.on("message", async (msg: { action?: string; code?: string; controllerKey?: string }) => {
    if (msg.action === "publish") {
      await ingress.publish();
      process.send!({ published: true });
    } else if (msg.action === "invite") {
      const invitation = await ingress.authority.invite(await ingress.publish());
      process.send!({ invitation });
    } else if (msg.action === "approve") {
      for (let i = 0; i < 250; i++) {
        const offer = ingress.authority.review();
        if (offer?.state === "connected" && offer.confirmed && offer.controllerKey === msg.controllerKey && msg.code) {
          ingress.authority.approve(offer.pairingId, msg.code, {
            repositories: { web: ["read", "run-agent", "edit", "commit-local", "create-workspace", ...(backend ? ["terminal" as const] : [])] },
          });
          return;
        }
        await delay(20);
      }
      throw new Error("pairing confirmation missing");
    } else if (msg.action === "verify") {
      const count = (table: string) => service.profile.hostDb.prepare(table).pluck().get();
      process.send!({ receipts: count("SELECT count(*) FROM remote_receipts WHERE state = 'succeeded'"),
        completions: count("SELECT count(*) FROM host_transcript WHERE kind = 'done'") });
    }
  });
  process.send!({ ready: true });
}

process.once("message", (input: Setup) => { void start(input); });
