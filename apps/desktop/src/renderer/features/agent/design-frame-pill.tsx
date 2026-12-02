import { useLayoutEffect, useMemo, useState } from "react";
import { Frame } from "lucide-react";
import type { MessageDesignFrame } from "@zeros/protocol/agent-messages";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { cn } from "../../shared/ui/cn";
import {
  COMPOSER_PILL_SPACING,
  PILL_GROUND,
  PILL_HOVER,
  PILL_SHELL,
  PillRemoveButton,
} from "./composer-editor/pill-views";

export function framePillText(items: readonly MessageDesignFrame[]) {
  return {
    label: items.length === 1 ? items[0].label : `${items.length} selected`,
    tooltip: [items.map((item) => item.label).join(", "), items[0]?.pageTitle]
      .filter(Boolean)
      .join(" · "),
  };
}

/** Optional presentation metadata from older transcripts can be incomplete. */
export function validMessageDesignFrame(
  value: unknown,
): value is MessageDesignFrame {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    ["workspaceId", "directoryId", "pageId", "frame", "label"].every(
      (key) => typeof item[key] === "string" && item[key].length > 0,
    ) &&
    ["frameId", "nodeId", "pageTitle"].every(
      (key) => item[key] === undefined || typeof item[key] === "string",
    )
  );
}

export function DesignFramePill({
  items,
  cwd,
  onDismiss,
}: {
  items: readonly MessageDesignFrame[];
  cwd?: string | null;
  onDismiss?: () => void;
}) {
  const { label, tooltip } = framePillText(items);
  const clickable = !!cwd && !isCloudWorkspace(cwd);
  const intent = useMemo<{
    items: readonly MessageDesignFrame[];
    cwd?: string | null;
    active?: boolean;
    open?: () => boolean;
    loading?: boolean;
    clicked?: boolean;
  }>(() => ({ items, cwd }), [items, cwd]);
  useLayoutEffect(() => {
    intent.active = true;
    return () => {
      intent.active = false;
    };
  }, [intent]);
  const [missing, setMissing] = useState<typeof intent | null>(null);
  // The destination lives in another registered directory; a click switches to it.
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  const warm = () => {
    if (!clickable || intent.loading) return;
    intent.loading = true;
    void import("./design-frame-jump")
      .then(async (navigation) => {
        const jump = await navigation.warmFrameJump(cwd, items);
        const inactive = jump ? null : await navigation.warmInactiveFrameDirectory(cwd, items).catch(() => null);
        if (!intent.active) return;
        intent.open = jump
          ? () => navigation.openFrameJump(cwd, items[0], jump)
          : inactive
            ? () => { void navigation.openInactiveFrameJump(cwd, items, inactive); return true; }
            : undefined;
        setMissing(jump ? null : intent);
        setElsewhere(inactive?.directory ?? null);
        if (intent.clicked) intent.open?.();
      })
      .catch(() => {
        intent.open = undefined;
      })
      .finally(() => {
        intent.loading = false;
        intent.clicked = false;
      });
  };
  const icon = <Frame size={13} />;
  const name = <span className="max-w-[16rem] truncate">{label}</span>;
  return (
    <Tooltip label={missing === intent ? elsewhere ? `${tooltip} · in ${elsewhere}` : "Frame no longer exists" : tooltip}>
      <span
        data-composer-design-pill={onDismiss ? "" : undefined}
        data-design-frame-pill=""
        className={cn(
          "composer-pill",
          PILL_SHELL,
          COMPOSER_PILL_SPACING,
          onDismiss && "self-start",
          onDismiss ? PILL_GROUND.composer : PILL_GROUND.message,
          clickable && PILL_HOVER,
        )}
        onPointerEnter={warm}
        onFocus={warm}
      >
        {onDismiss && (
          <PillRemoveButton label={label} disabled={false} onRemove={onDismiss}>
            {icon}
          </PillRemoveButton>
        )}
        {clickable ? (
          <Button
            variant="ghost"
            type="button"
            data-design-frame-jump=""
            aria-label={`Show ${label} in Design`}
            className="m-0 inline-flex min-w-0 items-center gap-1.5 border-0 bg-transparent p-0 font-[inherit] text-inherit hover:bg-transparent"
            onClick={(event) => {
              event.stopPropagation();
              if (!intent.loading && intent.open?.()) return;
              intent.clicked = true;
              warm();
            }}
          >
            {!onDismiss && icon}
            {name}
          </Button>
        ) : (
          <>
            {!onDismiss && icon}
            {name}
          </>
        )}
      </span>
    </Tooltip>
  );
}
