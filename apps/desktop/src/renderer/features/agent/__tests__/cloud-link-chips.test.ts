import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getSchema } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) => feature !== "unified-workspaces",
}));
const store = vi.hoisted(() => ({
  me: null as unknown,
  documents: [] as unknown[],
  rows: [] as unknown[],
  confirmed: true,
  chats: [] as unknown[],
}));
vi.mock("../../team/team-store", () => ({
  getTeamStoreState: () => ({ me: store.me }),
  subscribeOrganizationSnapshots: () => () => {},
}));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  canReadCloudWorkspace: (doc: { deletedAt: string | null }) => doc.deletedAt === null,
  cloudWorkspaceCatalogConfirmed: () => store.confirmed,
  getCloudWorkspaceDocuments: () => store.documents,
  getCloudWorkspaceRows: () => store.rows,
  subscribeCloudWorkspaceRefresh: () => () => {},
  subscribeCloudWorkspaces: () => () => {},
}));
vi.mock("../../../state/store", () => ({
  useWorkspaceStore: (select: (state: { chats: unknown[] }) => unknown) => select({ chats: store.chats }),
}));
vi.mock("../markdown", () => ({
  renderMarkdownSegments: (text: string) => [{ type: "html", html: text }],
  fileRefPath: () => null,
}));

import type { LocalLink } from "@zeros/protocol/local-orchestration";
import type { CloudWorkspaceDocument } from "../../../platform/cloud-workspace-contract";
import { APP_BASE_URL } from "../../team/organization-links";
import { cloudLinkLabel, type CloudLinkSources } from "../local-links/cloud";
import { LocalLinksContext, type LocalLinksContextValue } from "../local-links/context";
import { chipLink, localLinkSpans } from "../local-links/model";
import { LocalLinkPill } from "../local-links/pill";
import { LocalLinkHtml, LocalLinkText } from "../local-links/text";
import { LocalLinkNode, localLinkPasteSlice } from "../composer-editor/local-link-node";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

const ORG = "6dfb8df2-a31d-42e1-b95f-c37a90f24955";
const WORKSPACE = "181dd92e-8f7e-4eba-a814-ae863729733a";
const page = (path: string) => `${APP_BASE_URL.replace(/\/+$/, "")}${path}`;
const me = {
  user: { id: "8d6c8a59-5b0c-4b8e-9d55-6f3c6b8f6a10", email: "dev@example.com", displayName: null, staffRole: null },
  organizations: [
    {
      id: ORG,
      slug: "acme",
      name: "Acme",
      logo: "data:image/png;base64,AAAA",
      role: "member",
      isPersonal: false,
      defaultTeamId: null,
      workspaceCapabilities: { local: true, cloud: true },
      teamCapabilities: { multiple: false, canCreate: false },
    },
  ],
  teams: [],
};
const doc = (extra: Partial<CloudWorkspaceDocument> = {}) =>
  ({ id: WORKSPACE, organizationId: ORG, number: 3, title: "Fix login", deletedAt: null, ...extra }) as CloudWorkspaceDocument;
const sources = (extra: Partial<CloudLinkSources> = {}): CloudLinkSources => ({
  me: me as CloudLinkSources["me"],
  documents: [doc()],
  rows: [],
  confirmed: true,
  chats: [],
  ...extra,
});
const link = (href: string) => chipLink(href, "zeros-dev") as LocalLink;

const context: LocalLinksContextValue = {
  enabled: false,
  cloud: true,
  scheme: "zeros-dev",
  index: null,
  navigate: vi.fn(),
};
const render = (element: ReturnType<typeof h>, value = context) =>
  renderToStaticMarkup(h(TooltipProvider, null, h(LocalLinksContext.Provider, { value }, element)));

beforeEach(() => {
  store.me = me;
  store.documents = [doc()];
  store.rows = [];
  store.confirmed = true;
  store.chats = [];
});

describe("cloud link chips", () => {
  it("reads a copied cloud page as the numbered link of this channel", () => {
    expect(link(page("/acme/w/3"))).toEqual({
      scheme: "zeros-dev", kind: "workspace", id: "acme/w/3", address: { owner: "acme", number: 3 },
    });
    expect(link(page("/acme/w/3?session=chat-1"))).toMatchObject({ kind: "chat", id: "chat-1" });
    expect(chipLink("zeros://acme/w/3", "zeros-dev")).toBeNull();
    expect(chipLink("https://example.com/acme/w/3", "zeros-dev")).toBeNull();
  });

  it("finds pages and organization links only where cloud chips are on", () => {
    const text = `See ${page("/acme/w/3")}, ${page("/acme/w/3?session=c1")}. zeros-dev://acme/w/4 zeros-dev://chat/local https://example.com/acme/w/3 ${page("/acme/w/3/files")}`;
    const hrefs = (scope?: { enabled: boolean; cloud?: boolean }) =>
      localLinkSpans(text, "zeros-dev", scope).map((span) => text.slice(span.start, span.end));
    expect(hrefs({ enabled: false, cloud: true })).toEqual([
      page("/acme/w/3"), page("/acme/w/3?session=c1"), "zeros-dev://acme/w/4",
    ]);
    expect(hrefs({ enabled: true })).toEqual(["zeros-dev://chat/local"]);
    expect(hrefs({ enabled: true, cloud: true })).toHaveLength(4);
  });

  it("names a workspace from the catalog, with its organization and privacy", () => {
    expect(cloudLinkLabel(link("zeros-dev://acme/w/3"), sources())).toEqual({
      available: true, label: "Fix login", agentId: null,
      organizationName: "Acme", private: false,
    });
    expect(cloudLinkLabel(link("zeros-dev://acme/w/3"), sources({ documents: [doc({ privateOwnerUserId: me.user.id })] })))
      .toMatchObject({ available: true, private: true });
    const chatId = `cloud:${ORG}:${WORKSPACE}:chat-1`;
    expect(cloudLinkLabel(link(page("/acme/w/3?session=chat-1")), sources()))
      .toMatchObject({ available: true, label: "Chat" });
    expect(cloudLinkLabel(link(page("/acme/w/3?session=chat-1")), sources({
      chats: [{ id: chatId, title: "Review", agentId: "claude", archived: false }],
    }))).toMatchObject({ available: true, label: "Review", agentId: "claude", organizationName: "Acme" });
  });

  it("is unavailable without access: another organization, a missing or deleted workspace", () => {
    for (const [href, extra] of [
      ["zeros-dev://other/w/3", {}],
      ["zeros-dev://acme/w/9", {}],
      ["zeros-dev://acme/w/3", { documents: [doc({ deletedAt: "2026-12-01T00:00:00.000Z" })] }],
      ["zeros-dev://acme/w/3", { me: null }],
    ] as const)
      expect(cloudLinkLabel(link(href), sources(extra))).toMatchObject({ available: false, label: "Unavailable" });
    // Before the catalog is confirmed, an unknown number is not yet a refusal.
    expect(cloudLinkLabel(link("zeros-dev://acme/w/9"), sources({ confirmed: false })))
      .toMatchObject({ available: true, label: "w-9", organizationName: "Acme" });
  });

  it("renders the chip with the organization mark, a lock and an unavailable state", () => {
    store.documents = [doc({ privateOwnerUserId: me.user.id })];
    const html = render(h(LocalLinkText, { text: `Open ${page("/acme/w/3")} now` }));
    expect(html).toContain('data-local-link-pill="workspace"');
    expect(html).toContain('data-local-link-available="true"');
    expect(html).toContain("Fix login");
    expect(html).toContain("lucide-building2");
    expect(html).toContain("data-local-link-private");
    expect(html).toContain('aria-label="Open workspace: Fix login, private"');

    const missing = render(h(LocalLinkPill, { href: "zeros-dev://acme/w/9" }));
    expect(missing).toContain('data-local-link-available="false"');
    expect(missing).toContain("Unavailable");
    expect(missing).not.toContain("data-local-link-private");
  });

  it("keeps cloud links as text where cloud chips are off, and Local links off in cloud chats", () => {
    const local = { ...context, enabled: true, cloud: false };
    expect(render(h(LocalLinkText, { text: `See ${page("/acme/w/3")}` }), local)).toBe(`See ${page("/acme/w/3")}`);
    expect(render(h(LocalLinkText, { text: "See zeros-dev://chat/local" }))).toBe("See zeros-dev://chat/local");
  });

  it("turns a page anchor in rendered Markdown into a chip and leaves other anchors", () => {
    const html = render(h(LocalLinkHtml, {
      html: `<p><a href="${page("/acme/w/3")}">${page("/acme/w/3")}</a> <a href="https://example.com">docs</a></p>`,
    }));
    expect(html.match(/data-local-link-pill=/g)).toHaveLength(1);
    expect(html).toContain('<a href="https://example.com">docs</a>');
  });

  it("pastes a copied cloud page as a link atom that keeps the URL", () => {
    const schema = getSchema([Document, Paragraph, Text, LocalLinkNode]);
    const url = page("/acme/w/3?session=chat-1");
    const slice = localLinkPasteSlice(`Look ${url}`, schema, "zeros-dev", false, { enabled: false, cloud: true });
    const atoms: string[] = [];
    slice?.content.descendants((node) => {
      if (node.type.name === "localLink") atoms.push(String(node.attrs.href));
    });
    expect(atoms).toEqual([url]);
    expect(localLinkPasteSlice(`Look ${url}`, schema, "zeros-dev", false, { enabled: true })).toBeNull();
  });
});
