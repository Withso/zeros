import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

// MainShellBody renders the sidebar, conversation and Workbench. Background
// coordinators subscribe to Git refresh keys and streaming chats; called from
// MainShellBody, each Git refresh or agent start/stop re-rendered the whole shell.
it("keeps background coordinator subscriptions out of the shell body", () => {
  const source = readFileSync(new URL("../../app-shell.tsx", import.meta.url), "utf8");
  const file = ts.createSourceFile("app-shell.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const body = file.statements.find(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "MainShellBody",
  )!.getText(file);
  for (const hook of ["useGitRefreshCoordinator(", "useWorkspacePrSync(", "useGitRefreshKey("])
    expect(body).not.toContain(hook);
  expect(body).toContain("<GitRefreshCoordinator />");
  expect(body).toContain("<WorkspacePrSync workspace={prSyncWorkspace} />");
});
