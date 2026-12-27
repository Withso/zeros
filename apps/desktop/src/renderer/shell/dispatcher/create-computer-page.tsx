import type { ReactNode } from "react";
import { ComposerTray } from "../../features/agent/composer-tray";
import { PermissionToggle } from "../../features/agent/composer-pills";
import type { RemoteMachine } from "../../features/remote-hosts/remote-workspaces-sync";
import { RepositoryIcon } from "../../features/repositories/repository-icon";
import { DropdownMenuItem } from "../../shared/ui/primitives/dropdown-menu";
import type { Project } from "../../state/projects-store";
import { AgentModelPicker } from "./agent-model-picker";
import { CloudComputerSourcePicker, CloudCreateTarget } from "./cloud-computer-source";
import { CreateBox } from "./create-box";
import { CreatePage } from "./create-page";
import { CREATE_PICKER_SEARCH_MIN, nameMatches, useCreatePickerQuery } from "./create-picker-search";
import { CreateProjectMenu } from "./create-project-menu";
import { useComputerCreate } from "./use-computer-create";

/** Create for a workspace on another computer, from the same parts as This Mac's and Cloud's. */
export function CreateComputerPage({ picker, ...place }: { account: string; machine: RemoteMachine; active: boolean; projects: readonly Project[]; /** "Run on". */ picker: ReactNode }) {
  const { active } = place, { composer, preview, openFocus, project, source, target, tray, writable, attach, model, mode, create } = useComputerCreate(place);
  const [query, setQuery] = useCreatePickerQuery(project.open);
  const rows = project.rows.length >= CREATE_PICKER_SEARCH_MIN ? project.rows.filter(row => nameMatches(row.name, query)) : project.rows;
  const menus = { reads: source.reads, readKey: source.readKey, defaultBranch: source.defaultBranch, active, disabled: source.disabled };
  return (
    <CreatePage computer panel={preview.panel} context={<>
      <CreateProjectMenu label={project.selected?.name ?? "Choose project"} name={project.selected?.name} open={project.open} onOpenChange={project.onOpenChange} disabled={project.disabled}
        count={project.rows.length} shown={rows.length} query={query} onQuery={setQuery}>
        {rows.map(row => (
          <DropdownMenuItem key={row.repositoryId} data-selected={row.repositoryId === project.selected?.repositoryId || undefined} onSelect={() => project.onSelect(row.repositoryId)}>
            {row.project && <span className="bg-bg2-hover inline-flex size-3.5 items-center justify-center rounded-sm text-xs"><RepositoryIcon project={row.project} className="size-full rounded-sm" /></span>}
            <span className="truncate">{row.name}</span>
          </DropdownMenuItem>
        ))}
      </CreateProjectMenu>
      {source.repository && <CloudComputerSourcePicker key={project.selected?.repositoryId} {...menus} placement="computer" source={source.source} own={source.own} waiting={source.waiting} off={source.off}
        repository={source.repository} value={source.value} onChange={source.onChange} openRequestId={source.request} onOpenRequestHandled={source.onRequestHandled} issueActions={source.issueActions} />}
      {target && <CloudCreateTarget key={`${project.selected?.repositoryId} target`} {...menus} source={source.value} value={target.value} onChange={target.onChange} />}
      {picker}
    </>}>
      <section aria-label="Workspace prompt">
        <ComposerTray {...tray}>
          <CreateBox
            composer={composer} active={active} writable={writable} focusOnReady={openFocus.requested} onFocused={openFocus.take} attach={attach} create={create}
            pills={<>
              <AgentModelPicker agents={null} offered={model.offered} onManageOffered={model.managed} initialize={model.catalog}
                value={model.shown && model.agent ? { agentId: model.agent.id, agentName: model.agent.name, model: model.shown.model } : null}
                effort={model.shown?.effort ?? null} fast={!!model.shown?.fast} speed={model.shown?.speed} disabled={model.disabled}
                onOpen={model.onOpen} onCloseFocus={composer.focus} onConfigure={(_, changed) => model.onConfigure(changed)} onChange={model.onChange} />
              {mode && <PermissionToggle agentId={mode.agentId} model={mode.model} availableModes={mode.available} currentModeId={mode.current} disabled={mode.disabled} cycleRef={mode.cycle} onSelectMode={mode.onSelect} />}
            </>}
          />
        </ComposerTray>
      </section>
    </CreatePage>
  );
}
