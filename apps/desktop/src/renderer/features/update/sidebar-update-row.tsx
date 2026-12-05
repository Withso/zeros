import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "@/renderer/shared/ui/primitives/dropdown-menu";
import { SplitButton } from "@/renderer/shared/ui/primitives/split-button";
import { useUpdatePrompt, useUpdatePromptHost } from "./update-prompt";

/** The staged update's standing prompt as a sidebar row, so it never sits over the composer or the terminal. While
 * work is running, the deferred restart is the row's action and the immediate one moves into its menu. */
export function SidebarUpdateRow({ hidden }: { hidden: boolean }) {
  useUpdatePromptHost(!hidden);
  const prompt = useUpdatePrompt();
  if (!prompt || hidden) return null;
  const { onRestartWhenIdle } = prompt;
  return (
    <div className="mx-2 flex h-9 shrink-0 items-center gap-2 px-1" data-sidebar-update="">
      <span className="text-fg2 min-w-0 flex-1 truncate text-xs">Update ready</span>
      <SplitButton
        size="compact"
        onClick={onRestartWhenIdle ?? prompt.onRestart}
        menuLabel="Update options"
        menu={
          <DropdownMenuContent side="top" align="end">
            <DropdownMenuLabel className="text-fg3 text-3xxs font-medium">
              {prompt.version ? `Version ${prompt.version}` : "New version"}
              {prompt.activity && <span className="block">{prompt.activity}</span>}
            </DropdownMenuLabel>
            {onRestartWhenIdle && (
              <DropdownMenuItem onSelect={prompt.onRestart}>Restart now</DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={prompt.onSeeChanges}>See changes</DropdownMenuItem>
            <DropdownMenuItem onSelect={prompt.onDismiss}>Hide for now</DropdownMenuItem>
          </DropdownMenuContent>
        }
      >
        {onRestartWhenIdle ? "Restart when idle" : prompt.restartLabel}
      </SplitButton>
    </div>
  );
}
