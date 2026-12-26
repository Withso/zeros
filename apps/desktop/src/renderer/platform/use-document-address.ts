import { useEffect, useState } from "react";
import { isNativeRuntime, nativeInvoke } from "./runtime";

/** A srcdoc frame inherits the app's script policy, which blocks the document's own script. So the app serves such a
 * document from an address of its own. Undefined while the app is asked; null where there is none, as in a browser. */
export function useDocumentAddress(html: string | undefined, kind?: "design"): string | null | undefined {
  const native = isNativeRuntime();
  const [opened, setOpened] = useState<{ html: string; url: string | null }>();
  useEffect(() => {
    if (!html || !native) return;
    let current = true, url: string | undefined;
    const close = () => { if (url) void nativeInvoke("artifact_close", { url }).catch(() => {}); };
    nativeInvoke<string>("artifact_open", { html, ...(kind && { kind }) }).then(answer => {
      url = answer;
      if (current) setOpened({ html, url }); else close();
    }, () => { if (current) setOpened({ html, url: null }); });
    return () => { current = false; setOpened(undefined); close(); };
  }, [html, kind, native]);
  return !native ? null : opened && opened.html === html ? opened.url : undefined;
}
