// What a step was about, as grey pills: a file, a folder, another chat, a
// workspace. Accent is only for what somebody wrote.

import { useMemo, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { formatParsedLocalLink } from "@zeros/protocol/local-orchestration";
import { isContextMenuKey, useChatFileLinkMenu } from "../../../chat-file-link-menu";
import { ImageHoverCard, imagePreviewMimeType } from "../../../image-hover-card";
import { useCloudLinkLabel } from "../../../local-links/cloud";
import { useComputerLinkLabel } from "../../../local-links/computer";
import { useLocalLinks } from "../../../local-links/context";
import { chipLink, chipLinkInScope, isCloudChipLink, isComputerChipLink } from "../../../local-links/model";
import { DiffHoverCard } from "../../../renderers/diff-hover-preview";
import { FileTag } from "../../../renderers/file-tag";
import { elsewhere, placeName } from "../../../renderers/handover-presentation";
import { TOOL_DESCRIPTION_FIT } from "../../../renderers/tool-label";
import type { RendererContext } from "../../../renderers/types";
import { useRemoteMachines } from "../../../../remote-hosts/remote-workspaces-sync";
import { filePillPath, openFilePill, warmFilePill } from "@/renderer/shell/workbench/file-pill-navigation";
import { workspaceLabel } from "@/renderer/shell/workspace-tabs";
import { Pill, Tooltip } from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { parseCloudScopedId } from "../../../../../platform/bridge/cloud-workspace-key";
import { openLocalLink } from "../../../../../platform/local-links";
import { getCloudWorkspaceRows, subscribeCloudWorkspaces } from "../../../../../state/cloud-workspace-catalog";
import { useWorkspaceStore } from "../../../../../state/store";
import { CLOUD } from "../../../../../../../shared/agent-handover";
import { parseCloudSessionId } from "../../../../../../../shared/cloud-session-id";
import { Logo } from "../../look";
import type { StepRef } from "./step-is";
import { WorkspaceSign } from "./workspace-sign";

const never = () => () => {};
const lastPart = (path: string) => path.replace(/\/+$/, "").split("/").pop() ?? path;

/** A file of a step. `to`: a change opens in Changes, a file that was only read opens itself. */
export function StepFile({ path, folder, ctx, to = "file", preview, open = false }: {
  path: string;
  folder?: boolean;
  ctx: RendererContext;
  to?: "file" | "changes";
  /** The change, on pointing. */
  preview?: ReactNode;
  /** The step is open and shows it already. */
  open?: boolean;
}) {
  const active = ctx.attachmentImagesActive !== false, cwd = ctx.attachmentCwd;
  const canOpen = active && !!filePillPath(cwd, path);
  const menu = useChatFileLinkMenu(cwd, active);
  const warm = () => { if (canOpen) warmFilePill(cwd, path, to); };
  const pill = (
    <FileTag name={path} kind={folder ? "folder" : "file"} data-file-path={path} aria-label={`Open ${lastPart(path)}`} aria-disabled={!canOpen || undefined}
      onPointerEnter={warm} onFocus={warm}
      onClick={() => { if (canOpen) openFilePill(cwd, path, to); }}
      onContextMenu={(event: MouseEvent<HTMLElement>) => { menu.open(event, path); }}
      onKeyDown={(event: KeyboardEvent<HTMLElement>) => { if (isContextMenuKey(event)) menu.open(event, path); }}
      className={TOOL_DESCRIPTION_FIT} />
  );
  return <>
    {preview ? <DiffHoverCard trigger={pill as ReactElement} enabled={!open && active}>{preview}</DiffHoverCard>
      : to === "file" && !folder && imagePreviewMimeType(path) ? <ImageHoverCard name={path} path={path} cwd={cwd} enabled={active && !open}>{pill as ReactElement}</ImageHoverCard>
      : <Tooltip label={path}>{pill as ReactElement}</Tooltip>}
    {menu.menu}
  </>;
}

interface Found { label?: string; agentId?: string | null; /** It isn't there any more. */ gone?: boolean; open?: () => void; hint?: string }

/** What a chat or a workspace is called now, and how to get there. A step often has only its number. */
function useStepRef(ref: StepRef, chatId: string | null): Found {
  const links = useLocalLinks(), machines = useRemoteMachines();
  const parsed = ref.href ? chipLink(ref.href, links.scheme) : null, chip = parsed && chipLinkInScope(parsed, links) ? parsed : null;
  const there = useComputerLinkLabel(chip && isComputerChipLink(chip) ? chip : null);
  const link = chip && !isComputerChipLink(chip) ? chip : null, inCloud = link !== null && isCloudChipLink(link);
  const cloud = useCloudLinkLabel(inCloud ? link : null);
  // A chat in Cloud names others by their number there.
  const here = useMemo(() => ref.id && !ref.href ? parseCloudScopedId(chatId) : null, [ref.id, ref.href, chatId]);
  const chat = useWorkspaceStore((state) => ref.kind !== "chat" || (!ref.chatId && !here) ? undefined
    : state.chats.find(({ id }) => ref.chatId ? id === ref.chatId : id.endsWith(`:${ref.id}`) && id.startsWith(`cloud:${here!.organizationId}:`)));
  const spaces = useSyncExternalStore(ref.kind === "workspace" && here ? subscribeCloudWorkspaces : never, getCloudWorkspaceRows, getCloudWorkspaceRows);
  const space = ref.kind === "workspace" && here ? spaces.find(({ path }) => path === `cloud://${here.organizationId}/${ref.id!.toLowerCase()}`) : undefined;
  const own = useWorkspaceStore((state) => ref.kind === "helper" ? state.chats.find(({ id }) => id === chatId)?.agentId : undefined);

  if (ref.kind === "helper") return { label: ref.name, agentId: own };
  if (ref.chatId) {
    const place = elsewhere(ref.chatId), computer = place?.hostId ?? null, machine = machines.find(({ hostId }) => hostId === computer)?.name;
    const label = chat?.title || ref.name, leads = computer === CLOUD || !!machine;
    return { label, agentId: chat?.agentId ?? ref.agentId, hint: `${label ?? "Chat"} ${computer === CLOUD ? "in" : "on"} ${placeName(computer, machine)}`, open: leads ? () => {
      const session = parseCloudSessionId(ref.chatId!);
      openLocalLink(session ? { scheme: links.scheme, kind: "cloud-workspace", ...session } : ref.chatId!);
    } : undefined };
  }
  if (!chip) return { label: chat?.title ?? (space && workspaceLabel(space)) ?? ref.name, agentId: chat?.agentId ?? ref.agentId };
  const target = there ?? cloud ?? (link!.kind === "chat" ? links.index?.chats : links.index?.workspaces)?.get(link!.id);
  const available = target?.available === true;
  return {
    label: available ? target.label : ref.name,
    agentId: available ? target.agentId : ref.agentId,
    // Until the list of chats is there nobody knows.
    gone: !available && (!!there || !!cloud || links.index !== null),
    open: () => links.navigate(inCloud ? formatParsedLocalLink(link!) : ref.href!),
  };
}

/** `still`: only to read, such as in the line that says what runs now. */
export function StepRefPill({ about, chatId, still }: { about: StepRef; chatId: string | null; still?: boolean }) {
  const { label = about.kind === "workspace" ? "Workspace" : about.kind === "chat" ? "Chat" : "A helper", agentId, gone, open, hint } = useStepRef(about, chatId);
  const leads = !still && !gone && !!open;
  const pill = (
    <Pill tone={gone ? "gone" : "neutral"} data-step-ref={about.kind} aria-label={leads ? `Open ${about.kind}: ${label}` : label} aria-disabled={!leads || undefined} tabIndex={leads ? undefined : -1}
      onClick={leads ? open : undefined} className={cn("max-w-[440px] min-w-0", TOOL_DESCRIPTION_FIT, !leads && "cursor-default hover:border-(--pill-border) hover:bg-(--pill-bg)", gone && "hover:border-border3 hover:bg-transparent", still && "pointer-events-none")}>
      {about.kind === "workspace" ? <WorkspaceSign small /> : <Logo agent={agentId ?? ""} size={12} />}
      <span className="min-w-0 truncate">{label}</span>
    </Pill>
  );
  return hint && !still ? <Tooltip label={hint}>{pill}</Tooltip> : pill;
}

/** The words of a step with the name of the computer it asked. */
export function useStepName(name: string, computer: string | null | undefined): string {
  const machine = useRemoteMachines().find(({ hostId }) => hostId === computer)?.name;
  return name.includes("{computer}") ? name.replace("{computer}", placeName(computer ?? null, machine)) : name;
}
