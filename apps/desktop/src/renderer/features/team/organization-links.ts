import { formatCloudWorkspacePagePath, parseCloudWorkspacePagePath } from "@zeros/protocol/cloud-workspace-link";
import { isWorkspaceLinkSession, type WorkspaceAddress } from "@zeros/protocol/local-orchestration";
const DEFAULT_APP_BASE_URL = "https://app.zeros.build";

/** This channel's web app; each release build sets its own origin. */
export const APP_BASE_URL =
  (import.meta.env.VITE_APP_BASE_URL as string | undefined) ||
  DEFAULT_APP_BASE_URL;

/** A Zeros Dev preview is addressed at `/p/<slot>/<lease>`; its web app router
 * selects that preview from the same path prefix, then redirects without it. */
const PREVIEW_ROUTER_PATH = /^\/p\/zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/;

export function previewRouterPath(controlPlaneUrl: string | null | undefined): string {
  try {
    const path = new URL(controlPlaneUrl ?? "").pathname.replace(/\/+$/, "");
    return PREVIEW_ROUTER_PATH.test(path) ? path : "";
  } catch {
    return "";
  }
}

const ROUTER_PATH = previewRouterPath(import.meta.env.VITE_CONTROL_PLANE_URL as string | undefined);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The configured web origin, never a non-web scheme from build configuration. */
function appOrigin(appBaseUrl: string | null | undefined, routerPath: string): URL {
  let base: URL;
  try {
    base = new URL(appBaseUrl?.trim() || DEFAULT_APP_BASE_URL);
    if (base.protocol !== "https:" && base.protocol !== "http:") {
      throw new Error("Dashboard URL must use HTTP(S)");
    }
  } catch {
    base = new URL(DEFAULT_APP_BASE_URL);
  }
  base.pathname = routerPath + "/";
  base.search = "";
  base.hash = "";
  return base;
}

export function organizationDashboardUrl(
  appBaseUrl: string | null | undefined,
  options: {
    organizationId?: string;
    section?: "general" | "members" | "teams" | "api-keys" | "billing" | "profile";
    action?: "create-organization";
  } = {},
  routerPath = ROUTER_PATH,
): string {
  const base = appOrigin(appBaseUrl, routerPath);
  if (options.organizationId) {
    base.searchParams.set("organization", options.organizationId);
  }
  if (options.section) base.searchParams.set("section", options.section);
  if (options.action) base.searchParams.set("action", options.action);
  return base.toString();
}

/** A cloud workspace's shareable page by its organization's slug and its
 * permanent number: `<app>/<slug>/w/<n>`, and a chat in it with
 * `?session=<chat id>`, the query its desktop link carries too. */
export function numberedCloudWorkspacePageUrl(
  appBaseUrl: string | null | undefined,
  address: WorkspaceAddress,
  session?: string | null,
  routerPath = ROUTER_PATH,
): string {
  const base = appOrigin(appBaseUrl, routerPath);
  base.pathname = routerPath + formatCloudWorkspacePagePath(address);
  if (session != null) {
    if (!isWorkspaceLinkSession(session)) throw new Error("Invalid chat id for a link.");
    base.search = `?session=${encodeURIComponent(session)}`;
  }
  return base.toString();
}

/** Where this channel's numbered workspace pages start: origin and router path. */
export function numberedCloudWorkspacePagePrefix(
  appBaseUrl: string | null | undefined,
  routerPath = ROUTER_PATH,
): string {
  return appOrigin(appBaseUrl, routerPath).origin + routerPath;
}

/** The address a copied page names, and its chat: exactly this channel's
 * `<app>/<slug>/w/<n>`, with no query but `?session=<chat id>`. */
export function parseNumberedCloudWorkspacePageUrl(
  appBaseUrl: string | null | undefined,
  url: string,
  routerPath = ROUTER_PATH,
): { address: WorkspaceAddress; session: string | null } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const prefix = numberedCloudWorkspacePagePrefix(appBaseUrl, routerPath);
  if (parsed.origin + parsed.pathname.slice(0, routerPath.length) !== prefix || parsed.username || parsed.password || parsed.hash)
    return null;
  const address = parseCloudWorkspacePagePath(parsed.pathname.slice(routerPath.length));
  if (!address) return null;
  if (!parsed.search) return { address, session: null };
  const keys = [...parsed.searchParams.keys()];
  const session = parsed.searchParams.get("session");
  return keys.length === 1 && keys[0] === "session" && isWorkspaceLinkSession(session)
    ? { address, session }
    : null;
}

/** A cloud workspace's web page by id (the older form), which offers Open in Zeros. */
export function cloudWorkspacePageUrl(
  appBaseUrl: string | null | undefined,
  workspaceId: string,
  routerPath = ROUTER_PATH,
): string {
  if (!UUID.test(workspaceId)) throw new Error("Invalid cloud workspace id");
  const base = appOrigin(appBaseUrl, routerPath);
  base.pathname = `${routerPath}/workspace/${workspaceId.toLowerCase()}`;
  return base.toString();
}
