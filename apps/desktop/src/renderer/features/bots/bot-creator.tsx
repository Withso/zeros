// New Bot: two equal columns. The left shows the avatar, the name and the
// Bot's Project, Machine and Model; the right picks a shape and colour.
// Customize takes over the left column. Create saves a profile only: no
// machine, workspace or provider request starts until the first Send.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, Cloud, Pencil, Shuffle, X } from "lucide-react";

import { createBot, type BotOptions, type BotProfile } from "../../platform/cloud-bots";
import type { CloudProject, CloudProjects } from "../../platform/cloud-github-levels";
import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogContent, DialogTitle } from "../../shared/ui/primitives/dialog";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Input } from "../../shared/ui/primitives/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { AgentIcon } from "../agent/agent-icon";
import {
  AvatarColorRow,
  AvatarCustomize,
  AvatarShapeGrid,
  BotAvatar,
  randomAvatar,
  randomBotName,
  type BotAvatarConfig,
} from "./avatar";
import { BotModelMenu } from "./bot-model-menu";
import { BotRetryLine } from "./bot-retry-line";
import { botEffortLabel, errorText, fitChoice, modelLabel, type ModelChoice } from "./bots-model";
import { publishProfile, useBotOptions, useBotProjects, type BotsScope } from "./bots-data";
import { ControlPlaneError } from "../team/control-plane";

export const BOT_NAME_MAX = 40;

const ROW_VALUE = cn(
  "text-fg2 -mr-1.5 inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-1.5 pl-2 text-xs leading-4.5 outline-none",
  "hover:bg-selected-bg hover:text-fg1 data-[state=open]:bg-selected-bg data-[state=open]:text-fg1 focus-visible:inset-ring focus-visible:inset-ring-accent",
);

export interface BotCreatorProps {
  scope: BotsScope;
  organizationName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (profile: BotProfile) => void;
}

export function BotCreator(props: BotCreatorProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open && <CreatorBody {...props} />}
    </Dialog>
  );
}

function CreatorBody({ scope, organizationName, onOpenChange, onCreated }: BotCreatorProps) {
  const [avatar, setAvatar] = useState<BotAvatarConfig>(() => randomAvatar());
  const [name, setName] = useState(() => randomBotName());
  const [projectId, setProjectId] = useState<string | null>(null);
  const [choice, setChoice] = useState<ModelChoice | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const [seed, setSeed] = useState(0);
  const [nameError, setNameError] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  // One key per exact request: a transport retry of the same input reuses it.
  const attempt = useRef<{ key: string; body: string } | null>(null);

  const projects = useBotProjects(scope);
  const options = useBotOptions(scope, projectId);
  const project = projects.data?.projects.find((entry) => entry.id === projectId) ?? null;
  const ready = options.data && options.data.projectId === projectId ? options.data : null;

  // Fit the model to what this project's options offer, keeping the owner's pick where it still applies.
  useEffect(() => {
    if (!ready) return;
    setChoice((previous) => fitChoice(ready, previous ?? {}));
  }, [ready]);

  const trimmed = name.trim();
  const blocker = !projectId ? "Choose a project to create this Bot"
    : !ready || !choice ? (options.readError ? null : "Loading the project’s models")
      : null;

  const submit = useCallback(async () => {
    if (creating) return;
    if (!trimmed) {
      setNameError(true);
      nameRef.current?.focus();
      return;
    }
    if (!projectId || !ready || !choice) return;
    const input = {
      name: trimmed, avatar, projectId, projectRevision: ready.projectRevision, instructions: null,
      agent: choice.agent, model: choice.model, effort: choice.effort, fast: choice.fast,
    };
    const body = JSON.stringify(input);
    if (attempt.current?.body !== body) attempt.current = { key: crypto.randomUUID(), body };
    setCreating(true);
    setFailure(null);
    try {
      const profile = await createBot(scope.organizationId, input, attempt.current.key);
      publishProfile(scope, profile);
      onCreated(profile);
    } catch (error) {
      if (error instanceof ControlPlaneError && error.code === "project_changed") {
        attempt.current = null;
        options.refresh();
        setFailure("The project changed. Check its model and create again.");
      } else {
        setFailure(errorText(error, "Couldn’t create the Bot."));
      }
    } finally {
      setCreating(false);
    }
  }, [avatar, choice, creating, onCreated, options, projectId, ready, scope, trimmed]);

  return (
    <DialogContent
      className="flex h-160 max-h-full max-w-260 flex-row overflow-hidden"
      showCloseButton={false}
      aria-describedby={undefined}
      onSubmitShortcut={() => void submit()}
      submitDisabled={!!blocker || creating}
      onEscapeKeyDown={(event) => {
        if (!customizing) return;
        event.preventDefault();
        setCustomizing(false);
      }}
      data-bots-creator=""
    >
      <section
        className={cn(
          "bg-bg2 my-2 ml-2 flex min-h-0 min-w-0 flex-1 basis-0 flex-col overflow-hidden rounded-lg",
          !customizing && "justify-center pb-6",
        )}
        data-view={customizing ? "customize" : "gallery"}
      >
        {customizing && (
          <div className="flex h-12 shrink-0 items-center gap-1 px-2">
            <Tooltip label="Back" shortcut="Esc">
              <IconButton type="button" size="standard" label="Back" onClick={() => setCustomizing(false)} data-bots-customize-back="">
                <ArrowLeft strokeWidth={1.5} />
              </IconButton>
            </Tooltip>
            <span className="text-fg1 text-sm font-medium">Customize</span>
          </div>
        )}
        <div className={cn("grid shrink-0 place-items-center", customizing ? "h-38" : "h-59")} data-bots-creator-stage="">
          {/* The pencil sits on the avatar's lower right, wherever the stage centres it. */}
          <div className="relative">
            <BotAvatar avatar={avatar} size={customizing ? 140 : 228} motion="still" label={`${trimmed || "New Bot"}’s avatar`} />
            {!customizing && (
              <Tooltip label="Customize avatar">
                <IconButton
                  type="button"
                  size="standard"
                  label="Customize avatar"
                  className="bg-bg1 border-border3 text-fg2 hover:bg-bg2-hover hover:text-fg1 absolute top-39.5 left-41 size-9 rounded-full border"
                  onClick={() => setCustomizing(true)}
                  data-bots-customize=""
                >
                  <Pencil strokeWidth={1.5} />
                </IconButton>
              </Tooltip>
            )}
          </div>
        </div>
        {customizing ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
            <AvatarCustomize value={avatar} onChange={setAvatar} onDone={() => setCustomizing(false)} />
          </div>
        ) : (
          <div className="flex shrink-0 flex-col items-center gap-2.5 px-6 pt-4">
            <label htmlFor="bots-creator-name" className="sr-only">Bot name</label>
            <Input
              ref={nameRef}
              id="bots-creator-name"
              value={name}
              maxLength={BOT_NAME_MAX}
              autoComplete="off"
              spellCheck={false}
              placeholder="Name your Bot"
              aria-invalid={nameError || undefined}
              aria-describedby={nameError ? "bots-creator-name-error" : undefined}
              className="bg-bg1 h-9 w-59 max-w-full border-transparent px-3 text-center text-base font-semibold"
              onChange={(event) => { setName(event.target.value); setNameError(false); }}
              data-bots-creator-name=""
            />
            {nameError && (
              <p id="bots-creator-name-error" className="text-red-text -mt-1 m-0 text-3xxs leading-4" role="alert">
                Add a name to create this Bot.
              </p>
            )}
            <dl className="border-border1 m-0 mx-2 mt-1.5 flex flex-col self-stretch border-t">
              <DetailRow label="Project">
                <ProjectPicker
                  organizationName={organizationName}
                  projects={projects.data}
                  loading={projects.data === undefined && !projects.readError}
                  error={projects.readError}
                  onRetry={projects.refresh}
                  project={project}
                  onPick={(id) => { setProjectId(id); setFailure(null); }}
                />
              </DetailRow>
              <DetailRow label="Machine">
                <Tooltip label="Each Bot works on its own Cloud machine">
                  <span className="text-fg2 -mr-1.5 inline-flex h-7 min-w-0 items-center gap-1.5 px-1.5 text-xs leading-4.5" tabIndex={0}>
                    <Cloud className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                    Cloud
                  </span>
                </Tooltip>
              </DetailRow>
              <DetailRow label="Model">
                <ModelRow
                  options={ready}
                  choice={choice}
                  onChange={setChoice}
                  waiting={!!projectId && !ready && !options.readError}
                  error={projectId && !ready ? options.readError : null}
                  onRetry={options.refresh}
                />
              </DetailRow>
            </dl>
          </div>
        )}
      </section>
      <section className="flex min-h-0 min-w-0 flex-1 basis-0 flex-col px-6 pt-5 pb-5">
        <div className="flex items-start gap-3 pr-6">
          <DialogTitle className="text-fg1 m-0 min-w-0 flex-1 text-base font-semibold">New Bot</DialogTitle>
        </div>
        <Tooltip label="Close" shortcut="Esc">
          <IconButton type="button" size="standard" label="Close" className="absolute top-3.5 right-3.5" onClick={() => onOpenChange(false)}>
            <X strokeWidth={1.5} />
          </IconButton>
        </Tooltip>
        <div className="text-fg2 mt-4 mb-1.5 flex items-center justify-between text-3xxs leading-4">
          <span id="bots-creator-shapes">Shapes</span>
          <Tooltip label="Shuffle">
            <IconButton type="button" size="compact" label="Shuffle shapes" onClick={() => setSeed((value) => value + 1)} data-bots-shuffle="">
              <Shuffle strokeWidth={1.5} />
            </IconButton>
          </Tooltip>
        </div>
        <div className="border-border1 min-h-40 flex-1 overflow-y-auto rounded-lg border" role="group" aria-labelledby="bots-creator-shapes">
          <AvatarShapeGrid value={avatar} onChange={setAvatar} seed={seed} />
        </div>
        <div className="mt-3">
          <AvatarColorRow value={avatar} onChange={setAvatar} />
        </div>
        <div className="mt-4 flex min-h-7 items-center justify-end gap-2">
          <span
            className={cn("min-w-0 flex-1 text-3xxs leading-4", failure ? "text-red-text" : "text-fg3")}
            role={failure ? "alert" : undefined}
            aria-live="polite"
            data-bots-creator-hint=""
          >
            {failure ?? (projectId ? "" : blocker)}
          </span>
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            type="button"
            variant="primary"
            loading={creating}
            aria-disabled={blocker ? true : undefined}
            aria-description={blocker ?? undefined}
            onClick={() => { if (!blocker) void submit(); }}
            data-bots-create=""
          >
            Create
          </Button>
        </div>
      </section>
    </DialogContent>
  );
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="border-border1 flex min-h-10 min-w-0 items-center justify-between gap-3 border-b">
      <dt className="text-fg1 shrink-0 text-xs leading-4.5">{label}</dt>
      <dd className="m-0 flex min-w-0 justify-end">{children}</dd>
    </div>
  );
}

const repositoriesLabel = (count: number) => `${count} ${count === 1 ? "repository" : "repositories"}`;
const reposShort = (count: number) => `${count} ${count === 1 ? "repo" : "repos"}`;

function ProjectPicker({
  organizationName,
  projects,
  loading,
  error,
  onRetry,
  project,
  onPick,
}: {
  organizationName: string;
  projects: CloudProjects | null | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  project: CloudProject | null;
  onPick: (id: string) => void;
}) {
  const list = projects?.projects ?? [];
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger className={ROW_VALUE} aria-label={`Project: ${project?.name ?? "Choose a project"}`} data-bots-project-trigger="">
        {project ? (
          <>
            <span className="min-w-0 truncate">{project.name}</span>
            <span className="text-fg3 shrink-0">{reposShort(project.repositories.length)}</span>
          </>
        ) : (
          <span className="min-w-0 truncate">Choose a project</span>
        )}
        <ChevronDown className="text-fg3 size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-80" data-bots-project-menu="">
        <DropdownMenuLabel className="text-fg3">Projects in {organizationName}</DropdownMenuLabel>
        {loading ? (
          <div className="flex flex-col gap-2 px-2 py-2" aria-busy="true" aria-label="Loading projects">
            <SkeletonLine className="w-40" />
            <SkeletonLine className="w-52" />
          </div>
        ) : error ? (
          <BotRetryLine cause="Couldn’t load projects" onRetry={onRetry} small className="px-2 py-1" />
        ) : projects === null ? (
          <p className="text-fg2 m-0 px-2 py-2 text-xs leading-4.5">Projects aren’t available in this organization.</p>
        ) : list.length === 0 ? (
          <p className="text-fg2 m-0 px-2 py-2 text-xs leading-4.5">
            No projects yet. Add one under Settings → Cloud to give a Bot repositories.
          </p>
        ) : (
          <DropdownMenuRadioGroup aria-label={`Projects in ${organizationName}`} value={project?.id ?? ""} onValueChange={onPick}>
            {list.map((entry) => (
              <DropdownMenuRadioItem key={entry.id} value={entry.id} className="items-start py-1.5" data-bots-project={entry.id}>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-fg1 flex min-w-0 items-baseline gap-2 text-xs leading-4.5">
                    <span className="truncate">{entry.name}</span>
                    <span className="text-fg3 shrink-0 text-3xxs">{repositoriesLabel(entry.repositories.length)}</span>
                  </span>
                  <span className="text-fg3 truncate text-3xxs leading-4">
                    {entry.repositories.map((repository) => repository.repository.split("/").pop()).join(", ")}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
        <DropdownMenuSeparator />
        <p className="text-fg3 m-0 px-2 py-1 text-3xxs leading-4">The Bot works only in this project’s repositories.</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ModelRow({
  options,
  choice,
  onChange,
  waiting,
  error,
  onRetry,
}: {
  options: BotOptions | null;
  choice: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
  waiting: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const summary = useMemo(() => {
    if (!options || !choice) return null;
    return { label: modelLabel(options, choice.agent, choice.model).replace(/^Claude\s+/i, ""), effort: choice.effort };
  }, [choice, options]);
  if (error) return <BotRetryLine cause="Couldn’t load models" onRetry={onRetry} small className="h-8 px-2" />;
  if (!options || !choice || !summary) {
    return (
      <span className="text-fg3 -mr-1.5 inline-flex h-7 min-w-0 items-center px-1.5 text-xs leading-4.5" aria-busy={waiting || undefined} data-bots-model-pending="">
        {waiting ? <SkeletonLine className="w-28" /> : "Choose a project first"}
      </span>
    );
  }
  return (
    <BotModelMenu
      options={options}
      choice={choice}
      onChange={onChange}
      triggerClassName={ROW_VALUE}
      triggerLabel={`Model: ${summary.label}${summary.effort ? ` ${botEffortLabel(choice.agent, summary.effort)}` : ""}${choice.fast ? " Fast" : ""}`}
    >
      <AgentIcon agentId={choice.agent} iconUrl={null} size={14} />
      <span className="min-w-0 truncate">{summary.label}</span>
      {summary.effort && <span className="text-fg3 shrink-0">{botEffortLabel(choice.agent, summary.effort)}</span>}
      {choice.fast && <span className="text-fg3 shrink-0">Fast</span>}
      <ChevronDown className="text-fg3 size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
    </BotModelMenu>
  );
}
