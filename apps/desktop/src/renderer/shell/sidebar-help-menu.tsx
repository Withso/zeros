// The sidebar footer's Help button: the shortcuts list, feedback, the
// changelog and the app's version. The menu bar's Help menu mirrors it
// (electron/menu.ts); both open the app shell's own dialogs.
import { useRef, useState } from "react";
import { CircleHelp, Keyboard, MessageSquare, Sparkles } from "lucide-react";

import { isFeedbackConfigured } from "../features/feedback/submit-feedback";
import { openChangelog } from "../features/update/changelog";
import { isElectron, nativeInvoke } from "../platform/runtime";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../shared/ui/primitives/icon-button";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { requestFeedbackDialog } from "./feedback-controller";
import { requestAppPalette } from "./palette-requests";

let versionRead: Promise<string | null> | null = null;

/** The app's version, read once from the native shell; null outside Electron. */
function readAppVersion(): Promise<string | null> {
  if (!isElectron()) return Promise.resolve(null);
  return versionRead ??= nativeInvoke<{ version?: unknown }>("app_info")
    .then(info => typeof info?.version === "string" && info.version ? info.version : null)
    .catch(() => {
      versionRead = null;
      return null;
    });
}

export function SidebarHelpMenu({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  // A dialog opens once the menu has closed, so the menu's focus return
  // cannot pull focus back out of it.
  const afterClose = useRef<(() => void) | null>(null);
  const feedback = isFeedbackConfigured();
  return (
    <DropdownMenu open={open} onOpenChange={(next) => {
      setOpen(next);
      if (next) void readAppVersion().then(setVersion);
    }}>
      <Tooltip label="Help" disabled={open}>
        <DropdownMenuTrigger asChild>
          <IconButton type="button" size="standard" label="Help" className={className}>
            <CircleHelp size={16} strokeWidth={1.5} />
          </IconButton>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="end"
        className="w-60"
        onCloseAutoFocus={(event) => {
          const run = afterClose.current;
          afterClose.current = null;
          if (!run) return;
          event.preventDefault();
          run();
        }}
      >
        <DropdownMenuItem onSelect={() => { afterClose.current = () => requestAppPalette("shortcuts"); }}>
          <Keyboard />
          <span>Keyboard shortcuts</span>
          <DropdownMenuShortcut>⌥⌘/</DropdownMenuShortcut>
        </DropdownMenuItem>
        {feedback && (
          <DropdownMenuItem onSelect={() => { afterClose.current = requestFeedbackDialog; }}>
            <MessageSquare />
            <span>Send feedback</span>
            <DropdownMenuShortcut>⌥⌘F</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={openChangelog}>
          <Sparkles />
          <span>What's new</span>
        </DropdownMenuItem>
        {version && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel data-app-version="">
              Zeros {version}
            </DropdownMenuLabel>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
