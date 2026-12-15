import React, { useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { MoreVertical, RefreshCw } from "lucide-react";
import {
  RadioGroup,
  RadioGroupItem,
} from "../../shared/ui/primitives/radio-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import type { BrowserSubscriptionProvider } from "@zeros/protocol/provider-auth";
import { Button, Input } from "../../shared/ui";
import { DialogBody, DialogFooter } from "../../shared/ui/primitives/dialog";
import { useNativeRuntime } from "../../platform/runtime";
import { connectedAccountLabel } from "./connection-methods";
import { useSubscriptionStatus } from "./use-subscription-status";
import {
  cancelSubscription,
  changeSubscriptionAccount,
  connectSubscription,
  submitSubscriptionCode,
} from "./subscription-connection";

export const SUBSCRIPTION_NAMES = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
} as const;
const unchanged = async () => {};

export function SubscriptionConnectionPanel({
  provider,
  surfaceActive,
  onChanged = unchanged,
  dialogFooter = false,
}: {
  provider: BrowserSubscriptionProvider;
  surfaceActive: boolean;
  onChanged?: () => Promise<unknown>;
  dialogFooter?: boolean;
}) {
  const Actions = dialogFooter ? DialogFooter : "div";
  const Body = dialogFooter ? DialogBody : "div";
  const native = useNativeRuntime().ready;
  const read = useSubscriptionStatus(provider, surfaceActive);
  const status = read.data;
  const name = SUBSCRIPTION_NAMES[provider];
  const codeId = React.useId();
  const [showCode, setShowCode] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [changingAccount, setChangingAccount] = useState(false);
  const [accountMenu, setAccountMenu] = useState<string | null>(null);
  const surface = useMemo(
    () => ({ provider, surfaceActive }),
    [provider, surfaceActive],
  );
  const currentSurface = useRef<object | null>(surface);
  currentSurface.current = surface;
  useEffect(() => {
    currentSurface.current = surface;
    setChangingAccount(false);
    setSubmitting(false);
    return () => {
      currentSurface.current = null;
    };
  }, [surface]);
  const changeAccount = async (id: string, remove = false) => {
    if (!surfaceActive || changingAccount) return;
    setChangingAccount(true);
    setError(undefined);
    try {
      await changeSubscriptionAccount({
        provider,
        action: remove ? "remove-account" : "select-account",
        accountId: id,
      });
      if (currentSurface.current === surface) await onChanged();
    } catch {
      if (currentSurface.current === surface)
        setError("Could not change the account. Refresh and try again.");
    } finally {
      if (currentSurface.current === surface) setChangingAccount(false);
    }
  };
  const notified = useRef<string>();
  useEffect(() => {
    if (
      !surfaceActive ||
      !status?.attemptId ||
      status.state === "connecting" ||
      notified.current === status.attemptId
    )
      return;
    notified.current = status.attemptId;
    void onChanged().catch(() => {});
  }, [onChanged, status, surfaceActive]);
  useEffect(() => {
    setAccountMenu(null);
    setCode("");
    setShowCode(false);
    setError(undefined);
  }, [provider, status?.attemptId, status?.canSubmitCode, surfaceActive]);
  const act = async (action: "connect" | "cancel", accountId?: string) => {
    if (!surfaceActive || !native) return;
    setError(undefined);
    try {
      if (action === "connect") await connectSubscription(provider, accountId);
      else if (action === "cancel") await cancelSubscription(provider);
    } catch {
      if (currentSurface.current === surface)
        setError("Could not update the connection. Refresh and try again.");
    }
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!status?.attemptId || submitting || !code.trim()) return;
    const value = code.trim();
    setCode("");
    setSubmitting(true);
    setError(undefined);
    try {
      await submitSubscriptionCode(status.attemptId, value);
    } catch {
      if (currentSurface.current === surface)
        setError(
          "The sign-in code could not be submitted. Refresh the connection and try again.",
        );
    } finally {
      if (currentSurface.current === surface) setSubmitting(false);
    }
  };
  return (
    <section
      className={dialogFooter ? "flex flex-col" : "flex flex-col gap-3"}
      aria-label={`${name} subscription connection`}
    >
      <Body className="flex flex-col gap-3">
        <p className="text-fg1 text-sm" role="status">
          {status?.state === "connected"
            ? connectedAccountLabel("account", status.email)
            : status?.state === "connecting"
              ? provider === "claude" && status.canSubmitCode
                ? "If the browser gives you a sign-in code, paste it here. Sign-in expires after 5 minutes."
                : "Complete sign-in in your browser. Sign-in expires after 5 minutes."
              : status?.state === "expired"
                ? `Your ${name} connection expired. Sign in again.`
                : `Sign in through ${provider === "codex" ? "ChatGPT" : name} to use your subscription`}
        </p>
        {!!status?.accounts?.length && (
          <RadioGroup
            aria-label={`${name} accounts`}
            value={status.activeAccountId ?? ""}
            disabled={
              !surfaceActive || changingAccount || status.state === "connecting"
            }
            onValueChange={(id) => void changeAccount(id)}
            className="ml-6 gap-1"
          >
            {status.accounts.map((account, index) => {
              const label = account.email ?? `Account ${index + 1}`;
              const disabled =
                !surfaceActive ||
                changingAccount ||
                status.state === "connecting";
              return (
                <div
                  key={account.id}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-1"
                >
                  <RadioGroupItem
                    value={account.id}
                    className="[&>span:last-child]:min-w-0 [&>span:last-child]:truncate"
                    label={`${label}${account.plan ? ` · ${account.plan}` : ""}${account.state !== "connected" ? " · Sign in required" : ""}`}
                  />
                  <div className="flex items-center gap-1">
                    {account.state !== "connected" && (
                      <Button
                        variant="secondary"
                        disabled={!native || disabled}
                        aria-label={`Sign in to ${label}`}
                        onClick={() => void act("connect", account.id)}
                      >
                        Sign in
                      </Button>
                    )}
                    <DropdownMenu
                      open={surfaceActive && accountMenu === account.id}
                      onOpenChange={(open) =>
                        setAccountMenu(open ? account.id : null)
                      }
                    >
                      <DropdownMenuTrigger asChild>
                        <IconButton
                          size="standard"
                          disabled={disabled}
                          label={`Account options for ${label}`}
                        >
                          <MoreVertical className="size-4" aria-hidden="true" />
                        </IconButton>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          className="text-red-text focus:text-red-text"
                          disabled={disabled}
                          onSelect={() => void changeAccount(account.id, true)}
                        >
                          Disconnect
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              );
            })}
          </RadioGroup>
        )}
        {(error || status?.error || read.error) && (
          <div className="flex flex-col gap-1 text-fg2 text-xs" role="alert">
            <p>
              {error ??
                status?.error ??
                "Could not check the connection. Try refreshing."}
            </p>
            {!error && status?.error && status.errorReason && (
              <p>
                {name} said: {status.errorReason}
              </p>
            )}
          </div>
        )}
        {!native && (
          <p className="text-fg2 text-xs">
            Open the Zeros desktop app to connect this device.
          </p>
        )}
        {provider === "claude" &&
          status?.state === "connecting" &&
          status.canSubmitCode &&
          !showCode && (
            <Button
              variant="ghost"
              className="self-start"
              onClick={() => setShowCode(true)}
            >
              Use a sign-in code
            </Button>
          )}
        {provider === "claude" &&
          showCode &&
          status?.state === "connecting" &&
          status.canSubmitCode && (
            <form
              className="flex flex-col gap-2"
              onSubmit={(event) => void submit(event)}
            >
              <div className="flex items-center gap-2">
                <Input
                  id={codeId}
                  aria-label="Claude sign-in code"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={4096}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
                <Button
                  type="submit"
                  disabled={submitting || !code.trim()}
                >
                  Submit code
                </Button>
              </div>
            </form>
          )}
      </Body>
      <Actions className={dialogFooter ? undefined : "flex items-center gap-2"}>
        <Button
          variant="secondary"
          disabled={
            !native || !surfaceActive || read.loading || changingAccount
          }
          onClick={() =>
            void act(status?.state === "connecting" ? "cancel" : "connect")
          }
        >
          {status?.state === "connecting"
            ? "Cancel sign-in"
            : status?.accounts?.length || status?.state === "connected"
              ? "Add account"
              : "Connect via subscription"}
        </Button>
        <IconButton
          size="standard"
          disabled={!native || !surfaceActive || read.refreshing}
          onClick={read.refresh}
          label={`Refresh ${name} subscription`}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
        </IconButton>
      </Actions>
    </section>
  );
}
