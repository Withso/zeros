import type { ReactNode } from "react";

/** Create's page, the same wherever the workspace will be: a row that says for which project, from where and on what, then the box. */
export function CreatePage({ context, children, dialogs, panel, computer }: {
  context: ReactNode; children: ReactNode; dialogs?: ReactNode;
  /** Beside the page, such as a file that is looked at. */
  panel?: ReactNode;
  /** It is for another computer. */
  computer?: boolean;
}) {
  return (
    <main
      data-composer-pane=""
      data-remote-create={computer ? "" : undefined}
      className="bg-bg1 flex min-h-0 min-w-0 flex-1 overflow-hidden"
      aria-labelledby="create-workspace-title"
      aria-describedby="create-workspace-description"
    >
      <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-auto p-8">
        <div className="flex w-full max-w-[640px] flex-col gap-2">
          <h1 id="create-workspace-title" className="sr-only">Create a workspace</h1>
          <p id="create-workspace-description" className="sr-only">Pick a repository and describe a task.</p>
          {dialogs}
          {/* Project and source belong to the selected owner, even during a cold read. */}
          <div data-dispatcher-context="" className="@container/create-context flex min-w-0 items-center gap-1 px-1">{context}</div>
          {children}
        </div>
      </div>
      {panel}
    </main>
  );
}
