import { HostZerosCommandSchema, type HostAgentChange, type HostAgentRead, type HOST_AGENT_CHANGES, type HOST_AGENT_READS, type HostAgentRow, type HostAgentsList } from "@zeros/protocol/remote-host-agents";
import { RemoteAgentLinkProviderSchema, type RemoteAgentProvider } from "@zeros/protocol/remote-agents";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import type { z } from "zod";
import { commandHere, installedLauncher } from "../../cli-name";
import { knowsOpenCode } from "./agent-releases";
import type { HostAgentInventory } from "./agent-inventory";
import { setAgentAllowed } from "./agent-settings";
import type { HostInstalls } from "./host-installs";
import type { HostSignIns } from "./agent-sign-in";
import { HostSignInProviderSchema, isHostSessionProvider } from "./operation-params";
import type { HostTerminalScope } from "./terminals";

export type HostAgentCommand = { [T in HostAgentChange]: { operation: T; params: z.infer<(typeof HOST_AGENT_CHANGES)[T]["params"]> } }[HostAgentChange];
export type HostAgentQuery = { [T in HostAgentRead]: { operation: T; params: z.infer<(typeof HOST_AGENT_READS)[T]["params"]> } }[HostAgentRead];
/** Why one of these didn't happen, as the adapter's own failures name it. */
export type HostAgentRefusal = "sign-in-busy" | "sign-in-unsupported" | "sign-in-unavailable";

/** A sign-in started on the computer itself belongs to its device, and to no workspace. */
const scopeOf = ({ controllerId, grantEpoch }: RemotePrincipal): HostTerminalScope => ({ controllerId, grantEpoch, workspaceId: "host", bindingGeneration: 0 });

/** This computer's agents, for a device that may manage them. `allowed` is asked again for as long as a sign-in runs. */
export class HostAgents {
  /** One rule is saved after the other: each is read, changed and written whole. */
  private saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly inventory: HostAgentInventory, private readonly signIns: HostSignIns, private readonly installs: HostInstalls, private readonly launcher = installedLauncher()) {}

  async read(session: RemotePrincipal, { operation, params }: HostAgentQuery) {
    const scope = scopeOf(session);
    if (operation === "hostAgents.signInState") return this.signIns.linkState(scope, params.signInId);
    return operation === "hostAgents.terminal" ? this.signIns.list(scope, params) : this.list(scope, params);
  }

  async change(session: RemotePrincipal, { operation, params }: HostAgentCommand, allowed: () => boolean): Promise<object | HostAgentRefusal | null> {
    const scope = scopeOf(session);
    switch (operation) {
      case "hostAgents.allow": return this.allow(params.provider, params.allowed, allowed);
      case "hostAgents.install":
        if (!allowed()) return null;
        if (!this.installs.start(params.provider, allowed)) throw new Error("Zeros has nothing to install here");
        return { provider: params.provider };
      case "hostAgents.cancel": return { cancelled: this.installs.cancel(params.provider) };
      case "hostAgents.write": return this.signIns.control(scope, { operation: "PTY_WRITE", params });
      case "hostAgents.resize": return this.signIns.control(scope, { operation: "PTY_RESIZE", params });
      case "hostAgents.signInCancel":
        if ("signInId" in params) return { cancelled: this.signIns.cancelLink(scope, params.signInId) };
        try { this.signIns.control(scope, { operation: "PTY_KILL", params }); } catch { return { cancelled: false }; }
        return { cancelled: true };
      default: {
        const started = operation === "hostAgents.signIn" ? await this.signIns.open(scope, params.provider, { cols: params.cols, rows: params.rows }, allowed)
          : await this.signIns.openLink(scope, params.provider, allowed);
        return started === "busy" ? "sign-in-busy" : started === "unsupported" ? "sign-in-unsupported" : started ?? "sign-in-unavailable";
      }
    }
  }

  private async list(scope: HostTerminalScope, { refresh, installs, command }: { refresh?: boolean; installs?: true; command?: true }): Promise<HostAgentsList> {
    const { agents, checkedAt } = await this.inventory.list({ refresh });
    // With the PATH of this account's shell. The host's own has only the system's folders.
    const here = command && this.launcher ? HostZerosCommandSchema.safeParse(commandHere(this.launcher, { home: this.inventory.home, path: this.inventory.searchedPath })).data : undefined;
    return { checkedAt, ...(here && { command: here }), agents: await Promise.all(agents.map(async row => {
      const allowed = this.inventory.ownerAllows(row.provider);
      return { ...row, allowed, unavailable: allowed ? row.unavailable.filter(reason => reason !== "not-allowed") : row.unavailable,
        offered: isHostSessionProvider(row.provider), ways: this.ways(row.provider), ...this.signingIn(scope, row.provider), ...(installs && await this.installs.shown(row)) };
    })) };
  }

  private ways(provider: RemoteAgentProvider): HostAgentRow["ways"] {
    const target = this.signIns.available && HostSignInProviderSchema.or(RemoteAgentLinkProviderSchema).safeParse(provider).success
      ? this.inventory.signInTarget(provider) : undefined;
    // Its sign-in command is known for these versions alone.
    if (!target || (provider === "opencode" && !knowsOpenCode(target.runtime.version))) return [];
    return [...(RemoteAgentLinkProviderSchema.safeParse(provider).success ? ["link" as const] : []), ...(HostSignInProviderSchema.safeParse(provider).success ? ["terminal" as const] : [])];
  }

  private signingIn(scope: HostTerminalScope, provider: RemoteAgentProvider): Partial<Pick<HostAgentRow, "signingIn">> {
    if (provider === "antigravity") return {};
    const running = this.signIns.runningFor(scope, provider);
    if (!running) return {};
    return { signingIn: running === "another" ? { by: "another-device" } : "signInId" in running ? { by: "this-device", ...running } : { by: "this-device-terminal", ...running } };
  }

  /** Every device's rule. A turn already running finishes. */
  private async allow(provider: RemoteAgentProvider, on: boolean, allowed: () => boolean) {
    const saved = this.saving.catch(() => undefined).then(async () => {
      if (!allowed()) return false;
      await setAgentAllowed(this.inventory.home, provider, on);
      this.inventory.invalidate();
      return true;
    });
    this.saving = saved;
    return await saved ? { provider, allowed: on } : null;
  }
}
