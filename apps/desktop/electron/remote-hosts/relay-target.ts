// Source-only. An invitation, saved pairing or network reply never selects the endpoint.
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { proofBytes, stagingTarget } from "../../../relay/src/staging-proof";

export interface TestRelayTarget {
  port?: number;
  staging?: { origin: string; signer: RemoteDeviceSigner };
  /**
   * The staging environment's ordinary entry: rooms come from a Dev preview's
   * account issuer, with no run proofs. The staging Worker, or a local
   * staging Relay on loopback.
   */
  account?: { origin: string };
}

/** Only the endpoint choice, for options rebuilt around a single connection. */
export function relayTarget({ port, staging, account }: TestRelayTarget): TestRelayTarget {
  return { port, staging, account };
}

const invalid = () => new Error("relay-unavailable");

export function relayEndpoint({ port, staging, account }: TestRelayTarget) {
  if (account !== undefined) {
    if (port !== undefined || staging !== undefined) throw invalid();
    return { environment: "staging" as const, origin: stagingTarget(account.origin) };
  }
  if (staging === undefined) {
    if (!port || !Number.isInteger(port) || port < 1 || port > 65535) throw invalid();
    return { environment: "dev" as const, origin: "http://127.0.0.1:" + port };
  }
  if (port !== undefined) throw invalid();
  return { environment: "staging" as const, origin: stagingTarget(staging.origin) };
}

export function relayHeaders(target: TestRelayTarget, path: "/host" | "/register" | "/stream" | "/certificate",
  headers: Record<string, string>) {
  if (!target.staging) return headers;
  const fields = { ...headers, "x-at": String(Date.now()) };
  return { ...fields, "x-run-proof": target.staging.signer.sign(proofBytes(path, new Headers(fields))) };
}
