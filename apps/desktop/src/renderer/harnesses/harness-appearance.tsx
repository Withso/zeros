import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { PatchDiff } from "@pierre/diffs/react";
import { AppearancePanel } from "../features/settings/appearance-panel";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { zerosDiffOptions } from "../shared/theme/diff-theme";
import { CodeEditor } from "../shell/workbench/tabs/code-editor";
import { LogTerminal, type LogTerminalHandle } from "../shell/terminal/log-terminal";

const query = new URLSearchParams(location.search);
let failed = query.has("failed");
window.__ZEROS_NATIVE__ = {
  async invoke<T>(command: string) {
    if (command !== "list_code_fonts") return undefined as T;
    if (failed) {
      failed = false;
      throw new Error("Unavailable");
    }
    return ["Liberation Mono", "Menlo", "Monaco", "Source Code Pro"] as T;
  },
  on: () => () => {},
};

const patch = `diff --git a/src/orders.ts b/src/orders.ts
--- a/src/orders.ts
+++ b/src/orders.ts
@@ -1,5 +1,6 @@
 export function openOrders(orders: Order[]) {
-  return orders.filter(order => order.closed === false);
+  return orders.filter(order => order.status === "open")
+    .sort((a, b) => a.createdAt - b.createdAt);
 }

 export const isPaid = (order: Order) => order.status === "paid";
`;

function PreviewTerminal() {
  const log = useRef<LogTerminalHandle>(null);
  useEffect(() => { log.current?.show("\uE0B0 i => i === 1"); }, []);
  return <LogTerminal visible shown ref={log} />;
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <main className="mx-auto h-screen max-w-3xl overflow-auto p-6">
      <AppearancePanel />
      <section aria-label="Diff" className="bg-bg1-raised border-border1 my-8 overflow-hidden rounded-xl border">
        <PatchDiff patch={patch} options={zerosDiffOptions({ diffStyle: "unified" })} />
      </section>
      <div className="zeros-agent-md"><code>i =&gt; i === 1</code></div>
      <kbd>Enter</kbd>
      <CodeEditor compact value="const same = (a, b) => a === b;" onCreateView={view => {
        Object.assign(window, { editorWidth: () => view.defaultCharacterWidth });
      }} />
      <div className="h-40"><PreviewTerminal /></div>
    </main>
  </TooltipProvider>,
);
