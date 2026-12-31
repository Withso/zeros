import {
  parseCloudWorkspaceLink,
  type CloudWorkspaceLink,
} from "@zeros/protocol/cloud-workspace-link";
import {
  parseCreateLink,
  parseLocalLink,
  type CreateLink,
  type LocalLink,
  type LocalLinkScheme,
} from "@zeros/protocol/local-orchestration";
import { parseComputerLink } from "@zeros/protocol/computer-link";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isChannel, schemeForChannel } from "../../engine/runtime";
import { CHANNEL } from "../config/release-channel";
import { isNativeRuntime, nativeInvoke, nativeListen } from "./runtime";

export type CloudWorkspaceNavigationLink = CloudWorkspaceLink & { chatId?: string };
export type LocalNotificationLink = LocalLink & { kind: "chat" | "workspace"; source: "notification" };
/** A paired computer's workspace key or chat id. `fromLink`: a computer link named it, so it opens only what this device already lists. */
export type RemoteNavigationLink = { kind: "remote"; destination: string; fromLink?: true };
export type NavigationLink = LocalLink | LocalNotificationLink | CloudWorkspaceNavigationLink | CreateLink | RemoteNavigationLink;

let scheme: Promise<LocalLinkScheme> | null = null;
let navigationSubscription: object | null = null;
const inlineNavigation = new Set<(destination: string | NavigationLink) => void>();

/** In-app pills use exactly the passive deep-link route, without another IPC
 * or an OS URL launch (which could open a different release channel). */
export function openLocalLink(destination: string | NavigationLink): void {
  for (const deliver of inlineNavigation) deliver(destination);
}

/** app_info is main's channel, also used by the auth handoff. Build-time
 * CHANNEL is the fallback for browser previews and older native shells. */
export function resolveLocalLinkScheme(): Promise<LocalLinkScheme> {
  return (scheme ??= (async () => {
    try {
      const info = await nativeInvoke<{ channel?: unknown }>("app_info");
      if (isChannel(info?.channel)) return schemeForChannel(info.channel);
    } catch {
      /* Keep this renderer's build channel. */
    }
    return schemeForChannel(CHANNEL);
  })());
}

/** Subscribe before consuming the windowless intent. A live event that races
 * the IPC reply wins; neither malformed nor foreign-channel URLs reach UI. */
export async function onLocalNavigation(
  handler: (link: NavigationLink) => void,
): Promise<() => void> {
  const native = isNativeRuntime();
  const subscription = {};
  navigationSubscription = subscription;
  let active = true;
  const current = () => active && navigationSubscription === subscription;
  let revision = 0;
  let sawLiveEvent = false;
  const deliver = (link: NavigationLink | null) => {
    if (!link) return;
    const ticket = ++revision;
    void resolveLocalLinkScheme().then((expected) => {
      if (current() && ticket === revision && (link.kind === "remote" || link.scheme === expected))
        handler(link);
    });
  };
  const deliverUrl = (value: unknown) => {
    if (typeof value !== "string") return;
    const there = parseComputerLink(value);
    if (there) void resolveLocalLinkScheme().then(expected => { if (there.scheme === expected) deliver({ kind: "remote", destination: there.destination, fromLink: true }); });
    else deliver(parseLocalLink(value) ?? parseCloudWorkspaceLink(value) ?? parseCreateLink(value));
  };
  const deliverInline = (value: string | NavigationLink) => {
    sawLiveEvent = true;
    if (isRemoteDestinationValue(value)) deliver({ kind: "remote", destination: value });
    else if (typeof value === "string") deliverUrl(value);
    else deliver(value);
  };
  inlineNavigation.add(deliverInline);
  const off = native ? await nativeListen<unknown>("local-navigation", (value) => {
    sawLiveEvent = true;
    deliverUrl(value);
  }).catch((error: unknown) => {
    inlineNavigation.delete(deliverInline);
    if (navigationSubscription === subscription) navigationSubscription = null;
    throw error;
  }) : () => {};
  if (!current()) {
    off();
    inlineNavigation.delete(deliverInline);
    return () => {};
  }
  if (native) void nativeInvoke<unknown>("local_navigation_ready")
    .then((value) => {
      if (current() && !sawLiveEvent) deliverUrl(value);
    })
    .catch(() => {});
  return () => {
    active = false;
    off();
    inlineNavigation.delete(deliverInline);
    if (navigationSubscription === subscription) {
      navigationSubscription = null;
      if (native) void nativeInvoke("local_navigation_ready", { ready: false }).catch(
        () => {},
      );
    }
  };
}
