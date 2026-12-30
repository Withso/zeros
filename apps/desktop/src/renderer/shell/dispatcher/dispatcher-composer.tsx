import { editedCreateDraft } from "../../state/create-draft-target";
import { chatSpeed, type ChatSpeed } from "@zeros/protocol/codex-service-tiers";
import type { GithubIssue } from "@zeros/protocol/github-issues";
// ──────────────────────────────────────────────────────────
// DispatcherComposer — the "What do you want to work on?" composer
// ──────────────────────────────────────────────────────────
//
// The new-workspace dispatcher's body. Reuses the SAME TipTap composer
// (useComposerEditor) the chat surfaces use, the shared pill block
// (configured AgentModelPicker · Permissions), the same "+" menu (Add
// attachment / Link workspaces), and a primary "Create" button in place of
// Send. There is no live agent session here — the editor only serializes
// text + inline mention/attachment pills, and the pill state + linked dirs +
// permission posture are held locally (seeded from the default agent's
// new-chat born defaults), so "Create" can stamp the fresh chat.
//
// The card is CreateBox, which Create on another computer uses too. It shares
// the workspace composer's 106px resting height and 18px corners.
// Project/source context is outside this card, owned by Create.
//
// Empty composer → Create still works: the parent creates the workspace on the
// chosen agent/model with no first turn. Non-empty → seed + auto-send.
//
// The optional Design presentation hides the prompt and runs the parent's
// Design create callback. The Create page itself uses only the Code composer.
// ──────────────────────────────────────────────────────────

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { choiceIsOffered, createModelChoice, setCreateModelChoice } from "./create-model-choice";
import { getCloudCreateRecovery, subscribeCloudCreateRecovery } from "./cloud-create-outcome";
import { FolderInput, PenTool } from "lucide-react";

import { DropdownMenuItem } from "../../shared/ui/primitives/dropdown-menu";
import {
  useComposerEditor,
  type ComposerSerialized,
} from "../../features/agent/composer-editor";
import { PermissionToggle } from "../../features/agent/composer-pills";
import {
  agentHasPermissionMenu,
  coerceModeIdForModel,
  nativeModeIdForPosture,
  permissionForAgentMode,
} from "../../features/agent/model-catalog";
import {
  newChatBornDefaults,
  rememberPermissionMode,
} from "../../features/agent/new-chat-defaults";
import { resolveModelConfiguration } from "../../features/agent/model-preferences";
import { pickAgentForNewChat } from "../../features/settings/default-agent";
import { AddedDirectories } from "../../features/agent/added-directories";
import { WorkspaceDirectoryPicker } from "../../features/agent/workspace-directory-picker";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import type { AvailableCommand } from "../../platform/bridge/agent-events";
import {
  agentCommandCatalog,
  agentCommandCatalogKey,
  fetchAgentCommandCatalog,
  loadAgentCommandCatalog,
} from "../../platform/agent-command-catalog";
import { useCachedRead } from "../../state/use-cached-read";
import type { ChatEffort, ChatPermissionMode } from "../../state/store";
import type { DesignDirectoryTarget } from "../../state/design-directory-target";
import type { WorkspaceMode } from "../../shared/ui/workspace-mode-header";
import {
  AgentModelPicker,
  type AgentModelSelection,
} from "./agent-model-picker";
import { CreateBox } from "./create-box";
import { attachIssue } from "./create-issue";
import { toast } from "../../shared/ui/primitives/elements";
import { createComposerDrafts, type CreateModelChoice } from "../../state/create-composer-drafts";
import { prepareAttachmentSource, supplyLegacyAttachmentBytes } from "../../features/agent/attachment-sources";
import type { ComposerAttachment } from "../../features/agent/composer-attachments";
import { textToDoc } from "../../features/agent/composer-editor/serialize";

/** What the page knows about creating a DESIGN workspace for the selected
 *  repository — the composer only presents it. */
export interface DispatcherDesignCreate {
  /** Selected repository's display name, for the summary copy. */
  projectName: string | null;
  /** The engine's entry preview: undefined while unknown, null when the engine
   *  could not preview, else the folder and whether it already exists. */
  target: DesignDirectoryTarget | null | undefined;
  loading: boolean;
  /** Create pressed while in Design mode. */
  onCreate: () => void;
}

/** The sentence the Design summary shows for an entry preview. Pure, so the
 *  copy has a test without a React tree. */
export function designCreateSummary(
  design: Pick<DispatcherDesignCreate, "target" | "loading">,
): string {
  const { target, loading } = design;
  if (target === undefined) {
    return loading
      ? "Checking this repository's design folder…"
      : "Opens on the design canvas. The design folder is resolved when the workspace is created.";
  }
  if (target === null) {
    return "Opens on the design canvas. The design folder is resolved when the workspace is created.";
  }
  return target.exists
    ? `Opens the design folder “${target.directory}” on the canvas.`
    : `Creates the design folder “${target.directory}” in this repository and opens it on the canvas.`;
}

/** Everything the parent needs to create + (optionally) dispatch. `serialized`
 *  is null when the composer is empty — create the workspace with no first
 *  turn. */
export interface DispatcherCreatePayload {
  serialized: ComposerSerialized | null;
  selection: AgentModelSelection;
  effort: ChatEffort;
  fast: boolean;
  speed?: ChatSpeed;
  permissionMode: ChatPermissionMode;
  /** The EXACT native mode id the user picked (e.g. Claude "accept-edits" vs
   *  "auto" — both posture "auto"), so the born chat's lastModeId round-trips it
   *  losslessly at bind instead of collapsing to the posture's default native
   *  mode. null ⇒ let bind resolve from `permissionMode`. */
  lastModeId: string | null;
  /** Linked workspaces/dirs (Claude /add-dir) → ChatThread.additionalDirectories. */
  additionalDirectories: string[];
  /** Only a confirmed creation may consume this exact submitted draft. */
  draft?: { key: string; revision: number };
  /** ⌥↵: the prompt waits unsent in the new chat's composer. */
  holdPrompt?: boolean;
}

const NO_REPOSITORY_COMMANDS: AvailableCommand[] = [];

export type DispatcherComposerConfiguration = Pick<DispatcherCreatePayload,
  "selection" | "effort" | "fast" | "speed" | "permissionMode" | "lastModeId">;

interface DispatcherComposerProps {
  active?: boolean;
  /** Put the caret in the prompt once it can take input; the page asks for
   *  this when Create opens. `onFocused` clears the request and returns any
   *  text typed before the prompt was ready. */
  focusOnReady?: boolean;
  onFocused?: () => string | void;
  allowAdditionalDirectories?: boolean;
  /** null means the destination has not resolved yet; undefined is ephemeral. */
  draftKey?: string | null;
  initialConfiguration?: DispatcherComposerConfiguration;
  onConfigurationChange?: (configuration: DispatcherComposerConfiguration) => void;
  onOpenAttachment?: (attachment: ComposerAttachment) => void;
  onAttachmentsChange?: (attachments: ComposerAttachment[]) => void;
  issueRef?: Ref<(issue: GithubIssue) => void>;
  /** Registry snapshot — null while loading. */
  agents: BridgeRegistryAgent[] | null;
  /** They couldn't be read; opening the model menu asks again. */
  agentsFailed?: boolean;
  /** Nothing is being read: this place has no agents to offer. */
  agentsAbsent?: boolean;
  onModelMenuOpen?: () => void;
  /** Selected project root — the @-file picker reads files from here, and it's
   *  the cwd the "Link workspaces" picker excludes. */
  cwd: string | null;
  localModelDiscovery?: boolean;
  /** Selected project origin — enables the #-PR picker. */
  originUrl: string | null;
  /** Create pressed (button or ⌘/Ctrl+Enter). */
  onCreate: (payload: DispatcherCreatePayload) => void;
  /** Disable the controls while a create is in flight. */
  busy?: boolean;
  disabled?: boolean;
  /** Which mode the new workspace opens in. Defaults to Code — the composer
   *  as it always was. */
  mode?: WorkspaceMode;
  /** Design-mode presentation + create. Required when `mode` is "design". */
  design?: DispatcherDesignCreate;
  /** Native permission modes (Plan, Ask, …). Off for cloud workspaces for now. */
  permissionModes?: boolean;
}

const NO_AGENTS: BridgeRegistryAgent[] = [];

export function DispatcherComposer({
  active = true,
  focusOnReady = false,
  onFocused,
  allowAdditionalDirectories = true,
  draftKey,
  initialConfiguration,
  onConfigurationChange,
  onOpenAttachment,
  onAttachmentsChange,
  issueRef,
  agents,
  agentsFailed,
  agentsAbsent = false,
  onModelMenuOpen,
  cwd,
  localModelDiscovery,
  originUrl,
  onCreate,
  busy,
  disabled = false,
  mode = "code",
  design,
  permissionModes = true,
}: DispatcherComposerProps) {
  const [initialDraft] = useState(() => {
    const saved = draftKey ? createComposerDrafts.get(draftKey)?.draft : undefined;
    return saved ? structuredClone(saved) : undefined;
  });
  const activeRef = useRef(active);
  activeRef.current = active;
  const draftChangedRef = useRef<(editing?: boolean) => void>(() => {});
  const draftErrorShown = useRef(false);
  const savingDraftRef = useRef(false);
  const draftWriteFailedRef = useRef(false);
  const reportDraftError = useCallback((message: string) => {
    if (!activeRef.current || draftErrorShown.current) return;
    draftErrorShown.current = true;
    toast.error(message);
  }, []);
  const openAttachment = useCallback((attachment: ComposerAttachment) => {
    if (activeRef.current) onOpenAttachment?.(attachment);
  }, [onOpenAttachment]);
  const designMode = mode === "design" && design !== undefined;
  // A text brings its own model. The page's choice counts where it was only left and opened again.
  const choiceRef = useRef(initialDraft?.choice ?? createModelChoice());
  const [start] = useState((): { from?: Partial<DispatcherComposerConfiguration>; unchecked?: boolean } => {
    const kept = initialDraft?.choice ?? (initialConfiguration ? undefined : choiceRef.current);
    if (!kept || (agents && !choiceIsOffered(agents, kept))) return { from: initialConfiguration };
    const { effort, speed, ...selection } = kept;
    const born = initialConfiguration?.selection.agentId === kept.agentId ? initialConfiguration : newChatBornDefaults(kept.agentId);
    return { unchecked: !agents, from: { selection, effort, speed, permissionMode: born.permissionMode,
      lastModeId: born.lastModeId ?? nativeModeIdForPosture(kept.agentId, born.permissionMode) } };
  });
  const uncheckedRef = useRef(!!start.unchecked);
  useLayoutEffect(() => {
    if (initialDraft?.choice) setCreateModelChoice(initialDraft.choice);
  }, [initialDraft]);
  const [selection, setSelection] = useState<AgentModelSelection | null>(start.from?.selection ?? null);
  const [effort, setEffort] = useState<ChatEffort>(start.from?.effort ?? "high");
  const [speed, setSpeed] = useState(chatSpeed(start.from?.speed, start.from?.fast));
  const fast = speed !== "off";
  const [permissionMode, setPermissionMode] =
    useState<ChatPermissionMode>(start.from?.permissionMode ?? "auto");
  // The EXACT native mode id chosen (kept alongside the posture so a dispatcher
  // pick round-trips losslessly — see DispatcherCreatePayload.lastModeId). Seeded
  // from the born posture and updated on every Permissions-menu pick.
  const [modeId, setModeId] = useState<string | null>(start.from?.lastModeId ?? null);
  const [linkedDirs, setLinkedDirs] = useState<string[]>(() => allowAdditionalDirectories ? initialDraft?.additionalDirectories ?? [] : []);
  const linkedDirsRef = useRef(linkedDirs);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);

  // Model and permission choices belong to the open Create page, so replacing
  // its scoped document must not silently reset the selected agent or model.
  useEffect(() => {
    if (selection) onConfigurationChange?.({ selection, effort, fast, speed, permissionMode, lastModeId: modeId });
  }, [selection, effort, fast, speed, permissionMode, modeId, onConfigurationChange]);

  // Seed the agent/model + pill posture from the default ("starred") agent the
  // first time the registry resolves. newChatBornDefaults is the same source of
  // truth every other spawn path stamps a chat with, so the dispatcher can't
  // drift from "+" → Chat / ⌘T — and so is pickAgentForNewChat: the dispatcher
  // CREATES a chat, so it relaxes down the same tiers rather than refusing.
  // The strict picker returns null once every runnable agent is disabled, which
  // left this surface with a dead Create button and no explanation.
  // Before paint: an open model menu gets the models and their options at once.
  useLayoutEffect(() => {
    if (!agents) return;
    // One that was kept from before the agents were known.
    const gone = uncheckedRef.current && !!choiceRef.current && !choiceIsOffered(agents, choiceRef.current);
    uncheckedRef.current = false;
    if (selection && !gone) return;
    const agent = pickAgentForNewChat(agents);
    if (!agent) return;
    const born = newChatBornDefaults(agent.id);
    setSelection({
      agentId: agent.id,
      agentName: agent.name,
      model: born.model,
    });
    setEffort(born.effort);
    setSpeed(chatSpeed(born.speed, born.fast));
    setPermissionMode(born.permissionMode);
    setModeId(
      born.lastModeId ?? nativeModeIdForPosture(agent.id, born.permissionMode),
    );
  }, [agents, selection]);

  const keepChoice = (choice: CreateModelChoice) => {
    uncheckedRef.current = false;
    choiceRef.current = choice;
    setCreateModelChoice(choice);
    draftChangedRef.current();
  };

  // Picking a model restores that exact model's own effort/Fast memory.
  const handleSelect = (next: AgentModelSelection) => {
    const agentChanged = selection?.agentId !== next.agentId;
    setSelection(next);
    const born = newChatBornDefaults(next.agentId);
    const configuration = resolveModelConfiguration(
      next.agentId,
      next.model,
      null,
    );
    const speed = chatSpeed(configuration.speed, configuration.fast);
    setEffort(configuration.effort);
    setSpeed(speed);
    keepChoice({ ...next, effort: configuration.effort, speed });
    // A native mode id can't cross families (Claude "accept-edits" is meaningless
    // to Codex), so reset the permission to the new agent's born default when the
    // AGENT changes. A model swap WITHIN one agent keeps the user's pick.
    if (agentChanged) {
      setPermissionMode(born.permissionMode);
      setModeId(
        born.lastModeId ??
          nativeModeIdForPosture(next.agentId, born.permissionMode),
      );
    }
  };

  const agentId = selection?.agentId ?? null;
  const model = selection?.model ?? null;

  // Enter / ⌘Enter route here through a ref (the editor is built once, so it
  // can't close over the latest handler directly). Declared before the editor
  // hook so the onSubmit closure resolves it; assigned below.
  const submitRef = useRef<(afterReads?: boolean, holdPrompt?: boolean) => void>(() => {});
  const permissionCycleRef = useRef<(() => boolean) | null>(null);

  // No session exists yet, so read the chosen repository's file-based custom
  // commands, as a started chat lists them.
  const commandKey = agentCommandCatalogKey(cwd, agentId);
  const commandSnapshot = useCachedRead(agentCommandCatalog, commandKey, fetchAgentCommandCatalog, {
    maxAgeMs: 10_000, enabled: active,
  });
  const repositoryCommands = commandKey === null
    ? NO_REPOSITORY_COMMANDS
    : commandSnapshot.data ?? NO_REPOSITORY_COMMANDS;

  const composer = useComposerEditor({
    agentId,
    agentName: selection?.agentName ?? null,
    agentSupportsImage: true,
    modelId: model,
    cwd,
    originUrl,
    originRepoRoot: cwd,
    availableCommands: repositoryCommands,
    onSlashOpen: () => void loadAgentCommandCatalog(cwd, agentId).catch(() => {}),
    placeholder: "What do you want to work on?",
    onSubmit: () => submitRef.current(),
    onAltEnter: () => {
      submitRef.current(false, true);
      return true;
    },
    onShiftTab: () => permissionCycleRef.current?.() ?? false,
    onChange: () => draftChangedRef.current(true),
    initialContent: initialDraft ? { json: initialDraft.json ?? textToDoc(initialDraft.text), attachments: initialDraft.attachments } : undefined,
    attachmentImagesActive: active,
    portableAttachmentSources: true,
    discoverSkills: cwd !== null,
    sourceFilesOpen: false,
    suggestionPlacement: "caret",
    onOpenAttachment: onOpenAttachment ? openAttachment : undefined,
    // cwd here is the PRIMARY checkout (the workspace this page creates
    // doesn't exist yet). Attach-time staging would write phantom cards into
    // the trunk's .context; the send-path safety net stages these
    // attachments into the NEW worktree when the first prompt goes out.
    stageIntoContextGraph: false,
  });
  const {
    clear,
    setContent,
    serialize,
    hasPendingAttachmentReads,
    waitForAttachmentReads,
  } = composer;
  useImperativeHandle(issueRef, () => (issue) => attachIssue(composer, issue));

  const recovery = useSyncExternalStore(subscribeCloudCreateRecovery, () => getCloudCreateRecovery(draftKey ?? null));
  const appliedRecovery = useRef<number | undefined>(undefined);
  const editor = composer.editor;
  useLayoutEffect(() => {
    if (!active || designMode || !draftKey || !editor || !recovery || draftWriteFailedRef.current ||
        appliedRecovery.current === recovery.revision) return;
    const saved = createComposerDrafts.get(draftKey);
    if (saved?.revision !== recovery.revision) return;
    const draft = structuredClone(saved.draft);
    setContent({ json: draft.json ?? textToDoc(draft.text), attachments: draft.attachments });
    choiceRef.current = draft.choice;
    const configuration = recovery.configuration;
    if (configuration) {
      setSelection(configuration.selection);
      setEffort(configuration.effort);
      setSpeed(chatSpeed(configuration.speed, configuration.fast));
      setPermissionMode(configuration.permissionMode);
      setModeId(configuration.lastModeId);
    }
    appliedRecovery.current = recovery.revision;
    onAttachmentsChange?.(draft.attachments);
    recovery.confirmVisible();
  }, [active, designMode, draftKey, editor, recovery, setContent, onAttachmentsChange]);

  draftChangedRef.current = (editing = false) => {
    const snapshot = serialize();
    if (!snapshot) return;
    if (draftKey) {
      for (const attachment of snapshot.attachments) {
        if (!attachment.validation.ok || attachment.unavailable) continue;
        attachment.sourcePortable = true;
        supplyLegacyAttachmentBytes(attachment);
        void prepareAttachmentSource(attachment, true).catch(() => {
          reportDraftError("Couldn't save an attachment on this device. Reattach it before closing Zeros.");
        });
      }
      try {
        savingDraftRef.current = true;
        const previous = createComposerDrafts.get(draftKey);
        const record = createComposerDrafts.set(draftKey, { text: snapshot.displayText, json: snapshot.json, attachments: snapshot.attachments,
          additionalDirectories: linkedDirsRef.current, ...(choiceRef.current ? { choice: choiceRef.current } : {}) });
        if (editing && record && record !== previous) editedCreateDraft(draftKey);
        draftWriteFailedRef.current = false;
      } catch (error) {
        draftWriteFailedRef.current = true;
        reportDraftError(error instanceof Error ? error.message : "Couldn't save the Create draft on this device.");
      } finally {
        savingDraftRef.current = false;
      }
    }
    onAttachmentsChange?.(snapshot.attachments);
  };
  useEffect(() => {
    if (!active) setWorkspacePickerOpen(false);
  }, [active]);
  useEffect(() => {
    if (!draftKey) return;
    const unsubscribe = createComposerDrafts.subscribe(key => {
      if (key === draftKey && !savingDraftRef.current && !draftWriteFailedRef.current && !createComposerDrafts.get(key)) {
        linkedDirsRef.current = [];
        setLinkedDirs([]);
        clear();
        // Its workspace is made: the next one starts with the default model.
        if (!createModelChoice()) {
          choiceRef.current = undefined;
          setSelection(null);
        }
      }
    });
    const stopErrors = createComposerDrafts.onError(() => reportDraftError("Couldn't save the Create draft on this device. Keep Zeros open and try again."));
    return () => {
      unsubscribe();
      stopErrors();
      createComposerDrafts.flush();
    };
  }, [draftKey, clear, reportDraftError]);

  // Create waits while a dropped video's key frames are still being read, so
  // they seed the first message with the video.
  const [readingAttachments, setReadingAttachments] = useState(false);
  const readingAttachmentsRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateLinkedDirs = (update: (previous: string[]) => string[]) => {
    if (!mountedRef.current || !activeRef.current || !allowAdditionalDirectories) return;
    const next = update(linkedDirsRef.current);
    linkedDirsRef.current = next;
    setLinkedDirs(next);
    // These pills live outside TipTap. Persist them at the same boundary as
    // editor changes, before a route switch or a native close can unmount us.
    draftChangedRef.current(true);
  };

  submitRef.current = (afterReads = false, holdPrompt = false) => {
    if (!activeRef.current || draftKey === null || busy || disabled || readingAttachmentsRef.current) return;
    if (designMode) {
      // Switched to Design while the frames were read: that was not a
      // Create of the design workspace.
      if (!afterReads) design.onCreate();
      return;
    }
    if (!selection) return;
    if (hasPendingAttachmentReads()) {
      readingAttachmentsRef.current = true;
      setReadingAttachments(true);
      void waitForAttachmentReads().finally(() => {
        readingAttachmentsRef.current = false;
        if (!mountedRef.current) return;
        setReadingAttachments(false);
        submitRef.current(true, holdPrompt);
      });
      return;
    }
    const snapshot = serialize();
    if (draftWriteFailedRef.current) {
      toast.error("The Create draft couldn't be saved. Shorten it or free device storage, then try again.");
      return;
    }
    const hasContent = snapshot != null && !snapshot.isEmpty;
    const saved = draftKey ? createComposerDrafts.get(draftKey) : undefined;
    const payload: DispatcherCreatePayload = {
      serialized: hasContent ? snapshot : null,
      selection,
      effort,
      fast, speed,
      permissionMode,
      lastModeId: modeId,
      additionalDirectories: linkedDirs,
      ...(draftKey && saved ? { draft: { key: draftKey, revision: saved.revision } } : {}),
      ...(holdPrompt && hasContent ? { holdPrompt: true } : {}),
    };
    readingAttachmentsRef.current = true;
    setReadingAttachments(true);
    void (async () => {
      // Capture the submitted document before any I/O. Newer typing remains
      // in its own revision, even when creation or source preparation is slow.
      await Promise.all((snapshot?.attachments ?? []).filter(a => a.validation.ok && !a.unavailable)
        .map(a => prepareAttachmentSource(a, true)));
      if (!mountedRef.current || !activeRef.current) return;
      if (draftKey && !createComposerDrafts.flush()) throw new Error("Couldn't save the Create draft on this device. Try again.");
      await onCreate(payload);
    })().catch(error => {
      if (mountedRef.current && activeRef.current) toast.error(error instanceof Error ? error.message : "Couldn't prepare the attachments.");
    }).finally(() => {
      readingAttachmentsRef.current = false;
      if (mountedRef.current) setReadingAttachments(false);
    });
  };

  // Route a permission-toggle pick to the EXACT native mode: remember the native
  // id (for lossless lastModeId) AND derive the posture bucket the ChatThread
  // carries. Mirrors agent-chat's selectNativeMode, minus the live session (none
  // exists pre-create).
  const selectNativeMode = (id: string) => {
    rememberPermissionMode(agentId, id);
    setModeId(id);
    setPermissionMode(permissionForAgentMode(id, agentId));
  };

  // The permission toggle cycles the agent's REAL native modes (Claude:
  // Manual/Accept Edits/Plan/Auto/Bypass — Haiku drops Auto; Codex: Ask for
  // approval/Approve for me/Full access; Cursor: Ask/Edit). Shown whenever the
  // agent has a native-mode vocabulary (now includes Cursor).
  const showPermissionToggle = permissionModes && agentHasPermissionMenu(agentId, model);

  return (
    <CreateBox
      composer={composer}
      active={active}
      writable={draftKey !== null}
      focusOnReady={focusOnReady}
      onFocused={onFocused}
      attach={{
        label: allowAdditionalDirectories ? "Add attachment or link a workspace" : "Add attachment",
        disabled: busy || !active || draftKey === null,
        menu: allowAdditionalDirectories && (
          <DropdownMenuItem onSelect={() => window.setTimeout(() => setWorkspacePickerOpen(true), 0)}>
            <FolderInput size={14} />
            Link workspaces
          </DropdownMenuItem>
        ),
      }}
      above={linkedDirs.length > 0 && (
        // Linked workspaces (Claude /add-dir): removable chips, same as the chat composer.
        <div className="pb-2">
          <AddedDirectories
            dirs={linkedDirs}
            onRemove={(dir) => updateLinkedDirs((prev) => prev.filter((d) => d !== dir))}
          />
        </div>
      )}
      // Design mode: the editor's slot carries what entry will do to the
      // repository. Same min height as the editor so the card does not jump
      // when the toggle flips. The agent pills are Code's.
      instead={designMode ? (
        <div
          data-dispatcher-design-summary=""
          className="text-fg2 flex min-h-[44px] flex-col gap-1 text-sm"
        >
          <span className="text-fg1 inline-flex items-center gap-2 font-medium">
            <PenTool size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>
              Design workspace
              {design.projectName ? ` · ${design.projectName}` : ""}
            </span>
          </span>
          <span>{designCreateSummary(design)}</span>
        </div>
      ) : undefined}
      pills={<>
        <AgentModelPicker
          agents={agents ?? (agentsAbsent ? NO_AGENTS : null)}
          agentsFailed={agentsFailed}
          onOpen={onModelMenuOpen}
          discoveryCwd={localModelDiscovery && active ? cwd : undefined}
          value={selection}
          effort={effort}
          fast={fast} speed={speed}
          onConfigure={(configuration) => {
            const speed = chatSpeed(configuration.speed, configuration.fast);
            setEffort(configuration.effort);
            setSpeed(speed);
            if (selection) keepChoice({ ...selection, effort: configuration.effort, speed });
          }}
          onChange={handleSelect}
        />
        {/* The permission toggle is icon-only, cycles the agent's native
            modes on click,
            names the current mode on hover. The current id is coerced to
            one THIS model offers (a Claude "auto" seed on Haiku shows
            Accept Edits), matching the chat composer's coercion. */}
        {showPermissionToggle && (
          <PermissionToggle
            agentId={agentId}
            model={model}
            currentModeId={coerceModeIdForModel(agentId, model, modeId)}
            onSelectMode={selectNativeMode}
            cycleRef={permissionCycleRef}
          />
        )}
      </>}
      create={{
        onCreate: () => submitRef.current(),
        busy: busy || readingAttachments,
        disabled: disabled || (!designMode && !selection),
      }}
    >
      {/* "Link workspaces" picker — pick worktrees / browse a folder to grant
          the agent extra access; stamped onto the new chat's
          additionalDirectories on Create. */}
      <WorkspaceDirectoryPicker
        open={active && allowAdditionalDirectories && workspacePickerOpen}
        onOpenChange={setWorkspacePickerOpen}
        linkedDirs={linkedDirs}
        cwd={cwd ?? ""}
        onLink={(dir) =>
          updateLinkedDirs((prev) => (prev.includes(dir) ? prev : [...prev, dir]))
        }
        onUnlink={(dir) =>
          updateLinkedDirs((prev) => prev.filter((d) => d !== dir))
        }
      />
    </CreateBox>
  );
}
