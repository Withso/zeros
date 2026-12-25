import type { HostAgentChange, HostAgentRead, HostAgentsList, HOST_AGENT_CHANGES, HOST_AGENT_READS } from "@zeros/protocol/remote-host-agents";
import type { RemoteAgentSignInState } from "@zeros/protocol/remote-agents";
import { OperationCatalogSchema } from "@zeros/protocol/remote-operation-catalog";
import type { z } from "zod";
import { RemoteRefusedError } from "./remote-unavailable";

/** An agent whose own login runs in a terminal. */
export type TerminalAgent = z.infer<(typeof HOST_AGENT_CHANGES)["hostAgents.signIn"]["params"]>["provider"];
type Size = { cols: number; rows: number };

interface Host {
  catalog(hostId: string): Promise<{ ok: boolean; reason?: string; result?: unknown }>;
  read<R extends HostAgentRead>(hostId: string, operation: R, params: z.infer<(typeof HOST_AGENT_READS)[R]["params"]>): Promise<z.infer<(typeof HOST_AGENT_READS)[R]["result"]>>;
  change<C extends HostAgentChange>(hostId: string, operation: C, params: z.infer<(typeof HOST_AGENT_CHANGES)[C]["params"]>): Promise<z.infer<(typeof HOST_AGENT_CHANGES)[C]["result"]>>;
  connected(hostId: string): boolean;
}

/** A computer's own agents, for whoever may manage them. The computer decides who that is, on every request. */
export class RemoteHostAgents {
  constructor(private readonly host: Host) {}

  /** "update": Zeros is too old there to be asked. "there": a Mac opened through its own app, which keeps its agents to itself. */
  async list(hostId: string, refresh = false): Promise<HostAgentsList | "update" | "there"> {
    const listed = await this.host.catalog(hostId);
    // A computer from before the catalog was never asked for one.
    if (!listed.ok && listed.reason !== "not-available") throw new RemoteRefusedError(listed.reason ?? "refused");
    const operations = listed.ok ? OperationCatalogSchema.parse(listed.result).operations : [];
    const listing = operations.find(({ operation }) => operation === "hostAgents.list");
    if (listing?.state !== "available") return listing?.reason === "not-on-this-placement" ? "there" : "update";
    return this.host.read(hostId, "hostAgents.list", { ...(refresh && { refresh }), ...(listing.revision >= 2 && { installs: true as const }), ...(listing.revision >= 3 && { command: true as const }) });
  }

  async allow(hostId: string, provider: HostAgentsList["agents"][number]["provider"], allowed: boolean): Promise<void> {
    await this.host.change(hostId, "hostAgents.allow", { provider, allowed });
  }

  async install(hostId: string, provider: HostAgentsList["agents"][number]["provider"]): Promise<void> {
    await this.host.change(hostId, "hostAgents.install", { provider });
  }

  async cancelInstall(hostId: string, provider: HostAgentsList["agents"][number]["provider"]): Promise<void> {
    await this.host.change(hostId, "hostAgents.cancel", { provider });
  }

  async startLink(hostId: string, provider: "codex" | "cursor"): Promise<string> {
    return (await this.host.change(hostId, "hostAgents.signInLink", { provider })).signInId;
  }

  linkState(hostId: string, signInId: string): Promise<RemoteAgentSignInState> {
    return this.host.read(hostId, "hostAgents.signInState", { signInId });
  }

  async cancel(hostId: string, signIn: { signInId: string } | { terminalId: string }): Promise<void> {
    await this.host.change(hostId, "hostAgents.signInCancel", signIn);
  }

  // ── A sign-in's terminal, for RemoteTerminals ──

  connected(hostId: string): boolean {
    return this.host.connected(hostId);
  }

  async openTerminal(hostId: string, provider: TerminalAgent, size: Size): Promise<{ terminalId: string }> {
    return this.host.change(hostId, "hostAgents.signIn", { provider, ...size });
  }

  async write(hostId: string, terminalId: string, data: string): Promise<void> {
    await this.host.change(hostId, "hostAgents.write", { terminalId, data });
  }

  async resize(hostId: string, terminalId: string, size: Size): Promise<void> {
    await this.host.change(hostId, "hostAgents.resize", { terminalId, ...size });
  }

  output(hostId: string, terminalId: string, after: number) {
    return this.host.read(hostId, "hostAgents.terminal", { terminalId, after });
  }

  /** Whether that sign-in still runs for this device. */
  async runs(hostId: string, terminalId: string): Promise<boolean> {
    const { agents } = await this.host.read(hostId, "hostAgents.list", {});
    return agents.some(({ signingIn }) => signingIn?.by === "this-device-terminal" && signingIn.terminalId === terminalId);
  }
}
