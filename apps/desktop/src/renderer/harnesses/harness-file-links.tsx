// A file's menu, the dialog that links it, and a workspace's details with its
// linked files: the production parts over synthetic workspaces. The page's
// Zeros requests are answered by ui-smoke-file-links.mjs.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { fileLink, id, me, organization, workspace } from "../shell/file-links/__tests__/fixtures";

const params = new URLSearchParams(location.search);
window.__ZEROS_NATIVE__ = {
  on: () => () => {},
  async invoke<T>(command: string): Promise<T> {
    if (command === "auth_get_access_token") return { access_token: "synthetic-links-session" } as T;
    if (command === "auth_get_session_user") return { sub: me, accountId: me, email: "fixture@example.test", name: "Fixture", provider: "workos" } as T;
    return null as T;
  },
};
Object.assign(window, { __fileLinksFixture: { fileLink, id } });

async function main() {
  const React = await import("react"), { createRoot } = await import("react-dom/client");
  const { TooltipProvider } = await import("../shared/ui/primitives");
  const { Toaster } = await import("../shared/ui/primitives/elements");
  const { CloudWorkspaceDetails } = await import("../shell/conversation/cloud-workspace-details");
  const { FileItemContextMenu } = await import("../shell/workbench/file-item-menu");
  const { LinkFilesDialogHost } = await import("../shell/file-links/link-files-dialog");
  const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
  const { restoreCloudWorkspaceCatalog } = await import("../state/cloud-workspace-catalog");
  const membership = [{ id: organization, slug: "fixture", name: "Organization A", logo: null, role: "owner" as const, isPersonal: false, defaultTeamId: null,
    workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false as const, canCreate: false as const } }];
  acceptOrganizationSnapshot({ user: { id: me, email: "fixture@example.test", displayName: "Fixture", staffRole: null }, organizations: membership, teams: membership });
  const docs = [workspace(7, "New API"), workspace(9, "Fix export"), workspace(5, "Docs"), workspace(12, "Pricing page", { status: "stopped" })];
  restoreCloudWorkspaceCatalog(docs);
  const doc = docs.find(doc => doc.number === Number(params.get("workspace") ?? 7))!, folder = `cloud://${organization}/${doc.id}`;
  document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark";
  createRoot(document.getElementById("root")!).render(<React.StrictMode><TooltipProvider>
    <main className="bg-bg1 flex min-h-screen flex-col items-start gap-2 p-8">
      <CloudWorkspaceDetails folder={folder} workspace={doc} title={doc.title ?? ""} name={doc.name} />
      {["src/api/export.ts", ".env"].map(path => <FileItemContextMenu key={path} cwd={folder} path={path}><span className="text-fg1 text-xs">{path}</span></FileItemContextMenu>)}
      <FileItemContextMenu cwd={folder} path="src/api/" folder><span className="text-fg1 text-xs">src/api</span></FileItemContextMenu>
    </main>
    <LinkFilesDialogHost />
    <Toaster />
  </TooltipProvider></React.StrictMode>);
}
void main();
