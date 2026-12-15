// Signing in without a browser, inside the server drawer (Cust-MCP-Signin #2):
// the sign-in link to open on any device, then the code or the page's
// address to finish. Replaces the modal while the drawer shows the server.
import { useEffect, useId, useState } from "react";
import { Button } from "../../../shared/ui/primitives/button";
import { Input } from "../../../shared/ui";
import { toast } from "../../../shared/ui/primitives/elements";
import { copyToClipboardWithFallback } from "../../../shared/lib/clipboard";

export function McpNoBrowserSignIn({ name, url, busy, onCancel, onComplete }: {
  name: string;
  url: string;
  busy: boolean;
  onCancel: () => void;
  onComplete: (code: string) => void;
}) {
  const id = useId();
  const [code, setCode] = useState("");
  useEffect(() => { setCode(""); }, [url]);
  const finish = () => { if (!busy && code.trim()) onComplete(code.trim()); };
  const copy = async () => {
    if (await copyToClipboardWithFallback(url)) toast.success("Link copied");
    else toast.error("Couldn’t copy the link. Select it and copy it.");
  };
  return (
    <div role="group" aria-labelledby={`${id}-title`} className="flex flex-col gap-3" data-mcp-no-browser="">
      <div className="flex flex-col gap-0.5">
        <p id={`${id}-title`} className="text-fg1 m-0 text-xs leading-4.5 font-medium">{`Sign in to ${name}`}</p>
        <p className="text-fg3 m-0 text-3xxs leading-4">Open this link on any device, then paste the code or the page’s address.</p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-url`} className="text-fg2 text-3xxs leading-4">Sign-in link</label>
        <div className="flex items-center gap-2">
          <Input id={`${id}-url`} readOnly value={url} onFocus={(event) => event.currentTarget.select()}
            className="text-fg1 min-w-0 flex-1 font-mono text-xs" />
          <Button variant="secondary" onClick={() => void copy()}>Copy</Button>
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-code`} className="text-fg2 text-3xxs leading-4">Code or page address</label>
        <Input id={`${id}-code`} type="password" autoComplete="new-password" spellCheck={false} disabled={busy} value={code}
          onChange={(event) => setCode(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); finish(); } }}
          className="text-fg1 font-sans text-xs" />
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button variant="primary" loading={busy} disabled={!code.trim()} onClick={finish}>Finish sign-in</Button>
      </div>
    </div>
  );
}
