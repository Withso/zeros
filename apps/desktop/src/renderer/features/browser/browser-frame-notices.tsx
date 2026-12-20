// The Browser tab frame's part of the card system: its own status (engine,
// preview, attach and reopen failures) as a card or, when the tab has nothing
// to show, as the page's empty state; and the one stack every card of the
// tab renders in.

import * as React from "react";
import { Globe } from "lucide-react";

import { EmptyState } from "@/renderer/shared/ui/layout/empty-state";
import { Button } from "@/renderer/shared/ui/primitives/button";
import type { WorkbenchTab } from "../../shell/workbench/tab-model";
import { useWorkspaceStore } from "../../state/store";
import type { WorkbenchStatus } from "../../shell/workbench/tab-status-model";
import { describeBrowserFrameStatus } from "./browser-notice-copy";
import { BrowserNoticeStack } from "./browser-notice-stack";
import {
  browserNoticeConversationHost,
  browserNoticeTabHost,
  useBrowserNotice,
} from "./browser-notice-store";

export const BrowserNoticeHostContext = React.createContext<{
  scope: string;
  tabId: string;
} | null>(null);

/** The host a Browser tab's own notices go to; null outside a tab frame. */
export function useBrowserTabNoticeHost(): string | null {
  const context = React.useContext(BrowserNoticeHostContext);
  return context ? browserNoticeTabHost(context.scope, context.tabId) : null;
}

export const BROWSER_FRAME_STATUS_NOTICE = "frame-status";

export function BrowserFrameStatusCard({
  scope,
  tab,
  status,
  blocked,
  visible,
  busy,
  action,
}: {
  scope: string;
  tab: WorkbenchTab;
  status: WorkbenchStatus | null;
  /** The tab has no content behind the status. */
  blocked: boolean;
  visible: boolean;
  busy: boolean;
  action: { label: string; run: () => void } | null;
}) {
  const host = browserNoticeTabHost(scope, tab.id);
  const conversationHost = tab.browserConversationId
    ? browserNoticeConversationHost(tab.browserConversationId)
    : null;
  const conversationId = tab.browserConversationId;
  const agentName = useWorkspaceStore((state) =>
    conversationId
      ? state.chats.find((chat) => chat.id === conversationId)?.agentName
      : undefined,
  );
  const copy = status
    ? describeBrowserFrameStatus(status, Boolean(conversationId), agentName ?? undefined)
    : null;
  const pending = status?.tone === "pending";
  // Closing hides this status until it says something else.
  const [dismissed, setDismissed] = React.useState<string | null>(null);
  const shown =
    copy && !blocked && dismissed !== copy.title
      ? {
          id: BROWSER_FRAME_STATUS_NOTICE,
          tone: copy.tone,
          title: copy.title,
          description: copy.description,
          icon: copy.icon,
          closable: !pending,
          onClose: () => setDismissed(copy.title),
          actions: action
            ? ([
                {
                  label: action.label,
                  onClick: action.run,
                  loading: busy,
                  disabled: !visible,
                },
              ] as const)
            : undefined,
        }
      : null;
  useBrowserNotice(host, shown);
  return (
    <>
      {blocked && copy ? (
        <div className="bg-bg1 absolute inset-0 flex min-h-0 flex-col" data-workbench-empty="">
          <EmptyState
            icon={copy.icon ?? Globe}
            title={copy.title}
            action={
              action ? (
                <Button
                  variant="secondary"
                  loading={busy}
                  disabled={!visible}
                  onClick={action.run}
                >
                  {action.label}
                </Button>
              ) : undefined
            }
          >
            {copy.description ?? (pending ? "This takes a moment." : "Try again in a moment.")}
          </EmptyState>
        </div>
      ) : null}
      <BrowserNoticeStack
        host={host}
        conversationHost={conversationHost}
        hidden={!visible}
      />
    </>
  );
}
