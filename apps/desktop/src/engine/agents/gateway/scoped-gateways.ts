import { isDeepStrictEqual } from "node:util";
import { McpGateway, type GatewayBackendStatus, type McpGatewayOptions } from "./server";
import type { GatewayBackend } from "../mcp-registry";
import type { McpOAuthCallback } from "./oauth-callback";
import type { OAuthVault } from "./oauth-provider";

/** Lazily opened project gateways isolate the effective tool/credential set.
 * No timers or polling: settings changes refresh admitted projects; shutdown
 * closes all listeners. The bound prevents unbounded retained native state. */
export class ScopedMcpGateways {
  private readonly entries = new Map<string, { gateway: McpGateway; backends: readonly GatewayBackend[]; flight: Promise<McpGateway> }>();
  private stopped = false;
  constructor(
    private readonly vault: () => OAuthVault,
    private readonly origin: () => string | undefined,
    private readonly callback?: () => McpOAuthCallback,
    private readonly gatewayOptions?: () => Pick<McpGatewayOptions, "callers" | "saveAlwaysAllow">,
  ) {}
  async get(root: string, backends: readonly GatewayBackend[], force = false): Promise<McpGateway> {
    if (this.stopped) throw new Error("MCP runtime is shutting down.");
    const current = this.entries.get(root);
    if (current) {
      if (!force && sameGatewayBackends(current.backends, backends)) return current.flight;
      current.backends = [...backends];
      current.flight = current.flight.catch(() => current.gateway).then(async gateway => {
        this.assertCurrent(root, gateway);
        await gateway.reload(backends);
        this.assertCurrent(root, gateway);
        return gateway;
      });
      return current.flight;
    }
    if (this.entries.size >= 64) throw new Error("Too many active MCP projects. Restart Zeros to release unused connections.");
    const gateway = new McpGateway({ port: 0, callbackPort: 0, callback: this.callback?.(), vault: this.vault(), clientMetadataOrigin: this.origin(), ...this.gatewayOptions?.() });
    const entry = { gateway, backends: [...backends], flight: Promise.resolve(gateway) };
    entry.flight = gateway.start(backends).then(async () => {
      this.assertCurrent(root, gateway);
      return gateway;
    }).catch(async error => {
      if (this.entries.get(root) === entry) this.entries.delete(root);
      await gateway.stop(); throw error;
    });
    this.entries.set(root, entry);
    return entry.flight;
  }
  private assertCurrent(root: string, gateway: McpGateway): void {
    if (this.stopped) throw new Error("MCP runtime is shutting down.");
    if (this.entries.get(root)?.gateway !== gateway) throw new Error("This MCP project was removed. Reopen the session.");
  }
  /** An open gateway's servers that left with the account or organization (D91). */
  withdraw(root: string, names: readonly string[]): void { this.entries.get(root)?.gateway.withdrawForAccountChange(names); }
  roots(): string[] { return [...this.entries.keys()]; }
  /** The open gateway agents reach at `url`, without opening one. */
  byUrl(url: string): McpGateway | undefined {
    for (const entry of this.entries.values()) if (entry.gateway.running && entry.gateway.url === url) return entry.gateway;
    return undefined;
  }
  /** One open gateway's per-backend statuses, without opening one. */
  statuses(root: string): readonly GatewayBackendStatus[] | undefined { return this.entries.get(root)?.gateway.getStatuses(); }
  /** The open gateways, once each has connected (C5 Retry). */
  async gateways(): Promise<McpGateway[]> {
    const settled = await Promise.allSettled([...this.entries.values()].map(entry => entry.flight));
    return settled.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  }
  async remove(root: string): Promise<void> {
    const entry = this.entries.get(root);
    if (!entry) return;
    this.entries.delete(root);
    await entry.gateway.stop();
    await entry.flight.catch(() => {});
  }
  async stop(): Promise<void> {
    this.stopped = true;
    const entries = [...this.entries.values()]; this.entries.clear();
    await Promise.allSettled(entries.map(async entry => { await entry.gateway.stop(); await entry.flight.catch(() => {}); }));
  }
}

/** Broker callbacks are recreated on every resolve; `authorizationKey`
 * carries their identity, and only whether Always allow is offered counts. */
export function sameGatewayBackends(left: readonly GatewayBackend[], right: readonly GatewayBackend[]): boolean {
  return isDeepStrictEqual(signature(left), signature(right));
}

function signature(backends: readonly GatewayBackend[]): unknown {
  return backends.map(({ authorization: _authorization, alwaysAllow, ...backend }) => alwaysAllow ? { ...backend, alwaysAllow: true } : backend);
}
