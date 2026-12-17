// One MCP sign-in at a time for the Customize page, with today's flows:
// This computer signs in through the Mac gateway (browser, or the paste-code
// fallback when no browser can open); Myself and the organization sign in
// through the control plane and poll until the browser finishes. Hiding the
// page or unmounting it cancels the flight.

import { useCallback, useEffect, useRef, useState } from "react";

import { shellOpenUrl } from "../../../platform/app";
import {
  bridgeMcpGatewayAuthorize,
  bridgeMcpGatewayBeginAuth,
  bridgeMcpGatewayCancelAuth,
  bridgeMcpGatewayCompleteAuth,
  bridgeMcpGatewayDisconnect,
  bridgeMcpGatewayReconnect,
  type GatewayBackendStatusWire,
} from "../../../platform/bridge/workspace-bridge";
import { runtimeExecutionKey, type RuntimeClient } from "../../../platform/bridge/ws-client";
import { toast } from "../../../shared/ui/primitives/elements";
import { mcpGatewayStatusCache } from "../../../state/read-caches";
import { shouldUseHeadlessMcpAuth } from "../mcp-auth-flow";
import { cancelCloudMcpAuth, cloudMcpAuthStatus, cloudMcpCache, signOutCloudMcp, startCloudMcpAuth, type CloudMcpExtension } from "../mcp-cloud-api";
import { rememberMcpConnection } from "../mcp-connection-status";
import type { RawServer } from "../mcp-server-model";
import type { McpNoBrowserState } from "./mcp-no-browser-sign-in";

/** The account a sign-in is for, as the drawer lists it: its label or address
 * (null before its first sign-in), whether it is the Default, and whether it
 * was just added. */
export interface McpSignInAccount { name: string | null; isDefault: boolean; added?: boolean }

export type McpSignInTarget =
  | { kind: "local"; key: string; name: string; server: RawServer; bridge: RuntimeClient; execution: string; repoRoot?: string; statusKey: string | null;
    /** One of this server's accounts in the local store; none signs in the one it runs with. */
    accountId?: string; account?: McpSignInAccount; onSignedIn?: () => void }
  | { kind: "cloud"; key: string; name: string; ownerKey: string; extension: CloudMcpExtension;
    /** One of the person's accounts on this server; none signs in the Default. */
    accountId?: string; account?: McpSignInAccount };

/** An account other than the Default: what the server answers afterwards is
 * the Default's status, not this sign-in's (Cust-MCP-Accounts #1). */
const otherAccount = (target: McpSignInTarget) => !!target.accountId && target.account?.isDefault !== true;
/** The toast for a sign-in that finished, naming the account when it isn't the Default. */
export function signedInText(target: McpSignInTarget): string {
  if (!otherAccount(target)) return `Signed in to ${target.name}`;
  if (target.account?.name) return `Signed in to ${target.name} as ${target.account.name}`;
  return target.account?.added ? `Account added to ${target.name}` : `Signed in to ${target.name}`;
}

interface Flight {
  target: McpSignInTarget;
  abort: AbortController;
  attemptId?: string;
  awaitingCode?: boolean;
  /** The sign-in page, where the renderer knows it, for Open browser again. */
  url?: string;
}

const message = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
/** The control plane's word for a sign-in that can't work as configured (D33, D34). */
const CLOUD_SIGN_IN_PROBLEMS = new Set(["mcp_oauth_client_required", "mcp_oauth_redirect_refused"]);
const REASON_MESSAGE = {
  client: "This server needs its own OAuth app. Add its client ID under Advanced client identity.",
  redirect: "This server only allows sign-in on this computer.",
} as const;

export function useMcpSignIn(active: boolean) {
  const flight = useRef<Flight | null>(null);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [headless, setHeadless] = useState<McpNoBrowserState | null>(null);
  const [headlessBusy, setHeadlessBusy] = useState(false);
  // The flight's sign-in page is known (cloud, or a pasted-code sign-in).
  const [reopenable, setReopenable] = useState(false);
  // A sign-out in flight holds the one slot too: a sign-in finishing before
  // its late DELETE would lose the new grant (Cust-MCP-Accounts #2).
  const signingOut = useRef(false);
  const [signOutPending, setSignOutPending] = useState(false);

  const settle = useCallback((current: Flight) => {
    if (flight.current !== current) return;
    flight.current = null;
    setSigningIn(null);
    setReopenable(false);
    setHeadless(null);
    setHeadlessBusy(false);
  }, []);

  const cancel = useCallback(() => {
    const current = flight.current;
    if (!current) return;
    current.abort.abort();
    settle(current);
    const { target } = current;
    if (target.kind === "local") {
      if (runtimeExecutionKey(target.bridge.executionIdentity) === target.execution)
        void bridgeMcpGatewayCancelAuth(target.bridge, target.name, target.repoRoot).catch(() => {});
    } else if (current.attemptId) void cancelCloudMcpAuth(target.ownerKey, current.attemptId).catch(() => {});
  }, [settle]);

  // Hidden or unmounted: no flight survives.
  useEffect(() => { if (!active) cancel(); return cancel; }, [active, cancel]);

  const localConnected = (target: Extract<McpSignInTarget, { kind: "local" }>, result: GatewayBackendStatusWire) => {
    // Another account's sign-in finished: the answer is the running account's
    // status, so the server's status is read again rather than taken from it.
    const other = otherAccount(target);
    if (target.statusKey) {
      if (!other) rememberMcpConnection(target.statusKey, target.server, {
        status: result.state === "error" ? "failed" : result.state, stages: [],
        ...(result.state === "connected" ? { toolCount: result.tools?.length ?? result.toolCount, tools: result.tools } : {}),
      });
      mcpGatewayStatusCache.invalidate(target.statusKey);
    }
    target.onSignedIn?.();
    if (result.state === "connected" || other) toast.success(signedInText(target));
    else toast.error(`${target.name}: ${result.detail ?? result.state}`);
  };

  const signIn = useCallback(async (target: McpSignInTarget, options: { browser?: boolean } = {}) => {
    if (!active || flight.current || signingOut.current) return;
    const current: Flight = { target, abort: new AbortController() };
    flight.current = current;
    setSigningIn(target.key);
    const live = () => flight.current === current && !current.abort.signal.aborted;
    try {
      if (target.kind === "local") {
        // `engine`: the engine couldn't open a browser, so it falls back to
        // pasting the code (Cust-MCP-Signin #2); otherwise the person chose it.
        const begin = async (engine: boolean) => {
          const url = await bridgeMcpGatewayBeginAuth(target.bridge, target.name, target.repoRoot, target.accountId);
          if (!live()) return;
          current.awaitingCode = true;
          current.url = url;
          setReopenable(true);
          setHeadless({ server: target.name, url, engine });
          if (options.browser !== false) await shellOpenUrl(url).catch(() => {});
        };
        if (options.browser === false) { await begin(false); return; }
        try {
          const result = await bridgeMcpGatewayAuthorize(target.bridge, target.name, target.repoRoot, target.accountId);
          if (!live()) return;
          localConnected(target, result);
        } catch (error) {
          if (!live()) return;
          // The gateway now says why it failed (D33): read its status again.
          if (target.statusKey) mcpGatewayStatusCache.invalidate(target.statusKey);
          if (!shouldUseHeadlessMcpAuth(error)) throw error;
          await begin(true);
        }
        return;
      }
      const started = await startCloudMcpAuth(target.ownerKey, target.extension, current.abort.signal, target.accountId).catch((error: unknown) => {
        // The saved server now says why; its row moves to Needs attention.
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : null;
        if (typeof code === "string" && CLOUD_SIGN_IN_PROBLEMS.has(code)) cloudMcpCache.invalidate(target.ownerKey);
        throw error;
      });
      current.attemptId = started.attemptId;
      if (!live()) { void cancelCloudMcpAuth(target.ownerKey, started.attemptId).catch(() => {}); return; }
      current.url = started.authorizationUrl;
      setReopenable(true);
      await shellOpenUrl(started.authorizationUrl);
      const expires = Math.min(Date.now() + 10 * 60_000, started.expiresAt);
      while (live() && Date.now() < expires) {
        const result = await cloudMcpAuthStatus(target.ownerKey, started.attemptId, current.abort.signal);
        if (!live()) return;
        if (result.status === "failed") {
          if (result.reason) cloudMcpCache.invalidate(target.ownerKey);
          throw new Error(result.message || (result.reason ? REASON_MESSAGE[result.reason] : "Sign-in could not complete. Try again."));
        }
        if (result.status === "connected") {
          // Another account signing in leaves the server running with the Default.
          if (!otherAccount(target)) rememberMcpConnection(target.ownerKey, target.extension.config, { status: "connected", stages: [] }, target.extension);
          cloudMcpCache.invalidate(target.ownerKey);
          toast.success(signedInText(target));
          return;
        }
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(new Error("Sign-in cancelled")); };
          const timer = setTimeout(() => { current.abort.signal.removeEventListener("abort", abort); resolve(); }, 1500);
          current.abort.signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (live()) throw new Error("Sign-in expired. Try again.");
    } catch (error) {
      if (live()) toast.error(`Couldn’t sign in to ${target.name}: ${message(error, "Try again.")}`);
    } finally {
      if (!current.awaitingCode) settle(current);
    }
  }, [active, settle]);

  const completeHeadless = useCallback(async (code: string) => {
    const current = flight.current;
    if (!current || current.target.kind !== "local" || headlessBusy) return;
    const target = current.target;
    setHeadlessBusy(true);
    try {
      const result = await bridgeMcpGatewayCompleteAuth(target.bridge, target.name, code, target.repoRoot);
      if (flight.current !== current) return;
      localConnected(target, result);
    } catch (error) {
      if (flight.current === current) toast.error(`Couldn’t finish sign-in: ${message(error, "Try again.")}`);
    } finally { settle(current); }
  }, [headlessBusy, settle]);

  /** Retry a failed local server, or a gateway that couldn't start: the
   * gateway of that layer reconnects its backends. */
  const reconnect = useCallback(async (target: Pick<Extract<McpSignInTarget, { kind: "local" }>, "bridge" | "repoRoot" | "statusKey">) => {
    try {
      await bridgeMcpGatewayReconnect(target.bridge, target.repoRoot);
      if (target.statusKey) mcpGatewayStatusCache.invalidate(target.statusKey);
    } catch { toast.error("Couldn’t reconnect MCP servers."); }
  }, []);

  /** Open the sign-in page of the running flight again (Cust-MCP-Add-flows #3). */
  const openAgain = useCallback(() => {
    const url = flight.current?.url;
    if (url) void shellOpenUrl(url).catch(() => toast.error("Couldn’t open the browser. Try again."));
  }, []);

  /** Sign out (Cust-MCP-Accounts #2). This computer forgets its gateway
   * tokens; a Zeros server forgets only the caller's own sign-in. Either way
   * the server stays and needs sign-in again. */
  const signOut = useCallback(async (target: McpSignInTarget) => {
    if (flight.current || signingOut.current) return;
    signingOut.current = true;
    setSignOutPending(true);
    try {
      if (target.kind === "local") {
        await bridgeMcpGatewayDisconnect(target.bridge, target.name, target.repoRoot);
        if (target.statusKey) {
          rememberMcpConnection(target.statusKey, target.server);
          mcpGatewayStatusCache.invalidate(target.statusKey);
        }
      } else {
        await signOutCloudMcp(target.ownerKey, target.extension.id);
        // The connected check is no longer this server's status.
        rememberMcpConnection(target.ownerKey, target.extension.config, undefined, target.extension);
        cloudMcpCache.invalidate(target.ownerKey);
      }
      toast.success(`Signed out of ${target.name}`);
    } catch (error) { toast.error(`Couldn’t sign out: ${message(error, "Try again.")}`); } finally {
      signingOut.current = false;
      setSignOutPending(false);
    }
  }, []);

  return { signingIn, busy: signingIn !== null || headless !== null || signOutPending, headless, headlessBusy, reopenable, signIn, cancel, completeHeadless, reconnect, signOut, openAgain };
}
