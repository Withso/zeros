// New Bot: two equal columns. The left shows the avatar, the name and the
// Bot's Machine and Model; the right picks a shape and colour.
// Customize takes over the left column. Create saves a profile only: no
// project is chosen, and no machine, workspace or provider request starts
// until the first Send.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, CircleAlert, Cloud, Pencil, Shuffle, X } from "lucide-react";

import { createBot, getBot, listBots, type BotOptions, type BotProfile } from "../../platform/cloud-bots";
import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogContent, DialogTitle } from "../../shared/ui/primitives/dialog";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Input } from "../../shared/ui/primitives/input";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import { useWorkspaceStore } from "../../state/workspace-store";
import { AgentIcon } from "../agent/agent-icon";
import { requestProviderSettings } from "../settings/settings-navigation";
import {
  AvatarColorRow,
  AvatarCustomize,
  AvatarShapeGrid,
  BotAvatar,
  createAvatarMotionSource,
  normalizeAvatar,
  randomAvatar,
  randomBotName,
  type BotAvatarConfig,
} from "./avatar";
import { createOneBot } from "./bot-create";
import { BotModelMenu } from "./bot-model-menu";
import { BotRetryLine } from "./bot-retry-line";
import { BLOCKER_TITLE, botEffortLabel, errorText, fitChoice, missingBotAgentText, modelLabel, type ModelChoice } from "./bots-model";
import { botsListCache, publishProfile, refreshBotsList, scopeKey, useNewBotModels, type BotsScope } from "./bots-data";
import { newBotDraft, type NewBotDraft } from "./bots-nav";

export const BOT_NAME_MAX = 40;

const ROW_VALUE = cn(
  "text-fg2 -mr-1.5 inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md pr-1.5 pl-2 text-xs leading-4.5 outline-none",
  "hover:bg-selected-bg hover:text-fg1 data-[state=open]:bg-selected-bg data-[state=open]:text-fg1 focus-visible:inset-ring focus-visible:inset-ring-accent",
);

export interface BotCreatorProps {
  scope: BotsScope;
  /** Named where the owner's agents are connected; null in Personal. */
  organizationName: string | null;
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
  // A trip to Settings unmounts the dialog; coming back finds the same Bot.
  const [draft] = useState(() => newBotDraft(scopeKey(scope)));
  const [avatar, setAvatar] = useState<BotAvatarConfig>(() => draft.avatar ?? randomAvatar());
  const [name, setName] = useState(() => draft.name ?? randomBotName());
  const [choice, setChoice] = useState<ModelChoice | null>(draft.choice ?? null);
  const [customizing, setCustomizing] = useState(false);
  // Each open starts from its own shuffle; Shuffle moves to the next one.
  const [seed, setSeed] = useState(() => draft.seed ?? Math.floor(Math.random() * 0x7fffffff));
  useEffect(() => { Object.assign(draft, { avatar, name, choice, seed }); }, [avatar, choice, draft, name, seed]);
  // The preview mirrors the selected tile's motion; each New Bot has its own source.
  const [motionSource] = useState(createAvatarMotionSource);
  const previewLink = useMemo(() => ({ source: motionSource, key: avatar.type }), [motionSource, avatar.type]);
  const [nameError, setNameError] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Unknown: the answer was lost, and the same request is being asked again.
  const [creating, setCreating] = useState<"pending" | "unknown" | null>(() => (draft.attempt?.open ? "unknown" : null));
  const nameRef = useRef<HTMLInputElement>(null);

  const models = useNewBotModels(scope);
  const ready = models.options;

  // Fit the model to what the organization offers, keeping the owner's pick where it still applies.
  useEffect(() => {
    if (!ready) return;
    setChoice((previous) => fitChoice(ready, previous ?? {}));
  }, [ready]);

  const trimmed = name.trim();
  const noModels = !!ready && !fitChoice(ready);
  const blocker = noModels
    ? models.missing ? missingBotAgentText(models.missing, organizationName) : "No models are available to this organization"
    : !ready ? (models.error ? "Couldn’t load models" : "Loading models")
      : !choice ? "Loading models" : null;

  const running = useRef<AbortController | null>(null);
  const ask = useCallback(async (attempt: NonNullable<NewBotDraft["attempt"]>, asked: boolean) => {
    const abort = new AbortController();
    running.current = abort;
    const input = JSON.parse(attempt.body) as Parameters<typeof createBot>[1];
    attempt.open = true;
    setCreating(asked ? "unknown" : "pending");
    setFailure(null);
    const outcome = await createOneBot({
      create: () => createBot(scope.organizationId, input, attempt.key),
      find: async () => {
        const looks = JSON.stringify(normalizeAvatar(input.avatar));
        const made = (await listBots(scope.organizationId)).find((bot) =>
          !attempt.known.includes(bot.id) && bot.name === input.name && JSON.stringify(normalizeAvatar(bot.avatar)) === looks);
        return made ? getBot(scope.organizationId, made.id) : null;
      },
      onUnknown: () => setCreating("unknown"),
      signal: abort.signal,
      asked,
    });
    if (outcome.kind !== "stopped") attempt.open = false;
    if (outcome.kind === "created") publishProfile(scope, outcome.profile);
    // New Bot closed meanwhile: its Bot, if there is one, shows in the list.
    if (abort.signal.aborted) return refreshBotsList(scope);
    if (outcome.kind === "created") return onCreated(outcome.profile);
    setCreating(null);
    if (outcome.kind === "refused") setFailure(errorText(outcome.error, "Couldn’t create the Bot."));
  }, [onCreated, scope]);

  // Back from Settings while the answer is still unknown: go on asking.
  const askRef = useRef(ask);
  askRef.current = ask;
  useEffect(() => {
    if (draft.attempt?.open) void askRef.current(draft.attempt, true);
    return () => running.current?.abort();
  }, [draft]);

  const submit = useCallback(() => {
    if (creating) return;
    if (!trimmed) {
      setNameError(true);
      nameRef.current?.focus();
      return;
    }
    if (!ready || !choice) return;
    if (navigator.onLine === false) return setFailure(BLOCKER_TITLE.offline);
    const body = JSON.stringify({
      name: trimmed, avatar, instructions: null,
      agent: choice.agent, model: choice.model, effort: choice.effort, fast: choice.fast,
    });
    if (draft.attempt?.body !== body) {
      const known = botsListCache.peekSnapshot(scopeKey(scope)).data?.map((bot) => bot.id) ?? [];
      draft.attempt = { key: crypto.randomUUID(), body, known, open: false };
    }
    void ask(draft.attempt, false);
  }, [ask, avatar, choice, creating, draft, ready, scope, trimmed]);
  // What was sent is what is being saved: nothing changes until the answer is there.
  const held = creating ? { inert: "" } : {};

  // Settings opens at Claude, with Cursor's tab beside it.
  const connectAgent = () => {
    requestProviderSettings("claude");
    useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  };

  return (
    <DialogContent
      className="flex h-160 max-h-full max-w-260 flex-row overflow-hidden"
      showCloseButton={false}
      aria-describedby={undefined}
      onSubmitShortcut={submit}
      submitDisabled={!!blocker || !!creating}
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
        {...held}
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
            <BotAvatar avatar={avatar} size={customizing ? 140 : 228} motion="idle" link={previewLink} label={`${trimmed || "New Bot"}’s avatar`} />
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
                  waiting={!ready && !models.error}
                  error={models.error}
                  onRetry={models.retry}
                  onConnect={models.missing ? connectAgent : undefined}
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
        <div className="text-fg2 mt-4 mb-1.5 flex items-center justify-between text-3xxs leading-4" {...held}>
          <span id="bots-creator-shapes">Shapes</span>
          <Tooltip label="Shuffle">
            <IconButton type="button" size="compact" label="Shuffle shapes" onClick={() => setSeed((value) => value + 1)} data-bots-shuffle="">
              <Shuffle strokeWidth={1.5} />
            </IconButton>
          </Tooltip>
        </div>
        <div className="border-border1 min-h-40 flex-1 overflow-y-auto rounded-lg border" role="group" aria-labelledby="bots-creator-shapes" {...held}>
          <AvatarShapeGrid value={avatar} onChange={setAvatar} seed={seed} motionSource={motionSource} />
        </div>
        <div className="mt-3" {...held}>
          <AvatarColorRow value={avatar} onChange={setAvatar} />
        </div>
        <div className="mt-4 flex min-h-7 items-center justify-end gap-2">
          <span
            className={cn("flex min-w-0 flex-1 items-center gap-1.5 text-3xxs leading-4 text-balance", failure || creating ? "text-fg2" : "text-fg3")}
            role={failure ? "alert" : undefined}
            aria-live="polite"
            data-bots-creator-hint=""
          >
            {failure && <CircleAlert className="text-red-text size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />}
            {creating === "unknown" && <ZerosSpinner size={12} />}
            <span className="min-w-0">
              {creating === "unknown" ? `Checking whether ${trimmed} was saved` : failure ?? (noModels ? blocker : "")}
            </span>
          </span>
          <Button type="button" variant="secondary" disabled={!!creating} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            type="button"
            variant="primary"
            loading={creating === "pending"}
            disabled={creating === "unknown"}
            aria-disabled={blocker ? true : undefined}
            aria-description={blocker ?? undefined}
            onClick={() => { if (!blocker) submit(); }}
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

function ModelRow({
  options,
  choice,
  onChange,
  waiting,
  error,
  onRetry,
  onConnect,
}: {
  options: BotOptions | null;
  choice: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
  waiting: boolean;
  error: unknown;
  onRetry: () => void;
  /** No agent a Bot runs on is connected: the row offers to connect one. */
  onConnect?: () => void;
}) {
  const summary = useMemo(() => {
    if (!options || !choice) return null;
    return { label: modelLabel(options, choice.agent, choice.model).replace(/^Claude\s+/i, ""), effort: choice.effort };
  }, [choice, options]);
  if (error) return <BotRetryLine cause="Couldn’t load models" onRetry={onRetry} small className="h-8 px-2" />;
  if (onConnect) {
    return <Button type="button" variant="secondary" onClick={onConnect} data-bots-connect-agent="">Connect Claude or Cursor</Button>;
  }
  if (!options || !choice || !summary) {
    return (
      <span className="text-fg3 -mr-1.5 inline-flex h-7 min-w-0 items-center px-1.5 text-xs leading-4.5" aria-busy={waiting || undefined} data-bots-model-pending="">
        {waiting ? <SkeletonLine className="w-28" /> : "No models available"}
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
