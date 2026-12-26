// @vitest-environment jsdom
import { randomUUID } from "node:crypto";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../../state/cloud-workspace-catalog", async original => ({ ...await original<object>(), canReadCloudWorkspace: () => true, cloudWorkspaceCatalogConfirmed: () => true }));

import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { AccountStreamLiveSnapshot } from "../../../../../shared/cloud-account-stream";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { RemoteHostBridge } from "../../../platform/bridge/remote-host-bridge";
import type { RemoteHostContent } from "../../../platform/bridge/remote-host-stream";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { sidebarRowStatus } from "../../../shell/sidebar-workspace-row-meta";
import { startAccountStream } from "../../../state/cloud-account-stream";
import { AWAITING_WORDS } from "../awaiting-words";
import { useChatWaits } from "../chat-awaits";
import { LocalLinksContext, type LocalLinksContextValue } from "../local-links/context";
import type { LocalLinkIndex } from "../local-links/model";
import { LocalLinkPill } from "../local-links/pill";
import { BLANK, useSessionsStore } from "../sessions-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ORG = randomUUID(), WORKSPACE = randomUUID(), TOWER = randomUUID(), CHAT = randomUUID(), OTHER = randomUUID();
const there = remoteScopedId({ hostId: TOWER, workspaceId: WORKSPACE }, CHAT), cloud = cloudScopedId({ organizationId: ORG, workspaceId: WORKSPACE }, "chat");
const commands = new Proxy({}, { get: (_, name) => () => asked(String(name)) }), asked = vi.fn(async (_command: string) => ({ ok: false }));
let bridge: RemoteHostBridge, root: Root, element: HTMLDivElement, live: (turns: AccountStreamLiveSnapshot) => void, stop: () => void;

const Word = ({ id }: { id: string }) => h("i", null, useChatWaits(id) ?? "-");
const show = (...ids: string[]) => act(async () => root.render(ids.map(id => h(Word, { key: id, id }))));
const words = () => [...element.querySelectorAll("i")].map(({ textContent }) => textContent);
const slot = (change: object) => ({ ...BLANK, agentId: "claude", cwd: "/repo", ...change }) as never;
const permission = (kind = "other") => ({ permissionId: "p", agentId: "claude", request: { sessionId: "s", toolCall: { toolCallId: "t", title: kind === "switch_mode" ? "ExitPlanMode" : "Bash", kind, ...(kind === "switch_mode" && { rawInput: { plan: "Measure" } }) }, options: [] } });
/** What a computer's stream has told this app so far. */
const says = (prompts: object[]) => act(async () => {
  const content = { stream: "s", nextSeq: 1, order: {}, workspaces: {}, workspacesTruncated: false, transcriptsTruncated: false, transcripts: {}, live: {},
    prompts: Object.fromEntries(prompts.map((prompt, at) => [String(at), { workspaceId: WORKSPACE, ...prompt }])) } as unknown as RemoteHostContent;
  vi.spyOn(bridge, "content").mockImplementation(hostId => hostId === TOWER ? content : null);
  bridge.apply({ kind: "handouts", cards: [], elsewhere: [] }); bridge.apply({ kind: "hosts", enabled: true, hosts: [host] as never });
});
const host = { hostId: TOWER, name: "tower", connected: true, grant: { repositories: {} }, pairing: "a".repeat(32), repositoryLabels: {}, lastSeen: null, state: null };

beforeEach(async () => {
  useSessionsStore.setState({ sessions: {}, pendingLocalTurns: {}, askingChats: new Set() });
  bridge = new RemoteHostBridge({ active: () => true, commands: commands as never }); setRemoteRouter(bridge);
  bridge.apply({ kind: "hosts", enabled: true, hosts: [host] as never });
  stop = startAccountStream({ listen: async (event, handler) => { if (event === "cloud-account-live") live = handler as never; return () => {}; }, follow: async () => true,
    state: async () => ({ open: true, live: true, answered: [WORKSPACE], proven: {}, generation: 1 }), behind: async () => false }, () => []);
  await vi.waitFor(() => expect(live).toBeDefined());
  element = document.createElement("div"); document.body.append(element); root = createRoot(element); asked.mockClear();
});
afterEach(async () => { await act(async () => { root.unmount(); stop(); }); element.remove(); setRemoteRouter(null); vi.restoreAllMocks(); });

it("says of a chat here what its row says, by what it waits for", async () => {
  await show("mine", "other");
  for (const [change, word, awaiting] of [[{ pendingPermission: permission() }, "Needs approval", "approval"], [{ pendingPermission: permission("switch_mode") }, "Plan ready", "plan"],
    [{ pendingQuestions: [{ request: { blocking: true } }] }, "Needs input", "input"], [{ status: "streaming" }, "-", null], [{}, "-", null]] as const) {
    await act(async () => useSessionsStore.setState({ sessions: { mine: slot(change) } }));
    expect([words(), sidebarRowStatus({ archiving: false, setupFailed: false, cloudStatus: null, awaiting, working: false, unread: false })?.label ?? "-"]).toEqual([[word, "-"], word]);
  }
  expect(Object.values(AWAITING_WORDS)).toEqual(["Needs input", "Needs approval", "Plan ready"]);
});

it("says it of one chat on a computer, not of the one beside it, and asks no computer for it", async () => {
  const beside = remoteScopedId({ hostId: TOWER, workspaceId: WORKSPACE }, OTHER);
  await show(there, beside);
  await says([{ chatId: CHAT, kind: "permission", title: "Bash: sleep 120" }]);
  expect([words(), asked.mock.calls]).toEqual([["Needs approval", "-"], []]);
  await says([{ chatId: CHAT, kind: "permission", title: "Bash: sleep 120" }, { chatId: OTHER, kind: "question", prompt: "Which one?" }]);
  expect(words()).toEqual(["Needs approval", "Needs input"]);
  await says([]); expect(words()).toEqual(["-", "-"]);
  // Its agent asks whether it may hand work on, which is a question of that chat alone too.
  await act(async () => { bridge.apply({ kind: "handouts", cards: [{ askId: "a", hostId: TOWER, draft: { from: { workspaceId: WORKSPACE, chatId: OTHER } } }] as never, elsewhere: [] }); });
  expect(words()).toEqual(["-", "Needs approval"]);
  // "Continue?" waits for them as well: in this chat, in the one beside it, and in a workspace both count.
  const goOn = (chatId: string, at: { hostId?: string } = { hostId: TOWER }) => act(async () => { bridge.apply({ kind: "handouts", cards: [], elsewhere: [], goOn: [{ askId: "g", ...at, workspaceId: WORKSPACE, chatId, times: 50 }] }); });
  await goOn(CHAT); expect([words(), bridge.activity(remoteWorkspaceKey({ hostId: TOWER, workspaceId: WORKSPACE }))]).toEqual([["Needs approval", "-"], "approval"]);
  await goOn(OTHER); expect([words(), bridge.activity(remoteWorkspaceKey({ hostId: TOWER, workspaceId: WORKSPACE }))]).toEqual([["-", "Needs approval"], "approval"]);
  // One in Cloud is no computer's.
  await goOn(CHAT, {}); expect(words()).toEqual(["-", "-"]);
  // Nobody can say what waits there while it isn't connected.
  await says([{ chatId: CHAT, kind: "permission", title: "Bash: sleep 120" }]);
  await act(async () => { bridge.apply({ kind: "hosts", enabled: true, hosts: [{ ...host, connected: false }] as never }); });
  expect(words()).toEqual(["-", "-"]);
});

it("says it of a chat in Cloud: by the account's stream, or by what this app has open", async () => {
  await show(cloud, cloudScopedId({ organizationId: ORG, workspaceId: WORKSPACE }, "beside"));
  await act(async () => live({ [WORKSPACE]: { chat: { state: "waiting", revision: 1 }, beside: { state: "working", revision: 1 } } }));
  expect(words()).toEqual(["Needs input", "-"]);
  await act(async () => useSessionsStore.setState({ sessions: { [cloud]: slot({ pendingPermission: permission() }) } }));
  expect(words()).toEqual(["Needs approval", "-"]);
  await act(async () => { live({}); useSessionsStore.setState({ sessions: {}, askingChats: new Set([cloud]) }); });
  expect(words()).toEqual(["Needs approval", "-"]);
});

it("stands in the link itself, but not above a message, in the message box, at a workspace or where the chat is gone", async () => {
  const chat = (available: boolean) => ({ label: "Benchmarks", agentId: "claude", available }), index: LocalLinkIndex = { chats: new Map([["mine", chat(true)], ["gone", chat(false)]]), workspaces: new Map([["ws_1", chat(true)]]), allowsFolder: () => true };
  const value: LocalLinksContextValue = { enabled: true, scheme: "zeros-dev", index, navigate: () => {} }, waiting = slot({ pendingPermission: permission() });
  useSessionsStore.setState({ sessions: { mine: waiting, gone: waiting, ws_1: waiting } });
  const pill = (props: Parameters<typeof LocalLinkPill>[0], key: number) => h(LocalLinkPill, { ...props, key });
  await act(async () => root.render(h(TooltipProvider, null, h(LocalLinksContext.Provider, { value }, [{ href: "zeros-dev://chat/mine" }, { href: "zeros-dev://chat/mine", appearance: "sender" as const }, { href: "zeros-dev://chat/mine", waits: false },
    { href: "zeros-dev://workspace/ws_1" }, { href: "zeros-dev://chat/gone" }].map(pill)))));
  const pills = [...element.querySelectorAll("[data-local-link-pill]")];
  expect(pills.map(each => each.querySelector("[data-local-link-waits]")?.textContent ?? null)).toEqual(["Needs approval", null, null, null, null]);
  expect(pills.slice(0, 3).map(each => each.getAttribute("aria-label"))).toEqual(["Open chat: Benchmarks, needs approval", "Open chat: Benchmarks", "Open chat: Benchmarks"]);
  await act(async () => useSessionsStore.setState({ sessions: { mine: slot({}) } }));
  expect([pills[0]!.querySelector("[data-local-link-waits]"), pills[0]!.getAttribute("aria-label")]).toEqual([null, "Open chat: Benchmarks"]);
});
