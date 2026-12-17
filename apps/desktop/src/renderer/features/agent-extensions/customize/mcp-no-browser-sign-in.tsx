// Signing in without a browser (Cust-MCP-Signin #2): a dialog over the page
// with the sign-in link to open on any device, then the code or the page's
// address to finish. When the engine chose this path (it can't open a
// browser, such as a remote engine), the dialog says so; a person who chose
// "Without a browser" already knows.
import { useEffect, useId, useState } from "react";
import { Copy } from "lucide-react";
import { Button } from "../../../shared/ui/primitives/button";
import { Input } from "../../../shared/ui";
import { toast } from "../../../shared/ui/primitives/elements";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../shared/ui/primitives/dialog";
import { copyToClipboardWithFallback } from "../../../shared/lib/clipboard";

export interface McpNoBrowserState {
  server: string;
  url: string;
  /** The engine couldn't open a browser, rather than the person choosing this. */
  engine: boolean;
}

export function McpNoBrowserSignInDialog({ state, busy, onCancel, onComplete }: {
  state: McpNoBrowserState | null;
  busy: boolean;
  onCancel: () => void;
  onComplete: (code: string) => void;
}) {
  const id = useId();
  const [code, setCode] = useState("");
  // The dialog has no trigger, so it returns focus itself to where sign-in
  // started, noted as it opens (before its code field takes focus).
  const open = state !== null;
  const [opened, setOpened] = useState<{ open: boolean; returnTo: HTMLElement | null }>({ open: false, returnTo: null });
  if (opened.open !== open) {
    setOpened({ open, returnTo: open && document.activeElement instanceof HTMLElement ? document.activeElement : opened.returnTo });
  }
  const url = state?.url ?? "";
  useEffect(() => { setCode(""); }, [url]);
  const finish = () => { if (!busy && code.trim()) onComplete(code.trim()); };
  const copy = async () => {
    if (await copyToClipboardWithFallback(url)) toast.success("Link copied");
    else toast.error("Couldn’t copy the link. Select it and copy it.");
  };
  return (
    <Dialog open={open} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="max-w-lg" data-mcp-no-browser-dialog=""
        onCloseAutoFocus={(event) => {
          if (!opened.returnTo?.isConnected) return;
          event.preventDefault();
          opened.returnTo.focus();
        }}>
        <DialogHeader>
          <DialogTitle>{`Sign in to ${state?.server ?? ""}`}</DialogTitle>
          <DialogDescription>
            {state?.engine ? "This engine can’t open a browser. " : ""}Open this link on any device, then paste the code or the page’s address.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${id}-url`} className="text-fg1 text-xs leading-4.5 font-medium">Sign-in link</label>
              <div className="flex items-center gap-2">
                <Input id={`${id}-url`} readOnly value={url} onFocus={(event) => event.currentTarget.select()}
                  className="text-fg1 min-w-0 flex-1 font-mono text-xs" />
                <Button variant="secondary" className="shrink-0" onClick={() => void copy()}><Copy aria-hidden="true" />Copy</Button>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${id}-code`} className="text-fg1 text-xs leading-4.5 font-medium">Code or page address</label>
              <Input id={`${id}-code`} type="password" autoComplete="new-password" spellCheck={false} disabled={busy} value={code}
                placeholder="code=… or …/callback?code=…"
                onChange={(event) => setCode(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); finish(); } }}
                className="text-fg1 font-sans text-xs" autoFocus />
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!code.trim()} onClick={finish}>Finish sign-in</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
