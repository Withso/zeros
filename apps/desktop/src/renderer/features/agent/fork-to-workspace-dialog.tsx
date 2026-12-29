import {
  Button,
  ButtonShortcut,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives";
import { useForkQuestion } from "./fork-to-workspace";

const SHOWN = 5;

/** One dialog for the app: a fork asks from a menu that is gone by then. */
export function ForkToWorkspaceDialogHost() {
  const question = useForkQuestion((state) => state.question);
  if (!question) return null;
  const { repositories, agentsWorking, answer } = question;
  return (
    <Dialog open onOpenChange={(open) => !open && answer(false)}>
      <DialogContent className="max-w-md" onSubmitShortcut={() => answer(true)}>
        <DialogHeader>
          <DialogTitle>Fork to new workspace?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription asChild>
            <div className="space-y-3">
              {agentsWorking && (
                <p>An agent is working in this workspace. The new one gets its files as they are now, half-done edits included.</p>
              )}
              {repositories.length > 0 && (
                <div>
                  <p>
                    {repositories.length === 1
                      ? "This folder is a Git repository of its own and stays behind:"
                      : "These folders are Git repositories of their own and stay behind:"}
                  </p>
                  <ul className="text-fg1 mt-1.5 space-y-0.5">
                    {repositories.slice(0, SHOWN).map((name) => <li key={name} className="font-mono wrap-anywhere">{name}</li>)}
                    {repositories.length > SHOWN && <li>{`and ${repositories.length - SHOWN} more`}</li>}
                  </ul>
                </div>
              )}
            </div>
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button autoFocus variant="ghost" onClick={() => answer(false)}>
            Cancel
          </Button>
          <Button onClick={() => answer(true)} aria-keyshortcuts="Meta+Enter Control+Enter">
            Fork
            <ButtonShortcut keys="⌘↵" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
