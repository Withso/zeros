import type { ComponentProps, Ref } from "react";
import { ArrowLeft, Bot } from "lucide-react";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Tabs, TabsList, TabsTrigger } from "@/renderer/shared/ui/primitives/tabs";
import type { PermissionAsked } from "./chat-asks";
import { copyFormulaSources } from "./chat-selection";
import { OpenedPermission } from "./opened-permission";
import { ProjectContextChip } from "./project-context-chip";
// Before SubagentCard: the two import each other, and the registry has to start.
import "./renderers/registry";
import { SubagentCard } from "./renderers/tool-subagent";

type SubagentProps = ComponentProps<typeof SubagentCard>;

export interface ChatHeaderProps {
  /** Set where the chat shows a header of its own. */
  own: { title: string; agentId: string | null; cwd: string | null; onBack: () => void } | null;
  /** An agent of this chat that was opened, in a tab beside the conversation. */
  opened: {
    /** Names the two tabs and their panels. */
    tabId: string;
    tool: SubagentProps["message"];
    /** Its tab is in front. */
    active: boolean;
    onSelect: (opened: boolean) => void;
    tabRef: Ref<HTMLButtonElement>;
    /** What its steps are drawn with. null while nobody sees them. */
    ctx: SubagentProps["ctx"] | null;
    permission: PermissionAsked | null;
  } | null;
}

/** Above the conversation: the chat's own header where it has one, and an opened agent with its tabs and its steps. */
export function ChatHeader({ own, opened }: ChatHeaderProps) {
  return (
    <>
      {opened && (
        <Tabs value={opened.active ? "child" : "parent"} onValueChange={(tab) => opened.onSelect(tab === "child")}>
          <TabsList variant="chrome" aria-label="Conversation tabs">
            <TabsTrigger variant="chrome" value="parent" id={`${opened.tabId}-parent-tab`} aria-controls={`${opened.tabId}-parent`}>Conversation</TabsTrigger>
            <TabsTrigger variant="chrome" value="child" id={`${opened.tabId}-child-tab`} aria-controls={`${opened.tabId}-child`} ref={opened.tabRef}>
              <span className="max-w-60 truncate">{opened.tool.title || "Agent"}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      {/* The Conversation pane passes headerActions (even an empty fragment) and
          hides this header; the legacy agent-mode surface keeps it. */}
      {own && (
        <header className="border-border1 flex h-11 shrink-0 items-center gap-2 border-b px-3">
          <Tooltip label="Back to agents">
            <IconButton
              size="standard"
              type="button"
              onClick={own.onBack}
              label="Back to agents"
            >
              <ArrowLeft className="size-3.5" />
            </IconButton>
          </Tooltip>
          <Bot className="text-fg2 size-4 shrink-0" />
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <div className="text-fg1 truncate text-sm font-medium tracking-tight">
              {own.title}
            </div>
          </div>
          <ProjectContextChip agentId={own.agentId} cwd={own.cwd} />
        </header>
      )}

      {opened && <section id={`${opened.tabId}-child`} role="tabpanel" aria-labelledby={`${opened.tabId}-child-tab`}
        className={opened.active ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
        {opened.ctx && <>
          <div className="zeros-agent-scrollbar min-h-0 flex-1 overflow-y-auto" onCopy={copyFormulaSources}>
            <div className="mx-auto w-full max-w-(--chat-column) px-7 py-6">
              <SubagentCard inTab message={opened.tool} ctx={opened.ctx} />
            </div>
          </div>
          {opened.permission && (
            <div className="mx-auto w-full max-w-(--chat-column) px-7 pb-4">
              <OpenedPermission {...opened.permission} />
            </div>
          )}
        </>}
      </section>}
    </>
  );
}
