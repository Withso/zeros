// The rail's profile menu (Shell-Icon-Rail, 16 Dec): who is signed in, the
// shortcuts list, feedback, the changelog, Log out and the app's version. The
// menu bar's Help menu mirrors its help items (electron/menu.ts); both open
// the app shell's own dialogs.
import { useRef, useState } from "react";
import { Keyboard, LogIn, LogOut, MessageSquare, Sparkles } from "lucide-react";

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
import { initialsOf } from "../shared/lib/initials";
import { useShortcutText } from "../state/shortcuts";
import { Avatar, AvatarFallback } from "../shared/ui/primitives/avatar";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { IconButton } from "../shared/ui/primitives/icon-button";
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

export interface ProfileSession {
  action: "log-out" | "sign-in";
  run: () => void;
}

/** The avatar at the rail's foot and its menu, opening to the right and
 * bottom-aligned with the island. */
export function ProfileMenu({
  className,
  name,
  email,
  session,
}: {
  className?: string;
  name: string | null;
  email: string | null;
  session: ProfileSession | null;
}) {
  const label = name ?? email ?? "Not signed in";
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  // A dialog opens once the menu has closed, so the menu's focus return
  // cannot pull focus back out of it.
  const afterClose = useRef<(() => void) | null>(null);
  const feedback = isFeedbackConfigured();
  const shortcutsKeys = useShortcutText("show-shortcuts"), feedbackKeys = useShortcutText("send-feedback");
  return (
    <DropdownMenu open={open} onOpenChange={(next) => {
      setOpen(next);
      if (next) void readAppVersion().then(setVersion);
    }}>
      <Tooltip label={label} side="right" sideOffset={8} disabled={open}>
        <DropdownMenuTrigger asChild>
          <IconButton label="Profile and help" size="standard" className={className} data-rail-profile="">
            <Avatar size="sm" aria-hidden="true">
              <AvatarFallback>{initialsOf(name?.trim() || email)}</AvatarFallback>
            </Avatar>
          </IconButton>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        side="right"
        align="end"
        sideOffset={8}
        className="w-60"
        onCloseAutoFocus={(event) => {
          const run = afterClose.current;
          afterClose.current = null;
          if (!run) return;
          event.preventDefault();
          run();
        }}
      >
        <DropdownMenuLabel data-profile-identity="" className="flex min-w-0 flex-col font-normal">
          <span className="text-fg1 truncate">{label}</span>
          {name && email && <span className="text-fg3 truncate">{email}</span>}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => { afterClose.current = () => requestAppPalette("shortcuts"); }}>
          <Keyboard />
          <span>Keyboard shortcuts</span>
          {shortcutsKeys && <DropdownMenuShortcut>{shortcutsKeys}</DropdownMenuShortcut>}
        </DropdownMenuItem>
        {feedback && (
          <DropdownMenuItem onSelect={() => { afterClose.current = requestFeedbackDialog; }}>
            <MessageSquare />
            <span>Send feedback</span>
            {feedbackKeys && <DropdownMenuShortcut>{feedbackKeys}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={openChangelog}>
          <Sparkles />
          <span>What's new</span>
        </DropdownMenuItem>
        {session && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={session.run}>
              {session.action === "log-out" ? <LogOut /> : <LogIn />}
              <span>{session.action === "log-out" ? "Log out" : "Sign in"}</span>
            </DropdownMenuItem>
          </>
        )}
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
