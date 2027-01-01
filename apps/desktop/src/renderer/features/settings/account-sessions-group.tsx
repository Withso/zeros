import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Globe2, Laptop, LogOut, Monitor, Smartphone } from "lucide-react";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { badgeVariants } from "../../shared/ui/primitives/badge";
import { Button } from "../../shared/ui/primitives/button";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { useCachedRead } from "../../state/use-cached-read";
import {
  controlPlane,
  ControlPlaneError,
  type AccountSession,
} from "../team/control-plane";
import { SettingsGroup, SettingsRow } from "./settings-ui";

const cache = new KeyedAsyncCache<{ sessions: AccountSession[] }>({
  maxEntries: 8,
});
let requested: string | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function requestAccountSessions(key: string): void {
  cache.invalidate(key);
  requested = key;
  for (const listener of listeners) listener();
}

const sessionsGroup = {
  title: "Sessions and devices",
  "aria-label": "Sessions and devices",
  description: "Last seen updates at most once every 15 minutes.",
};
const sessionKinds = {
  web: { label: "Web", Icon: Globe2 },
  desktop: { label: "Mac", Icon: Laptop },
  computer: { label: "Computer", Icon: Monitor },
  ios: { label: "iOS", Icon: Smartphone },
  android: { label: "Android", Icon: Smartphone },
  windows: { label: "Windows", Icon: Monitor },
  linux: { label: "Linux", Icon: Monitor },
  unknown: { label: "Other", Icon: Monitor },
};
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
function SessionTime({ value }: { value: string }) {
  return <time dateTime={value}>{dateFormat.format(new Date(value))}</time>;
}

export function AccountSessionsGroup({
  active,
  sessionKey,
  signOut,
  signOutEverywhere,
}: {
  active: boolean;
  sessionKey: string | null;
  signOut: () => Promise<void>;
  signOutEverywhere: () => Promise<void>;
}) {
  const read = useCachedRead(
    cache,
    sessionKey,
    controlPlane.listAccountSessions,
    { enabled: active },
  );
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const group = useRef<HTMLElement>(null);
  const target = useSyncExternalStore(subscribe, () => requested);
  useLayoutEffect(() => {
    if (!active || !target || sessionKey !== target) return;
    requested = null;
    for (const listener of listeners) listener();
    group.current?.scrollIntoView({ block: "start" });
  }, [active, sessionKey, target]);
  if (!sessionKey) return null;

  async function run(
    key: string,
    action: () => Promise<unknown>,
    refresh = false,
  ) {
    if (pending || !active || !sessionKey) return;
    setPending(key);
    setActionError(null);
    try {
      await action();
    } catch (error) {
      if (error instanceof ControlPlaneError && error.status === 429) {
        setActionError(key === "others"
          ? "Wait a minute before trying again."
          : "Wait a minute, then try again or choose “Sign out other sessions”.");
      } else {
        setActionError(error instanceof Error ? error.message : "Could not sign out. Try again.");
      }
    } finally {
      if (refresh) cache.invalidate(sessionKey);
      setPending(null);
    }
  }

  // A device row can land under the pointer where a bulk action used to be.
  if (!read.data && !read.error) {
    return (
      <SettingsGroup groupRef={group} {...sessionsGroup}>
        <div
          role="status"
          aria-label="Loading sessions"
          aria-busy="true"
          className="flex flex-col gap-2"
        >
          <SkeletonLine className="w-32" />
          <SkeletonLine className="w-48" />
        </div>
      </SettingsGroup>
    );
  }

  const disabled = pending !== null || !active || read.refreshing;
  const localButton = (
    <Button
      variant="secondary"
      aria-label="Sign out on this device"
      loading={pending === "current"}
      disabled={disabled}
      onClick={() => run("current", signOut)}
    >
      <LogOut size={14} /> Sign out
    </Button>
  );
  return (
    <SettingsGroup groupRef={group} {...sessionsGroup}>
      {read.data?.sessions.map((session) => {
        const { label, Icon } =
          sessionKinds[session.computer ? "computer" : session.kind] ?? sessionKinds.unknown;
        return (
          <SettingsRow
            key={session.id}
            leading={
              <Icon size={16} className="text-fg2 shrink-0" aria-hidden />
            }
            label={
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="break-words">{session.name}</span>
                {session.isCurrent && (
                  <span className={badgeVariants()}>This device</span>
                )}
              </span>
            }
            hint={
              <>
                <span className="block">
                  {label} · Signed in <SessionTime value={session.signedInAt} />
                </span>
                <span className="block">
                  Last seen <SessionTime value={session.lastSeenAt} />
                </span>
              </>
            }
          >
            {session.isCurrent ? (
              localButton
            ) : (
              <Button
                variant="secondary"
                aria-label={`Sign out ${session.name}`}
                loading={pending === session.id}
                disabled={disabled}
                onClick={() =>
                  run(
                    session.id,
                    () =>
                      controlPlane.revokeAccountSession(sessionKey, session.id),
                    true,
                  )
                }
              >
                Sign out
              </Button>
            )}
          </SettingsRow>
        );
      })}
      {read.error && (
        <SettingsRow
          label={
            <span role="alert">
              {read.error instanceof ControlPlaneError &&
              read.error.status === 401
                ? "Sign in again to view sessions."
                : "Couldn’t load sessions."}
            </span>
          }
        >
          <Button
            variant="secondary"
            disabled={disabled}
            onClick={read.refresh}
          >
            Retry
          </Button>
        </SettingsRow>
      )}
      {actionError && (
        <div role="alert" className="text-red-text text-xs">
          {actionError}
        </div>
      )}
      {!read.data?.sessions.some((session) => session.isCurrent) && (
        <SettingsRow label="This device">{localButton}</SettingsRow>
      )}
      <SettingsRow label="Other sessions" hint="Keep this device signed in.">
        <Button
          variant="secondary"
          disabled={disabled}
          loading={pending === "others"}
          onClick={() =>
            run(
              "others",
              () => controlPlane.revokeOtherAccountSessions(sessionKey),
              true,
            )
          }
        >
          Sign out other sessions
        </Button>
      </SettingsRow>
      <SettingsRow label="Sign out everywhere" hint="Signs out every device.">
        <Button
          variant="destructive-secondary"
          loading={pending === "all"}
          disabled={disabled}
          onClick={() => run("all", signOutEverywhere)}
        >
          <LogOut size={14} /> Sign out everywhere
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
