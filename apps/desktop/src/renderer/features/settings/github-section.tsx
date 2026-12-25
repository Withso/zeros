import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import type {
  GithubAuthMethod,
  GithubAuthSnapshot,
  GithubCredentialSummary,
} from "@zeros/protocol/github-auth";
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  MoreHorizontal,
  Play,
  RefreshCw,
  Terminal,
  Trash2,
  TriangleAlert,
  Unplug,
} from "lucide-react";

import { Button, GithubIcon, Input } from "../../shared/ui";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { badgeVariants } from "@/renderer/shared/ui/primitives/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { cn } from "@/renderer/shared/ui/cn";
import {
  ghAgentCredentialsUseOwn,
  ghAppCancel,
  ghAuthSnapshot,
  ghMethodDisconnect,
  ghMethodSelect,
  ghPatConnect,
  ghPatRestore,
  ghSettingsReset,
  githubAppErrorReason,
  isGitErrorShape,
  onGithubAppConnected,
  onGithubAppError,
  onGithubCredentialStoreChanged,
} from "../../platform/git";
import { clearGithubAppRestore, connectSettingsGithubApp, githubAppErrorCopy } from "../../platform/bridge/github-app-notifications";
import { shellOpenUrl } from "../../platform/app";
import {
  ghAuthStatusCache,
  GITHUB_READ_MAX_AGE_MS,
} from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { documentIsForeground, observeForeground } from "../../shared/lib/element-activity";
import { useNativeRuntime } from "../../platform/runtime";
import { InlineLoginTerminal } from "./inline-login-terminal";
import {
  githubAccountState,
  githubAccountStatusCopy,
  githubAppConnectOptions,
  githubAutomaticSetup,
  type GithubAccountState,
  githubHealthDetailCopy,
  githubHealthNeedsAttention,
  githubMethodDescription,
  githubMethodLabel,
  githubMethodStatusCopy,
  githubRefreshFailureSnapshot,
  githubSettingsUnreadable,
  shouldShowGithubTopRefresh,
} from "./github-connection-model";
import {
  githubConnectErrorKind,
  trackGithubConnectCompleted,
  trackGithubConnectStarted,
  trackGithubHealthRefreshed,
  trackGithubInstallOpened,
  trackGithubMethodSelected,
} from "../../platform/observability/analytics/github-events";
import { RunStream } from "@/renderer/shared/ui/loading/run-stream";
import { githubAuthSnapshotKey } from "./github-auth-prefetch";
import { useSharedGithub, type GithubSettingsOwner } from "./use-shared-github";
import { SettingsGroup, SettingsList, SettingsRow } from "./settings-ui";
import { GithubWorkspaceMethod, workspaceMethodNames, type GithubPlace } from "./github-workspace-method";
import { GithubOwnComputers } from "./github-own-computers";
import { machineGithubMoved } from "./machine-github-store";
import { cloudGithubAccountLabel, cloudGithubHealthCopy } from "./cloud-github-health";

const METHODS = ["gh-cli", "github-app", "pat"] as const;

const EMPTY_SNAPSHOT: GithubAuthSnapshot = {
  selectedMethod: "gh-cli",
  methods: {
    "gh-cli": {
      method: "gh-cli",
      health: "not-connected",
      configured: false,
      available: true,
    },
    "github-app": {
      method: "github-app",
      health: "not-connected",
      configured: false,
    },
    pat: {
      method: "pat",
      health: "not-connected",
      configured: false,
    },
  },
};

const GITHUB_HEALTH_LABEL: Record<GithubCredentialSummary["health"], string> = {
  connected: "connected",
  "not-connected": "not connected",
  invalid: "revoked by GitHub",
  "not-installed": "app not installed",
  "rate-limited": "rate limited",
  "sso-required": "SAML authorization required",
  suspended: "installation suspended",
  unavailable: "could not be checked",
};

function errorMessage(error: unknown): string {
  if (isGitErrorShape(error)) {
    return error.remediation
      ? `${error.message} ${error.remediation}`
      : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function openUrl(url: string): void {
  void shellOpenUrl(url).catch(() => {
    toast.error("Couldn’t open that link", {
      description: "Open it in your browser instead.",
    });
  });
}

function hasOtherCredential(
  snapshot: GithubAuthSnapshot,
  method: GithubAuthMethod,
): boolean {
  return METHODS.some(
    (candidate) =>
      candidate !== method && snapshot.methods[candidate].configured,
  );
}

function MethodIcon({ method }: { method: GithubAuthMethod }) {
  const Icon =
    method === "gh-cli"
      ? Terminal
      : method === "github-app"
        ? GithubIcon
        : KeyRound;
  return <Icon className="size-4" aria-hidden="true" />;
}

function IdentityBadge({ summary }: { summary: GithubCredentialSummary }) {
  if (!summary.login) return null;
  const warning = summary.health !== "connected";
  return (
    <span
      className={badgeVariants({ variant: warning ? "warning" : "success" })}
    >
      {/* Keep a non-color warning when the unselected row hides its detail. */}
      {warning ? <TriangleAlert aria-hidden="true" /> : null}
      {summary.login}
      {warning ? (
        <span className="sr-only">{` — ${GITHUB_HEALTH_LABEL[summary.health]}`}</span>
      ) : null}
    </span>
  );
}

function HealthDetail({ summary }: { summary: GithubCredentialSummary }) {
  const copy = githubHealthDetailCopy(summary);
  if (copy === null) return null;

  return (
    <div className="text-fg2 flex min-h-8 items-center gap-2 text-xs leading-4.5">
      <TriangleAlert
        className="text-yellow-text size-4 shrink-0"
        aria-hidden="true"
      />
      <span>{copy}</span>
    </div>
  );
}

function AccountStatus({ state, hasToken }: { state: GithubAccountState; hasToken: boolean }) {
  const copy = githubAccountStatusCopy(state, hasToken);
  if (copy === null) return null;
  return (
    <div className="text-fg2 flex min-h-8 items-center gap-2 text-xs leading-4.5">
      {state === "available" ? null : (
        <TriangleAlert className="text-yellow-text size-4 shrink-0" aria-hidden="true" />
      )}
      <span>{copy}</span>
    </div>
  );
}

export function GitHubSection({
  surfaceActive = true,
  title = "GitHub",
  workspaceIdentity = false,
  personalCloud = false,
  owner,
  accountId = owner?.userId,
}: {
  surfaceActive?: boolean;
  title?: React.ReactNode;
  workspaceIdentity?: boolean;
  personalCloud?: boolean;
  owner?: GithubSettingsOwner;
  accountId?: string;
}) {
  const shared = useSharedGithub(owner, surfaceActive);
  const invalidateShared = shared.invalidate;
  const invalidateCloud = useCallback(() => { invalidateShared(); machineGithubMoved(); }, [invalidateShared]);
  const authKey = githubAuthSnapshotKey(accountId);
  const [setup, setSetup] = useState<{
    method: GithubAuthMethod;
    place: GithubPlace | "shared";
  } | null>(null);
  const place = setup?.place ?? "shared";
  const [onboarding, setOnboarding] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [pat, setPat] = useState("");
  const [showPat, setShowPat] = useState(false);
  const [busyMethod, setBusyMethod] = useState<GithubAuthMethod | null>(null);
  const [refreshingMethod, setRefreshingMethod] =
    useState<GithubAuthMethod | null>(null);
  const [appWaiting, setAppWaiting] = useState(false);
  const [appError, setAppError] = useState<string | null>(null);
  // Cancellation invalidates the pending browser handoff before its request resolves.
  const appAttemptRef = useRef(0);
  // Disconnect and Cancel can leave gh-cli selected but unconfigured; do not reopen automatic setup.
  const [autoSetupDismissed, setAutoSetupDismissed] = useState(false);
  const [disconnectAppOpen, setDisconnectAppOpen] = useState(false);
  const [disconnectingScope, setDisconnectingScope] = useState<"this-mac" | "everywhere" | null>(null);
  const disconnectCancelRef = useRef<HTMLButtonElement>(null);
  const disconnectAppTriggerRef = useRef<HTMLButtonElement>(null);

  const connected = useNativeRuntime().ready;
  const connection = useRecoveringRead(
    ghAuthStatusCache,
    surfaceActive ? authKey : null,
    () => ghAuthSnapshot(accountId ? { userId: accountId } : undefined),
    { maxAgeMs: GITHUB_READ_MAX_AGE_MS, connected },
  );
  const hasConfirmedSnapshot = connection.data !== undefined;
  const snapshot = connection.data ?? EMPTY_SNAPSHOT;
  const accountState = githubAccountState(snapshot);
  const settingsUnreadable = githubSettingsUnreadable(connection.error ?? connection.readError);
  const [resettingSettings, setResettingSettings] = useState(false);
  const confirmedCloudMethod = shared.read.readError ? null : shared.read.data?.selectedMethod;

  const refreshSnapshot = useCallback(
    async (method?: GithubAuthMethod, { recheckAccount = false } = {}): Promise<GithubAuthSnapshot | null> => {
      if (method) setRefreshingMethod(method);
      const shown = ghAuthStatusCache.peekSnapshot(authKey).updatedAt;
      try {
        const account = accountId ? { userId: accountId } : {};
        // Bypass deduplication so an explicit App refresh cannot join a probe that skipped inventory.
        let next = await ghAuthSnapshot({
          ...account,
          refreshApp: method === "github-app",
          ...(recheckAccount && { recheckAccount }),
        });
        // Nobody asked for the recheck, so it never puts back what changed here while it was under way.
        if (recheckAccount && ghAuthStatusCache.peekSnapshot(authKey).updatedAt !== shown) next = await ghAuthSnapshot(account);
        ghAuthStatusCache.setData(authKey, next);
        if (method) {
          const summary = next.methods[method];
          trackGithubHealthRefreshed({
            method,
            state: summary.health,
            installationCount: summary.installationCount,
            repositoryCountKnown: summary.repositoryCount !== undefined,
          });
        }
        return next;
      } catch {
        if (method) {
          const prior = ghAuthStatusCache.peekSnapshot(authKey).data;
          if (prior) {
            ghAuthStatusCache.setData(
              authKey,
              githubRefreshFailureSnapshot(prior, method),
            );
          }
        }
        return null;
      } finally {
        if (method) setRefreshingMethod(null);
      }
    },
    [accountId, authKey],
  );

  // D67: the damaged file is kept as a copy; the person then chooses the connection again.
  const resetSettings = useCallback(async () => {
    setResettingSettings(true);
    try {
      const { result } = await ghSettingsReset(accountId);
      await refreshSnapshot();
      if (result === "reset") toast.success("GitHub settings reset", { description: "Choose how to connect GitHub." });
    } catch (error) {
      toast.error("Couldn’t reset GitHub settings", { description: errorMessage(error) });
    } finally {
      setResettingSettings(false);
    }
  }, [accountId, refreshSnapshot]);

  // The account is connected but this Mac has no token for it yet: selecting fetches one, no browser.
  const selectAccountOnMac = useCallback(async () => {
    setBusyMethod("github-app");
    setTerminalOpen(false);
    setSetup(null);
    try {
      ghAuthStatusCache.setData(authKey, await ghMethodSelect("github-app", accountId));
      if (snapshot.selectedMethod !== "github-app") {
        trackGithubMethodSelected({
          method: "github-app",
          previousMethod: snapshot.selectedMethod,
          hadOtherCredential: hasOtherCredential(snapshot, "github-app"),
        });
      }
    } catch (error) {
      toast.error(`Couldn’t use ${githubMethodLabel("github-app")}`, { description: errorMessage(error) });
    } finally {
      setBusyMethod(null);
    }
  }, [snapshot, authKey, accountId]);

  const selectMethod = useCallback(
    async (method: GithubAuthMethod, target: GithubPlace | "shared" = "shared") => {
      if (method === "github-app" && target !== "cloud" && accountState === "available") {
        await selectAccountOnMac();
        return;
      }
      const status = snapshot.methods[method];
      const cloudMethod = owner && method !== "gh-cli" ? shared.read.data?.methods[method] : undefined;
      const configured = target === "cloud" ? cloudMethod?.configured
        : status.configured && (target === "local" || !owner || method === "gh-cli" ||
          (cloudMethod?.configured && cloudMethod.login === status.login));
      if (!configured) {
        setSetup({ method, place: target });
        setTerminalOpen(false);
        return;
      }
      setBusyMethod(method);
      setTerminalOpen(false);
      setSetup(null);
      let changedOnMac = false;
      try {
        const changeCloud = target !== "local" && owner && method !== "gh-cli" && shared.read.data?.selectedMethod !== method;
        if (target !== "cloud" && snapshot.selectedMethod !== method) {
          const next = await ghMethodSelect(method, accountId);
          ghAuthStatusCache.setData(authKey, next);
          changedOnMac = true;
        }
        if (changeCloud)
          await shared.change({ action: "select", method });
        if (!changedOnMac) return;
        trackGithubMethodSelected({
          method,
          previousMethod: snapshot.selectedMethod,
          hadOtherCredential: hasOtherCredential(snapshot, method),
        });
      } catch (error) {
        toast.error(changedOnMac ? "Selected on this Mac. Cloud selection failed." : `Couldn’t use ${githubMethodLabel(method)}`, {
          description: errorMessage(error),
        });
      } finally {
        setBusyMethod(null);
      }
    },
    [snapshot, owner, shared, authKey, accountId, accountState, selectAccountOnMac],
  );

  const finishCliTerminal = useCallback(async () => {
    setTerminalOpen(false);
    try {
      const next = await ghMethodSelect("gh-cli", accountId);
      ghAuthStatusCache.setData(authKey, next);
      setSetup(null);
      trackGithubConnectCompleted({
        method: "gh-cli",
        outcome: "ok",
      });
      if (snapshot.selectedMethod !== "gh-cli") {
        trackGithubMethodSelected({
          method: "gh-cli",
          previousMethod: snapshot.selectedMethod,
          hadOtherCredential: hasOtherCredential(snapshot, "gh-cli"),
        });
      }
      toast.success("GitHub CLI connected", {
        description: next.methods["gh-cli"].login
          ? `Connected as @${next.methods["gh-cli"].login}.`
          : undefined,
      });
    } catch (error) {
      trackGithubConnectCompleted({
        method: "gh-cli",
        outcome: "cancelled",
        errorKind: githubConnectErrorKind(error),
      });
      // The login command may have changed auth before closing; re-probe even when cancelled.
      await refreshSnapshot();
    }
  }, [refreshSnapshot, snapshot, authKey, accountId]);

  const beginCliLogin = useCallback(() => {
    trackGithubConnectStarted({
      method: "gh-cli",
      entryPoint: "settings",
    });
    setTerminalOpen(true);
  }, []);

  const connectPat = useCallback(async () => {
    const token = pat.trim();
    // Enter bypasses the button's disabled state, so guard submissions here too.
    if (token.length < 12 || busyMethod !== null) return;
    trackGithubConnectStarted({
      method: "pat",
      entryPoint: "settings",
    });
    setBusyMethod("pat");
    let savedInCloud = false;
    try {
      let login: string | undefined;
      if (owner && place !== "local") {
        const saved = await shared.change({ action: "pat", token });
        savedInCloud = true;
        login = saved.methods.pat.login;
      }
      if (place !== "cloud") {
        const result = await ghPatConnect(token, accountId);
        login = result.login;
        ghAuthStatusCache.setData(authKey, result.snapshot);
        if (snapshot.selectedMethod !== "pat") {
          trackGithubMethodSelected({
            method: "pat",
            previousMethod: snapshot.selectedMethod,
            hadOtherCredential: hasOtherCredential(snapshot, "pat"),
          });
        }
      }
      setPat("");
      setShowPat(false);
      setSetup(null);
      trackGithubConnectCompleted({ method: "pat", outcome: "ok" });
      toast.success("Personal Access Token saved", {
        description: login ? `Connected as @${login}.` : undefined,
      });
    } catch (error) {
      trackGithubConnectCompleted({
        method: "pat",
        outcome: "error",
        errorKind: githubConnectErrorKind(error),
      });
      toast.error(savedInCloud ? "Token saved in Cloud. Retry to connect this Mac." : "Couldn’t save this Personal Access Token", {
        description: errorMessage(error),
      });
    } finally {
      setBusyMethod(null);
    }
  }, [busyMethod, pat, snapshot, owner, shared, accountId, authKey, place]);

  const connectApp = useCallback(async (options?: {
    forceInstall?: boolean;
    switchAccount?: boolean;
  }) => {
    const attempt = appAttemptRef.current;
    // Open setup before the request so start failures stay visible inline.
    if (options?.forceInstall || options?.switchAccount) setSetup({ method: "github-app", place: "shared" });
    setBusyMethod("github-app");
    setAppError(null);
    const app = snapshot.methods["github-app"];
    const connectOptions = githubAppConnectOptions(
      app,
      options?.forceInstall === true,
    );
    trackGithubConnectStarted({
      method: "github-app",
      entryPoint: "settings",
    });
    try {
      const target = options?.forceInstall || options?.switchAccount ? "shared" : place;
      // A control plane with workspace selection saves Cloud's App from the same grant without
      // selecting it; older ones need the in-memory Cloud PAT restore.
      const keepCloud = target === "local" && !!owner && shared.read.data?.workspaceSelection === true;
      const sharedTarget = keepCloud ? { shared: { ...shared.target(), keepSelection: true as const } }
        : owner && (target !== "local" || confirmedCloudMethod) ? { shared: shared.target() } : {};
      const started = await connectSettingsGithubApp({
        ...connectOptions,
        ...(target === "cloud" ? { preserveSelectedMethod: true } : {}),
        ...sharedTarget,
        ...(options?.switchAccount ? { switchAccount: true } : {}),
        ...("shared" in sharedTarget && personalCloud ? { personalCloud: true } : {}),
      }, !keepCloud && target === "local" && confirmedCloudMethod === "pat");
      if (attempt !== appAttemptRef.current || !started) return;
      if (started.flowKind === "install") {
        trackGithubInstallOpened({
          variantKey: "github.com",
          kind: "new",
        });
      }
      setAppWaiting(true);
    } catch (error) {
      // Cancel already recorded the attempt's outcome; ignore a late failure.
      if (attempt !== appAttemptRef.current) return;
      trackGithubConnectCompleted({
        method: "github-app",
        outcome: "error",
        errorKind: githubConnectErrorKind(error),
      });
      // Show start failures inline; callbacks may fail after Settings closes and use the same reason codes.
      const reason = githubAppErrorReason(error);
      const copy = reason ? githubAppErrorCopy(reason) : null;
      if (reason !== "access_denied") {
        setAppError(
          copy ? `${copy.title}. ${copy.description}` : errorMessage(error),
        );
      }
    } finally {
      setBusyMethod(null);
    }
  }, [snapshot.methods, owner, shared, place, confirmedCloudMethod, personalCloud]);

  const cancelApp = useCallback(async () => {
    const attempt = appAttemptRef.current;
    try {
      if (!(await ghAppCancel()) || attempt !== appAttemptRef.current) return;
    } catch (error) {
      toast.error("Couldn’t cancel GitHub setup", { description: errorMessage(error) });
      return;
    }
    appAttemptRef.current += 1;
    clearGithubAppRestore();
    trackGithubConnectCompleted({
      method: "github-app",
      outcome: "cancelled",
    });
    setAppWaiting(false);
    setAppError(null);
    setSetup(null);
    // Release the chooser immediately; the cancelled request may still be pending.
    setBusyMethod(null);
  }, []);

  // Make retained Settings inert; the app-wide listener still handles the OAuth callback.
  useEffect(() => {
    if (surfaceActive) return;
    appAttemptRef.current += 1;
    setTerminalOpen(false);
    setAppWaiting(false);
    setAppError(null);
    setSetup(null);
    // Reset visibility with the draft so the next pasted token starts masked.
    setPat("");
    setShowPat(false);
    setBusyMethod(null);
    setRefreshingMethod(null);
    setOnboarding(false);
    setDisconnectAppOpen(false);
  }, [surfaceActive]);

  useEffect(() => {
    if (!surfaceActive) return;
    let closed = false;
    const disposers: Array<() => void> = [];
    void Promise.all([
      onGithubAppConnected(() => {
        invalidateCloud();
        setAppWaiting(false);
        setAppError(null);
        setSetup(null);
        void refreshSnapshot();
      }),
      onGithubAppError(() => {
        invalidateCloud();
        // GithubAppNotifications owns the error toast even when Settings is closed.
        setAppWaiting(false);
        void refreshSnapshot();
      }),
      onGithubCredentialStoreChanged(() => {
        void refreshSnapshot();
      }),
    ]).then((next) => {
      if (closed) {
        for (const dispose of next) dispose();
      } else {
        disposers.push(...next);
      }
    });
    return () => {
      closed = true;
      for (const dispose of disposers) dispose();
    };
  }, [refreshSnapshot, surfaceActive, invalidateCloud]);

  // Once each time the window comes back to the front: the account may have connected on another device meanwhile.
  useEffect(() => {
    if (!surfaceActive) return;
    let foreground = documentIsForeground();
    return observeForeground(() => {
      const now = documentIsForeground();
      if (now && !foreground) void refreshSnapshot(undefined, { recheckAccount: true });
      foreground = now;
    });
  }, [refreshSnapshot, surfaceActive]);

  const restorePat = useCallback(async (undoId: string) => {
    try {
      const next = await ghPatRestore(undoId);
      ghAuthStatusCache.setData(authKey, next);
      toast.success("Personal Access Token restored", {
        description: next.methods.pat.login
          ? `Connected as @${next.methods.pat.login}.`
          : "The token is available to Zeros again.",
      });
    } catch (error) {
      toast.error("Couldn’t restore the Personal Access Token", {
        description: errorMessage(error),
      });
    }
  }, [authKey]);

  const removeMethod = useCallback(
    async (method: GithubAuthMethod, scope?: "this-mac" | "everywhere") => {
      setBusyMethod(method);
      try {
        // Even an empty App row may have a shared exchange in flight against this generation.
        // Disconnecting the account's connection from this Mac alone leaves Cloud as it is.
        if (owner && method === "github-app" && !scope)
          await shared.change({ action: "disconnect", method });
        const result = scope ? await ghMethodDisconnect(method, accountId, scope) : await ghMethodDisconnect(method, accountId);
        // The account disconnect ends Personal's Cloud App with it; another organization keeps its own row. It runs
        // second so a failed account disconnect leaves Cloud untouched.
        if (owner && method === "github-app" && scope === "everywhere" && !personalCloud) {
          try {
            await shared.change({ action: "disconnect", method });
          } catch (error) {
            ghAuthStatusCache.setData(authKey, result.snapshot);
            toast.error(`Disconnected from your Zeros account. ${owner.name} still has its GitHub App.`, {
              description: errorMessage(error),
            });
            return;
          }
        }
        ghAuthStatusCache.setData(authKey, result.snapshot);
        setSetup(current => current?.method === method ? null : current);
        if (method === "gh-cli") setTerminalOpen(false);
        if (method === "github-app") setAppWaiting(false);
        if (method === "gh-cli") setAutoSetupDismissed(true);
        if (method === "github-app") {
          toast.info(scope === "everywhere" ? "GitHub App disconnected everywhere" : "GitHub App disconnected", {
            description: "gh CLI auth is now selected.",
          });
        } else if (method === "pat") {
          if (owner) {
            try {
              await shared.change({ action: "disconnect", method });
            } catch (error) {
              toast.error("Token removed from this Mac. Cloud removal is unconfirmed.", {
                description: errorMessage(error),
              });
              return;
            }
          }
          toast.info("Personal Access Token removed", {
            description: "This token is no longer available to Zeros.",
            // Match the toast lifetime to the native undo deadline.
            ...(result.undoExpiresAtMs
              ? {
                  duration: Math.max(0, result.undoExpiresAtMs - Date.now()),
                }
              : {}),
            ...(!owner && result.undoId
              ? {
                  action: {
                    label: "Undo",
                    onClick: () => void restorePat(result.undoId!),
                  },
                }
              : {}),
          });
        } else {
          toast.info("GitHub CLI disconnected", {
            description: "Your GitHub CLI login was left unchanged.",
          });
        }
      } catch (error) {
        toast.error(`Couldn’t remove ${githubMethodLabel(method)}`, {
          description: errorMessage(error),
        });
      } finally {
        setBusyMethod(null);
        setDisconnectAppOpen(false);
      }
    },
    [restorePat, owner, shared, authKey, accountId, personalCloud],
  );

  const disconnectAccountApp = async (scope: "this-mac" | "everywhere") => {
    setDisconnectingScope(scope);
    try {
      await removeMethod("github-app", scope);
    } finally {
      setDisconnectingScope(null);
    }
  };

  const automaticSetup = useMemo(() => {
    return githubAutomaticSetup(snapshot, hasConfirmedSnapshot);
  }, [hasConfirmedSnapshot, snapshot]);
  const visibleSetup =
    setup?.method ?? (workspaceIdentity || autoSetupDismissed ? null : automaticSetup);
  const localMethods = (["github-app", "pat", "gh-cli"] as const).filter(method => method !== "github-app" || accountId);
  const local = snapshot.methods[snapshot.selectedMethod];
  const cloud = shared.read.data;
  const selectedCloud = cloud?.selectedMethod ? cloud.methods[cloud.selectedMethod] : null;
  const firstRun = workspaceIdentity && hasConfirmedSnapshot && localMethods.every(method => {
    const status = snapshot.methods[method];
    return !status.configured && status.health === "not-connected";
  }) && (!owner || (cloud && !cloud.methods.pat.configured && !cloud.methods["github-app"].configured));
  const List = workspaceIdentity ? SettingsList : "div";
  // Stop using GitHub in one place without deleting any saved credential.
  const clearLocal = async () => {
    setBusyMethod(snapshot.selectedMethod);
    try {
      if (snapshot.selectedMethod !== "gh-cli") ghAuthStatusCache.setData(authKey, await ghMethodSelect("gh-cli", accountId));
      ghAuthStatusCache.setData(authKey, (await ghMethodDisconnect("gh-cli", accountId)).snapshot);
    } catch (error) {
      toast.error("Couldn’t stop using GitHub on this Mac", { description: errorMessage(error) });
    } finally { setBusyMethod(null); }
  };
  const [usingOwnLogin, setUsingOwnLogin] = useState(false);
  const switchToOwnLogin = async () => {
    setUsingOwnLogin(true);
    try { ghAuthStatusCache.setData(authKey, await ghAgentCredentialsUseOwn(accountId)); }
    catch (error) { toast.error("Couldn’t switch agents to your own login", { description: errorMessage(error) }); }
    finally { setUsingOwnLogin(false); }
  };
  const clearCloud = async () => {
    setBusyMethod("github-app");
    try { await shared.change({ action: "deselect" }); invalidateCloud(); }
    catch (error) { toast.error("Couldn’t stop using GitHub in Cloud", { description: errorMessage(error) }); }
    finally { setBusyMethod(null); }
  };
  // In the card, each detail is its own divided row; the legacy cards draw their own rule.
  const detailCls = workspaceIdentity ? "flex min-w-0 flex-col gap-2.5"
    : "border-border1 col-[2/4] mt-2.5 flex min-w-0 flex-col gap-2.5 border-t pt-3";

  return (
    <>
      {settingsUnreadable && (
        <SettingsGroup aria-label="GitHub connection">
          <SettingsRow
            label="Can’t read your GitHub settings"
            hint="You’ll choose the connection again"
            leading={<TriangleAlert className="text-yellow-text size-3.5 shrink-0" aria-hidden="true" />}
          >
            <Button size="compact" loading={resettingSettings} onClick={() => void resetSettings()}>
              Reset
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}
      {snapshot.agentCredentials?.notice && (
        <SettingsGroup aria-label="Agent Git login">
          <SettingsRow label="Agent Git login" hint="Agents use your Zeros GitHub method">
            <Button size="compact" loading={usingOwnLogin} disabled={!hasConfirmedSnapshot || busyMethod !== null}
              onClick={() => void switchToOwnLogin()}>Use my own login</Button>
          </SettingsRow>
        </SettingsGroup>
      )}
      {workspaceIdentity && !firstRun && (
        <SettingsGroup title="Workspace identity">
          <GithubWorkspaceMethod place="local" methods={localMethods}
            method={local.configured && localMethods.includes(local.method) ? local.method : null}
            hint={local.login ? `@${local.login}` : "On this Mac"} disabled={!hasConfirmedSnapshot || busyMethod !== null || appWaiting}
            onChoose={method => void selectMethod(method, "local")} onClear={() => void clearLocal()} />
          {owner && <GithubWorkspaceMethod place="cloud" organization={personalCloud ? undefined : owner.name}
            methods={["github-app", "pat"]} method={cloud?.selectedMethod ?? null}
            hint={(cloud?.selectedMethod === "github-app" && cloudGithubAccountLabel(cloud))
              || (selectedCloud?.login ? `@${selectedCloud.login}` : cloud ? "No account in use" : shared.read.readError ? "Cloud method unavailable" : "Loading Cloud method…")}
            disabled={!cloud || !!shared.read.readError || busyMethod !== null || appWaiting}
            onChoose={method => void selectMethod(method, "cloud")}
            onClear={cloud?.workspaceSelection ? () => void clearCloud() : undefined} />}
          <GithubOwnComputers surfaceActive={surfaceActive} />
        </SettingsGroup>
      )}
      {firstRun && !onboarding ? (
        <div><Button variant="primary" onClick={() => {
          setOnboarding(true);
          setSetup({ method: accountId ? "github-app" : "pat", place: "shared" });
        }}><GithubIcon /> Connect GitHub</Button></div>
      ) : <section className="flex flex-col gap-3">
        {workspaceIdentity ? <h2 className="text-fg1 m-0 text-xs font-medium">Authentication methods</h2> : <div>
          <h2 className="text-fg1 m-0 text-xs leading-4.5 font-medium">{title}</h2>
          <p className="text-fg2 mt-0.5 text-xs">
            {owner ? `Connect GitHub for this Mac and cloud workspaces in ${owner.name}.` : "How Zeros signs in to GitHub on this Mac."}
          </p>
        </div>}

        <List
          role="group"
          aria-label="GitHub authentication method"
          aria-busy={connection.loading || undefined}
          className={workspaceIdentity ? undefined : "flex flex-col gap-2"}
        >
          {(workspaceIdentity ? localMethods : METHODS).map((method) => {
            const summary = snapshot.methods[method];
            const selected = snapshot.selectedMethod === method;
            const cloudMethod = method !== "gh-cli" && owner ? shared.read.data?.methods[method] : undefined;
            const settingUp = visibleSetup === method;
            const refreshing = refreshingMethod === method;
            // The workspace layout selects per place, so an unselected method is not stale: refresh only a problem.
            const showTopRefresh = workspaceIdentity
              ? summary.configured && (summary.health === "unavailable" || githubHealthNeedsAttention(summary))
              : shouldShowGithubTopRefresh(summary, selected);
            const actions = (
              <div className="flex items-center gap-1">
                  {showTopRefresh ? (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={refreshing}
                      onClick={() => void refreshSnapshot(method)}
                    >
                      {refreshing ? <RunStream size={16} /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
                      {refreshing ? "Refreshing…" : "Refresh"}
                    </Button>
                  ) : null}

                  {method === "github-app" && accountState === "available" ? (
                    <Button
                      type="button"
                      {...(workspaceIdentity ? { size: "compact" as const } : {})}
                      loading={busyMethod === "github-app"}
                      disabled={!hasConfirmedSnapshot || (busyMethod !== null && busyMethod !== "github-app") || appWaiting}
                      onClick={() => void selectAccountOnMac()}
                    >
                      Use on this Mac
                    </Button>
                  ) : null}
                  {/* A saved App this Mac does not use keeps its menu beside "Use on this Mac". */}
                  {method === "github-app" && accountState === "available" && !summary.configured && !cloudMethod?.configured ? null
                  : method === "github-app" && accountState === "reconnect" && !settingUp ? (
                    <Button
                      type="button"
                      {...(workspaceIdentity ? { size: "compact" as const } : {})}
                      disabled={!hasConfirmedSnapshot || busyMethod !== null || appWaiting}
                      onClick={() => {
                        setSetup({ method: "github-app", place: "shared" });
                        void connectApp();
                      }}
                    >
                      Reconnect
                    </Button>
                  ) : summary.configured || cloudMethod?.configured ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <IconButton
                          ref={method === "github-app" ? disconnectAppTriggerRef : undefined}
                          type="button"
                          size="standard"
                          label={`More actions for ${githubMethodLabel(method)}`}
                        >
                          <MoreHorizontal
                            className="size-4"
                            aria-hidden="true"
                          />
                        </IconButton>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {method === "github-app" &&
                        summary.installationCount === 0 ? (
                          <DropdownMenuItem
                            onSelect={() =>
                              void connectApp({ forceInstall: true })
                            }
                          >
                            <GithubIcon /> Install GitHub App
                          </DropdownMenuItem>
                        ) : method === "github-app" ? (
                          <DropdownMenuItem
                            onSelect={() => {
                              trackGithubInstallOpened({
                                variantKey: "github.com",
                                kind: "reconfigure",
                              });
                              openUrl(
                                "https://github.com/settings/installations",
                              );
                            }}
                          >
                            <GithubIcon /> Configure repositories
                          </DropdownMenuItem>
                        ) : null}
                        {workspaceIdentity && !showTopRefresh && (
                          <DropdownMenuItem disabled={refreshing} onSelect={() => void refreshSnapshot(method)}>
                            <RefreshCw /> Check connection
                          </DropdownMenuItem>
                        )}
                        {method === "github-app" && accountState ? (
                          <DropdownMenuItem onSelect={() => void connectApp({ switchAccount: true })}>
                            <RefreshCw /> Switch GitHub account
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem
                            onSelect={() => {
                              setSetup({ method, place: "shared" });
                              setTerminalOpen(method === "gh-cli");
                            }}
                          >
                            <RefreshCw /> Reconnect / replace
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          className="text-red-text focus:text-red-text"
                          onSelect={() => {
                            if (method === "github-app") {
                              setDisconnectAppOpen(true);
                            } else {
                              void removeMethod(method);
                            }
                          }}
                        >
                          {method === "gh-cli" ? <Unplug /> : <Trash2 />}
                          {method === "gh-cli"
                            ? "Stop using in Zeros"
                            : method === "pat"
                              ? "Remove token"
                              : "Disconnect"}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : workspaceIdentity && !settingUp ? (
                    <Button size="compact" disabled={!hasConfirmedSnapshot || busyMethod !== null || appWaiting} onClick={() => setSetup({ method, place: "shared" })}>Connect</Button>
                  ) : hasConfirmedSnapshot && method === "pat" && !settingUp ? (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() =>
                        openUrl(
                          "https://github.com/settings/personal-access-tokens/new",
                        )
                      }
                    >
                      Create token
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
            );
            const detail = settingUp ? (
                  <div className={detailCls}>
                    {method === "gh-cli" ? (
                      terminalOpen ? (
                        <InlineLoginTerminal
                          ownerId="github"
                          binary="gh"
                          args={["auth", "login", "--hostname", "github.com"]}
                          unsetEnv={["GH_TOKEN", "GITHUB_TOKEN"]}
                          onClose={() => void finishCliTerminal()}
                        />
                      ) : (
                        <div className="border-border1 flex flex-col gap-2.5 rounded-md border p-3">
                          <h3 className="text-fg1 m-0 text-xs font-medium">
                            Sign in with GitHub CLI
                          </h3>
                          <p className="text-fg2 m-0 text-xs">
                            Run gh auth login here.
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              onClick={beginCliLogin}
                            >
                              <Play className="size-3.5" aria-hidden="true" />
                              Run gh auth login
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => openUrl("https://cli.github.com/")}
                            >
                              Install GitHub CLI
                              <ExternalLink
                                className="size-3.5"
                                aria-hidden="true"
                              />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => {
                                setSetup(null);
                                setAutoSetupDismissed(true);
                              }}
                            >
                              Cancel
                            </Button>
                          </div>
                        </div>
                      )
                    ) : method === "github-app" ? (
                      <div className="border-border1 flex flex-col gap-2.5 rounded-md border p-3">
                        <h3 className="text-fg1 m-0 text-xs font-medium">
                          {appWaiting
                            ? "Finish on GitHub"
                            : "Connect GitHub App"}
                        </h3>
                        <p className="text-fg2 m-0 text-xs">
                          {appWaiting
                            ? "Finish on GitHub, then choose Open Zeros."
                            : workspaceIdentity && owner && place === "shared"
                            ? "Authorizing selects GitHub App for Local and Cloud. You can change either method afterwards."
                            : "Authorize Zeros in your browser."}
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          {appWaiting ? (
                            <Button
                              type="button"
                              disabled={refreshing}
                              onClick={() => void refreshSnapshot("github-app")}
                            >
                              {refreshing ? <RunStream size={16} /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
                              Refresh
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              loading={busyMethod === "github-app"}
                              onClick={() => void connectApp()}
                            >
                              Open GitHub
                              <ExternalLink
                                className="size-3.5"
                                aria-hidden="true"
                              />
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={cancelApp}
                          >
                            Cancel
                          </Button>
                        </div>
                        {appError ? (
                          <p
                            role="alert"
                            className="text-yellow-text m-0 flex items-start gap-1.5 text-xs"
                          >
                            <TriangleAlert
                              className="mt-0.5 size-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            {appError}
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      <div className="border-border1 flex flex-col gap-2.5 rounded-md border p-3">
                        <div className="flex items-center justify-between gap-3">
                          <h3 className="text-fg1 m-0 text-xs font-medium">
                            Connect with a Personal Access Token
                          </h3>
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() =>
                              openUrl(
                                "https://github.com/settings/personal-access-tokens/new",
                              )
                            }
                          >
                            Create token
                            <ExternalLink
                              className="size-3.5"
                              aria-hidden="true"
                            />
                          </Button>
                        </div>
                        <p className="text-fg2 m-0 text-xs">
                          {workspaceIdentity && owner && place === "shared"
                            ? "Saving this token selects it for Local and Cloud. You can change either method afterwards."
                            : "Use a fine-grained token for your repositories."}
                        </p>
                        <div className="flex items-center gap-2">
                          <div className="relative min-w-0 flex-1">
                            <Input
                              type={showPat ? "text" : "password"}
                              value={pat}
                              autoComplete="off"
                              placeholder="github_pat_…"
                              aria-label="Personal access token"
                              className="pr-10 font-mono text-xs"
                              onChange={(event) => setPat(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") void connectPat();
                              }}
                            />
                            <Tooltip
                              label={showPat ? "Hide token" : "Show token"}
                            >
                              <button
                                type="button"
                                className="text-fg2 hover:text-fg1 absolute inset-y-0 right-2 flex items-center"
                                aria-label={
                                  showPat ? "Hide token" : "Show token"
                                }
                                onClick={() => setShowPat((value) => !value)}
                              >
                                {showPat ? (
                                  <EyeOff
                                    className="size-4"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Eye className="size-4" aria-hidden="true" />
                                )}
                              </button>
                            </Tooltip>
                          </div>
                          <Button
                            type="button"
                            loading={busyMethod === "pat"}
                            disabled={pat.trim().length < 12}
                            onClick={() => void connectPat()}
                          >
                            Validate & save
                          </Button>
                        </div>
                        <div>
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() => {
                              setPat("");
                              // Keep the next pasted token masked.
                              setShowPat(false);
                              setSetup(null);
                            }}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : method === "github-app" && accountState && githubAccountStatusCopy(accountState, summary.configured) ? (
                  <div className={detailCls}>
                    <AccountStatus state={accountState} hasToken={summary.configured} />
                    {selected && summary.configured && <HealthDetail summary={summary} />}
                  </div>
                ) : selected && !(workspaceIdentity && summary.health === "connected") &&
                  // An unavailable probe can be unconfigured but still needs a diagnosis.
                  (summary.configured || summary.health !== "not-connected") ? (
                  <div className={detailCls}>
                    {summary.health === "connected" ? (
                      <div className="text-fg2 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="flex items-center gap-2">
                          <CheckCircle2
                            className="text-green-text size-3.5"
                            aria-hidden="true"
                          />
                          {githubMethodStatusCopy(summary)}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          disabled={refreshing}
                          onClick={() => void refreshSnapshot(method)}
                        >
                          {refreshing ? <RunStream size={16} /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
                          {refreshing ? "Refreshing…" : "Refresh"}
                        </Button>
                      </div>
                    ) : (
                      <>
                        <HealthDetail summary={summary} />
                        {method === "github-app" &&
                        summary.health === "not-installed" ? (
                          <div>
                            <Button
                              type="button"
                              loading={busyMethod === "github-app"}
                              onClick={() =>
                                void connectApp({ forceInstall: true })
                              }
                            >
                              Install GitHub App
                              <ExternalLink
                                className="size-3.5"
                                aria-hidden="true"
                              />
                            </Button>
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null;
            if (workspaceIdentity) {
              const hint = method === "gh-cli"
                ? summary.login ? `@${summary.login} on this Mac` : "Local only"
                : summary.login ? `@${summary.login}` : cloudMethod?.login ? `@${cloudMethod.login}`
                : method === "github-app" && snapshot.account?.login && accountState !== "not-connected" ? `@${snapshot.account.login}`
                : "Not connected";
              return <React.Fragment key={method}>
                <SettingsRow label={workspaceMethodNames[method]} hint={hint} leading={<MethodIcon method={method} />}>
                  {actions}
                </SettingsRow>
                {!selected && summary.health !== "not-connected" && <HealthDetail summary={summary} />}
                {cloudMethod?.configured && cloudMethod.health !== "connected" && (
                  <p className="text-fg2 m-0 text-xs">Cloud · {cloudGithubHealthCopy[cloudMethod.health]}</p>
                )}
                {detail}
              </React.Fragment>;
            }
            return (
              <div
                key={method}
                className={cn(
                  "border-border2 relative grid grid-cols-[20px_minmax(0,1fr)_auto] items-start gap-2.5 rounded-xl border p-3.5 transition-colors duration-fast ease-out",
                  selected
                    ? "bg-bg1-hover"
                    : "bg-bg1 hover:border-border3 hover:bg-bg1-hover",
                  githubHealthNeedsAttention(summary) &&
                    "border-yellow-text/30",
                )}
              >
                <input
                  className="border-border4 hover:border-fg3 checked:border-inverted-bg checked:bg-inverted-fg focus-visible:border-accent mt-px size-4 appearance-none rounded-full border transition-[background-color,border-color,box-shadow] duration-fast ease-out checked:shadow-[inset_0_0_0_4px_var(--inverted-bg)] focus-visible:outline-none"
                  type="radio"
                  name="github-auth-method"
                  value={method}
                  checked={selected}
                  aria-label={githubMethodLabel(method)}
                  onChange={() => void selectMethod(method)}
                  disabled={busyMethod !== null || !hasConfirmedSnapshot || (!!owner && method !== "gh-cli" && !shared.read.data)}
                />

                <button
                  type="button"
                  // Only the radio is a tab stop; keep the badge and description exposed to assistive tech.
                  tabIndex={-1}
                  className="min-w-0 cursor-pointer text-left"
                  onClick={() => void selectMethod(method)}
                  disabled={busyMethod !== null || !hasConfirmedSnapshot || (!!owner && method !== "gh-cli" && !shared.read.data)}
                >
                  <span className="text-fg1 flex items-center gap-2 text-xs leading-4.5 font-medium">
                    <MethodIcon method={method} />
                    {githubMethodLabel(method)}
                    {method === "gh-cli" && " · Local only"}
                  </span>
                  {summary.configured && summary.login ? (
                    <span className="mt-2 flex flex-wrap items-center gap-2">
                      <IdentityBadge summary={summary} />
                    </span>
                  ) : (
                    <span className="text-fg3 mt-0.5 block text-3xxs leading-4">
                      {!hasConfirmedSnapshot
                        ? githubMethodDescription(method)
                        : method === "gh-cli" && summary.available
                          ? "GitHub CLI is installed · sign-in required"
                          : githubMethodDescription(method)}
                    </span>
                  )}
                </button>

                {cloudMethod && (
                  <span className="text-fg2 col-start-2 row-start-2 text-xs">
                    {cloudMethod.configured ? `Cloud · ${(method === "github-app" && cloudGithubAccountLabel(shared.read.data)) || (cloudMethod.login ?? "Connected")}${shared.read.data?.selectedMethod === method ? " · Selected" : ""}` : "Cloud · Disconnected"}
                    {cloudMethod.configured && cloudMethod.health !== "connected" && ` · ${cloudGithubHealthCopy[cloudMethod.health]}`}
                  </span>
                )}

                {actions}
                {detail}
              </div>
            );
          })}
        </List>

        {!workspaceIdentity && (
          <p className="text-fg3 m-0 text-3xxs leading-4">
            Switching keeps your other credentials.
          </p>
        )}

        {shared.read.error && owner && (
          <div className="text-fg2 text-xs" role="alert">
            {shared.read.error.message} <Button variant="ghost" onClick={shared.read.refresh}>Refresh</Button>
          </div>
        )}
        {connection.error && !connection.data && !settingsUnreadable ? (
          <div className="bg-bg1-raised text-fg2 flex items-start gap-2.5 rounded-md px-3 py-2.5 text-xs">
            <TriangleAlert
              className="text-yellow-text mt-0.5 size-3.5 shrink-0"
              aria-hidden="true"
            />
            Couldn’t load GitHub authentication settings.
            <Button
              type="button"
              variant="ghost"
              className="ml-auto shrink-0"
              disabled={connection.loading}
              onClick={() => connection.refresh()}
            >
              Try again
            </Button>
          </div>
        ) : null}
      </section>}

      <Dialog open={disconnectAppOpen} onOpenChange={setDisconnectAppOpen}>
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            disconnectCancelRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // The dialog's menu item is gone; return focus to its trigger only while Settings is active.
            if (surfaceActive) disconnectAppTriggerRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Disconnect GitHub App?</DialogTitle>
            <DialogDescription>
              {accountState
                ? "This Mac switches to gh CLI. Everywhere also disconnects your other Macs and Cloud. "
                : owner ? `Disconnect the GitHub App on this Mac and in ${owner.name}. ` : "Zeros will use gh CLI instead. "}
              The app stays installed on GitHub.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              ref={disconnectCancelRef}
              type="button"
              variant="ghost"
              onClick={() => setDisconnectAppOpen(false)}
            >
              Cancel
            </Button>
            {accountState ? (
              <>
                <Button
                  type="button"
                  variant="destructive-secondary"
                  loading={disconnectingScope === "this-mac"}
                  disabled={busyMethod === "github-app"}
                  onClick={() => void disconnectAccountApp("this-mac")}
                >
                  This Mac
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  loading={disconnectingScope === "everywhere"}
                  disabled={busyMethod === "github-app"}
                  onClick={() => void disconnectAccountApp("everywhere")}
                >
                  Everywhere
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="destructive"
                loading={busyMethod === "github-app"}
                onClick={() => void removeMethod("github-app")}
              >
                Disconnect
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
