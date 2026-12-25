// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getSchema } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatComputerLink } from "@zeros/protocol/computer-link";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const there = vi.hoisted(() => ({ bridge: null as unknown, chats: [] as unknown[] }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => there.bridge, watchRemoteActivity: () => () => {} }));
vi.mock("../../../state/store", () => ({ useWorkspaceStore: (select: (state: { chats: unknown[] }) => unknown) => select({ chats: there.chats }) }));

import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { localLinkPasteSlice, LocalLinkNode } from "../composer-editor/local-link-node";
import { LocalLinksContext, type LocalLinksContextValue } from "../local-links/context";
import { chipLink, localLinkSpans, mayContainChipLinks } from "../local-links/model";
import { LocalLinkHtml, LocalLinkText } from "../local-links/text";
import { renderMarkdownSegments } from "../markdown";

const TOWER = "55555555-5555-4555-8555-555555555555", WORKSPACE = "22222222-2222-4222-8222-222222222222", CHAT = "66666666-6666-4666-8666-666666666666";
const target = { hostId: TOWER, workspaceId: WORKSPACE }, key = remoteWorkspaceKey(target), chatKey = remoteScopedId(target, CHAT);
const workspaceLink = formatComputerLink("zeros-dev", key), chatLink = formatComputerLink("zeros-dev", chatKey);
const row = (extra: object = {}) => ({ key, ...target, title: "Fix login", branch: "zeros/w-3", repository: { repositoryId: "web", name: "website" }, saved: [], ...extra });

let rows: ReturnType<typeof row>[], heard: Set<() => void>, host: { name: string; expired?: boolean } | undefined;
const navigate = vi.fn(), context: LocalLinksContextValue = { enabled: false, cloud: false, computers: true, scheme: "zeros-dev", index: null, navigate };
let root: Root, element: HTMLDivElement;
const show = (child: ReturnType<typeof h>, value = context) => act(async () => root.render(h(TooltipProvider, null, h(LocalLinksContext.Provider, { value }, child))));
const text = (value: string) => h(LocalLinkText, { text: value });
const pill = () => element.querySelector<HTMLElement>("[data-local-link-pill]");
const seen = () => pill() && [pill()!.dataset.localLinkPill, pill()!.dataset.localLinkAvailable === "true", pill()!.querySelector("[data-local-link-label]")!.textContent, pill()!.dataset.localLinkAgent ?? null];

beforeEach(() => {
  rows = [row()]; heard = new Set(); host = { name: "tower" }; there.chats = []; navigate.mockReset();
  there.bridge = { activity: () => null, host: (id: string) => (id === TOWER ? host : undefined), rows: { view: () => rows, subscribe: (listener: () => void) => { heard.add(listener); return () => heard.delete(listener); } } };
  element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("links to a workspace or chat on another computer", () => {
  it("are found whole, only where such pills are on, and only from this channel", () => {
    const said = `See ${workspaceLink}, (${chatLink}). ${workspaceLink}/files ${workspaceLink}?x=1 zeros://computer/${TOWER}/w/${WORKSPACE} zeros-dev://computer/tower/w/3 zeros-dev://chat/local`;
    const found = (scope: Parameters<typeof localLinkSpans>[2]) => localLinkSpans(said, "zeros-dev", scope).map(({ start, end }) => said.slice(start, end));
    expect(found({ enabled: false, computers: true })).toEqual([workspaceLink, chatLink]);
    expect(found({ enabled: true, cloud: true })).toEqual(["zeros-dev://chat/local"]);
    expect([chipLink(workspaceLink, "zeros-dev"), chipLink(workspaceLink, "zeros")]).toEqual([{ kind: "computer", scheme: "zeros-dev", destination: key }, null]);
    expect([true, false].map(computers => mayContainChipLinks(said, "zeros-dev", { enabled: false, computers }))).toEqual([true, false]);
  });

  it("are the ordinary pill, with the workspace's name and its computer, and open by the link itself", async () => {
    await show(text(`Look at ${workspaceLink} first`));
    expect([seen(), element.textContent]).toEqual([["workspace", true, "Fix login", null], "Look at Fix login first"]);
    expect(element.querySelector(".lucide-server")).not.toBeNull();
    pill()!.click();
    expect(navigate.mock.calls).toEqual([[workspaceLink]]);
    rows = [row({ title: null })]; await act(async () => { for (const listener of heard) listener(); });
    expect(seen()).toEqual(["workspace", true, "zeros/w-3", null]);
  });

  it("name a chat as this app knows it: open, else as it was kept, else just Chat", async () => {
    await show(text(chatLink));
    expect(seen()).toEqual(["chat", true, "Chat", null]);
    rows = [row({ saved: [{ key: chatKey, chatId: CHAT, title: "Benchmarks", agentId: "codex", updatedAt: 1 }] })]; await act(async () => { for (const listener of heard) listener(); });
    expect(seen()).toEqual(["chat", true, "Benchmarks", "codex"]);
    there.chats = [{ id: chatKey, title: "Benchmarks, again", agentId: "claude" }]; await show(text(chatLink), { ...context });
    expect(seen()).toEqual(["chat", true, "Benchmarks, again", "claude"]);
  });

  it("show nothing of what this app doesn't list, and no chat's name once the computer has shut this person out", async () => {
    there.chats = [{ id: chatKey, title: "Benchmarks", agentId: "claude" }];
    host = { name: "tower", expired: true }; await show(text(chatLink));
    expect(seen()).toEqual(["chat", true, "Chat", null]);
    for (const gone of [() => { rows = []; }, () => { rows = [row()]; host = undefined; }, () => { there.bridge = null; }]) {
      gone(); await show(text(chatLink), { ...context });
      expect(seen()).toEqual(["chat", false, "Unavailable", null]);
    }
  });

  it("stay as written where the person has no such computers", async () => {
    await show(text(`See ${workspaceLink}`), { ...context, enabled: true, cloud: true, computers: false });
    expect([element.innerHTML, heard.size]).toEqual([`See ${workspaceLink}`, 0]);
  });

  it("become a pill in an agent's Markdown, as a bare link and as a named one", async () => {
    const [segment] = renderMarkdownSegments(`Done in ${workspaceLink} and [the chat](${chatLink}), not on [its page](https://example.com).`) as { html: string }[];
    await show(h(LocalLinkHtml, { html: segment!.html }));
    expect([...element.querySelectorAll<HTMLElement>("[data-local-link-pill]")].map(({ dataset }) => dataset.localLinkHref)).toEqual([workspaceLink, chatLink]);
    expect(element.querySelector("a")!.textContent).toBe("its page");
  });

  it("are pasted into the message box as one piece that keeps the link", () => {
    const schema = getSchema([Document, Paragraph, Text, LocalLinkNode]), atoms: string[] = [];
    localLinkPasteSlice(`Look ${chatLink}`, schema, "zeros-dev", false, { enabled: false, computers: true })!.content.descendants(node => { if (node.type.name === "localLink") atoms.push(String(node.attrs.href)); });
    expect(atoms).toEqual([chatLink]);
  });
});
