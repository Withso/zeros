import { useSyncExternalStore } from "react";
import { isCloudWorkspacePageOwner } from "@zeros/protocol/cloud-workspace-link";
import { workspaceNumberLabel, type LocalLink } from "@zeros/protocol/local-orchestration";
import { cloudWorkspaceAccountAccess } from "../../team/cloud-workspace-account-access";
import { cloudOrganizationFor } from "../../team/cloud-owner";
import { desktopOrganizationChoices } from "../../team/personal-organization";
import { getTeamStoreState, subscribeOrganizationSnapshots } from "../../team/team-store";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "../../../platform/cloud-workspace-contract";
import type { Workspace } from "../../../platform/git";
import {
  canReadCloudWorkspace,
  cloudWorkspaceCatalogConfirmed,
  getCloudWorkspaceDocuments,
  getCloudWorkspaceRows,
  subscribeCloudWorkspaceRefresh,
  subscribeCloudWorkspaces,
} from "../../../state/cloud-workspace-catalog";
import { useWorkspaceStore, type ChatThread } from "../../../state/store";
import { workspaceLabel } from "../../../shell/workspace-tabs";
import type { LocalLinkLabel } from "./model";

export interface CloudLinkLabel extends LocalLinkLabel {
  organizationName: string | null;
  /** The organization's own raster logo (a data URL), when it has one. */
  organizationLogo: string | null;
  private: boolean;
}

export interface CloudLinkSources {
  me: ReturnType<typeof getTeamStoreState>["me"];
  documents: readonly CloudWorkspaceDocument[];
  rows: readonly Workspace[];
  confirmed: boolean;
  chats: readonly Pick<ChatThread, "id" | "title" | "agentId" | "archived">[];
}

const UNAVAILABLE: CloudLinkLabel = Object.freeze({
  available: false,
  label: "Unavailable",
  agentId: null,
  organizationName: null,
  organizationLogo: null,
  private: false,
});
const LOGO = /^data:image\/(?:png|jpeg|webp);base64,/;

/** The link opener's checks, read from what this account already holds: an
 * organization in the switcher that holds cloud work, by its ID, then the
 * workspace by number. A confirmed catalog without it means no access. */
export function cloudLinkLabel(link: LocalLink, sources: CloudLinkSources): CloudLinkLabel {
  const address = link.address;
  if (!address || !isCloudWorkspacePageOwner(address.owner)) return UNAVAILABLE;
  const organization = desktopOrganizationChoices(sources.me).find(
    (candidate) => cloudOrganizationFor(candidate) !== null && candidate.slug?.toLowerCase() === address.owner,
  );
  if (!organization || !cloudWorkspaceAccountAccess(sources.me, organization.id)) return UNAVAILABLE;
  const organizationName = organization.name.trim() || null;
  const organizationLogo = organization.logo && LOGO.test(organization.logo) ? organization.logo : null;
  const doc = sources.documents.find(
    (row) => row.organizationId === organization.id && row.number === address.number,
  );
  if (!doc) {
    if (sources.confirmed) return UNAVAILABLE;
    return {
      available: true,
      label: link.kind === "chat" ? "Chat" : workspaceNumberLabel(address.number),
      agentId: null,
      organizationName,
      organizationLogo,
      private: false,
    };
  }
  if (!canReadCloudWorkspace(doc)) return UNAVAILABLE;
  const target = { organizationId: organization.id, workspaceId: doc.id };
  const common = { available: true, organizationName, organizationLogo, private: !!doc.privateOwnerUserId };
  if (link.kind === "chat") {
    let id: string | null = null;
    try {
      id = cloudScopedId(target, link.id);
    } catch {
      return UNAVAILABLE;
    }
    const chat = sources.chats.find((row) => row.id === id && !row.archived);
    return { ...common, label: chat?.title || "Chat", agentId: chat?.agentId ?? null };
  }
  const key = cloudWorkspaceKey(target);
  const row = sources.rows.find((candidate) => candidate.path === key);
  return {
    ...common,
    label: row ? workspaceLabel(row) : doc.title?.trim() || workspaceNumberLabel(address.number),
    agentId: null,
  };
}

const unsubscribed = () => () => {};
const readMe = () => getTeamStoreState().me;
const noChats: CloudLinkSources["chats"] = [];

/** Only a cloud chip subscribes; every other pill passes null. */
export function useCloudLinkLabel(link: LocalLink | null): CloudLinkLabel | null {
  const on = link !== null;
  const me = useSyncExternalStore(on ? subscribeOrganizationSnapshots : unsubscribed, readMe, readMe);
  const watchCatalog = on ? subscribeCloudWorkspaces : unsubscribed;
  const documents = useSyncExternalStore(watchCatalog, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments);
  const rows = useSyncExternalStore(watchCatalog, getCloudWorkspaceRows, getCloudWorkspaceRows);
  const confirmed = useSyncExternalStore(
    on ? subscribeCloudWorkspaceRefresh : unsubscribed,
    cloudWorkspaceCatalogConfirmed,
    cloudWorkspaceCatalogConfirmed,
  );
  const chats = useWorkspaceStore((state) => (on && link.kind === "chat" ? state.chats : noChats));
  return link ? cloudLinkLabel(link, { me, documents, rows, confirmed, chats }) : null;
}
