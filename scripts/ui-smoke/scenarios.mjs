import { readFileSync } from "node:fs";

export const SHARD_COUNT = 3;
export const smokeShards = JSON.parse(
  readFileSync(new URL("./shards.json", import.meta.url), "utf8"),
);

function fresh(id, module, run, width = 1280, height = 720, page = id) {
  return {
    id,
    module: `../ui-smoke-${module}.mjs`,
    run,
    fixture: { page, viewport: { width, height }, navigation: "self" },
  };
}

function shared(id, module, run, width = 1440, height = 900) {
  return {
    ...fresh(id, module, run, width, height, "main"),
    fixture: {
      page: "main",
      viewport: { width, height },
      navigation: "origin",
    },
  };
}

// The four inline envelopes share console history and a page. Keep them one
// sharding unit, with phases so the default run still inserts Design and file
// prefetch between the model-menu and diff/files checks.
const coreInline = {
  ...shared("core-inline", "composer", "", 900, 700),
  module: "./core-inline.mjs",
  phases: {
    "model-menu": {
      run: "runModelMenuSmoke",
      viewport: { width: 900, height: 700 },
    },
    "diff-files": {
      run: "runDiffFilesSmoke",
      viewport: { width: 1440, height: 900 },
    },
    "github-settings": {
      run: "runGithubSettingsSmoke",
      viewport: { width: 1440, height: 900 },
    },
    "browser-retention": {
      run: "runBrowserRetentionSmoke",
      viewport: { width: 1440, height: 900 },
    },
  },
};

// Order and fixtures come from the original serial runner. The full run keeps
// its shared pages and inherited viewport changes. A shard gives each unit a
// separate context seeded at this viewport and, where needed, a valid origin.
export const scenarioRegistry = [
  fresh("full-disk-access", "full-disk-access", "runFullDiskAccessSmoke", 1080, 680),
  fresh("local-storage", "local-storage", "runLocalStorageSmoke", 1200, 1240),
  fresh("drive", "drive", "runDriveSmoke", 1280, 800),
  fresh("local-links", "local-links", "runLocalLinksSmoke", 1080, 1000),
  fresh("text-selection", "text-selection", "runTextSelectionSmoke", 1440, 1100),
  fresh("chat-selection", "chat-selection", "runChatSelectionSmoke", 1100, 760),
  fresh("chat-find", "chat-find", "runChatFindSmoke", 1200, 820),
  fresh("diagrams", "diagrams", "runDiagramsSmoke", 1440, 900),
  fresh("command-runs", "command-runs", "runCommandRunsSmoke", 1440, 900),
  fresh(
    "git-review-actions",
    "git-review-actions",
    "runGitReviewActionsSmoke",
    1100,
    780,
  ),
  fresh("code-review", "code-review", "runCodeReviewSmoke", 1180, 900),
  fresh("review-composer-in-view", "code-review", "runReviewComposerInViewSmoke", 1180, 520),
  fresh("cloud-github", "cloud-github", "runCloudGithubSmoke", 1180, 1000),
  fresh("cloud-github-pr", "cloud-github-pr", "runCloudGithubPrSmoke", 1180, 1000),
  fresh(
    "code-review-retention",
    "review-retention",
    "runCodeReviewRetentionSmoke",
    1180,
    900,
    "code-review",
  ),
  fresh(
    "create-composer",
    "create-composer",
    "runCreateComposerSmoke",
    1100,
    780,
  ),
  fresh(
    "create-source-immediate-escape",
    "create-source-focus",
    "runCreateSourceImmediateEscapeSmoke",
    1100,
    780,
  ),
  fresh("cloud-create-failure", "create-composer", "runCloudCreateFailureSmoke", 1100, 780),
  fresh("cloud-create-return", "create-composer", "runCloudCreateReturnSmoke", 1100, 780),
  fresh("cloud-create-branches", "create-composer", "runCloudCreateBranchesSmoke", 1100, 780),
  fresh("cloud-create-agent", "create-composer", "runCloudCreateAgentSmoke", 1100, 780),
  fresh("create-shortcut-typing", "create-drafts", "runCreateShortcutTypingSmoke", 1280, 800),
  fresh(
    "create-source-tooltip-escape",
    "create-source-focus",
    "runCreateSourceTooltipEscapeSmoke",
    1100,
    780,
  ),
  fresh(
    "workbench-status",
    "workbench-status",
    "runWorkbenchStatusSmoke",
    460,
    650,
  ),
  fresh("simulator-tab", "simulator-tab", "runSimulatorTabSmoke", 900, 760),
  fresh("chat-redraws", "chat-redraws", "runChatRedrawsSmoke", 2000, 1000),
  fresh("chat-asks", "chat-asks", "runChatAsksSmoke", 1100, 800),
  fresh("chat-switch", "chat-switch", "runChatSwitchSmoke", 2000, 900),
  fresh("live-answer", "live-answer", "runLiveAnswerSmoke", 2000, 900),
  fresh("resting-words", "resting-words", "runRestingWordsSmoke", 1280, 800),
  fresh("next-look", "next-look", "runNextLookSmoke", 1420, 900),
  fresh("context-gauge", "context-gauge", "runContextGaugeSmoke"),
  fresh("remote-chat-dock", "remote-chat-dock", "runRemoteChatDockSmoke", 900, 640),
  fresh("remote-create", "remote-create", "runRemoteCreateSmoke", 900, 640),
  fresh("remote-going-back", "remote-going-back", "runRemoteGoingBackSmoke", 900, 800),
  fresh("remote-return", "remote-return", "runRemoteReturnSmoke", 1440, 900),
  fresh("review-checks", "review-checks", "runReviewChecksSmoke", 900, 600),
  fresh("html-page-frames", "html-page-frames", "runHtmlPageFramesSmoke", 1280, 900),
  fresh("html-notes", "html-notes", "runHtmlNotesSmoke", 1280, 860),
  fresh("html-notes-card", "html-notes", "runHtmlNotesCardSmoke", 1280, 860),
  fresh("claude-runtime-ui", "claude-runtime-ui", "runClaudeRuntimeUiSmoke", 1280, 950),
  fresh("codex-runtime-ui", "codex-runtime-ui", "runCodexRuntimeUiSmoke", 1280, 950),
  fresh("shared-default-model", "shared-default-model", "runSharedDefaultModelSmoke", 1280, 950),
  fresh("composer-send-failures", "composer-send-failures", "runComposerSendFailuresSmoke", 1100, 760),
  fresh("cloud-create-first-turn", "cloud-create-first-turn", "runCloudCreateFirstTurnSmoke", 1100, 760),
  fresh("cloud-first-message", "cloud-create-first-turn", "runCloudFirstMessageSmoke", 760, 640),
  fresh("parked-first-turn", "parked-first-turn", "runParkedFirstTurnSmoke", 1100, 760),
  fresh("parked-first-turn-send", "parked-first-turn", "runParkedFirstTurnSendSmoke", 1100, 760),
  fresh("question-card-scroll", "question-card", "runQuestionCardScrollSmoke", 860, 900),
  fresh("permission-hints", "permission-hints", "runPermissionHintsSmoke"),
  fresh(
    "conversation-summary",
    "conversation-summary",
    "runConversationSummarySmoke",
  ),
  fresh(
    "overlay-positioning",
    "overlay-positioning",
    "runOverlayPositioningSmoke",
  ),
  fresh("draft-indicators", "draft-indicators", "runDraftIndicatorsSmoke"),
  fresh("app-sidebar", "app-sidebar", "runAppSidebarSmoke", 1280, 800),
  fresh("csv-table", "csv-table", "runCsvTableSmoke", 700, 700),
  fresh("file-search", "file-search", "runFileSearchSmoke", 1440, 900, "app-sidebar"),
  fresh("sidebar-sections", "sidebar-sections", "runSidebarSectionsSmoke", 1280, 800, "app-sidebar"),
  fresh("sidebar-add-workspaces", "sidebar-add-workspaces", "runSidebarAddWorkspacesSmoke", 1280, 800, "app-sidebar"),
  fresh("bots", "bots", "runBotsSmoke", 1280, 800),
  fresh("chat-titles", "chat-titles", "runChatTitlesSmoke"),
  fresh("update-notice", "update-notice", "runUpdateNoticeSmoke"),
  shared(
    "composer-editor",
    "composer-editor",
    "runComposerEditorSmoke",
    900,
    700,
  ),
  shared("design-mode", "design-mode", "runDesignModeSmoke", 900, 700),
  shared(
    "attachment-persistence",
    "attachment-persistence",
    "runAttachmentPersistenceSmoke",
    900,
    700,
  ),
  shared(
    "attachment-layout",
    "attachment-layout",
    "runAttachmentLayoutSmoke",
    900,
    700,
  ),
  coreInline,
  shared(
    "design-floating-chrome",
    "design-floating-chrome",
    "runDesignFloatingChromeSmoke",
    900,
    700,
  ),
  shared(
    "design-floating-chrome-edges",
    "design-floating-chrome-edges",
    "runDesignFloatingChromeEdgesSmoke",
  ),
  shared("design-workbench", "design-workbench", "runDesignWorkbenchSmoke"),
  shared("design-selection", "design-selection", "runDesignSelectionSmoke"),
  shared("design-shadow-layers", "design-shadow-layers", "runDesignShadowLayersSmoke"),
  shared(
    "design-auto-layout",
    "design-auto-layout",
    "runDesignAutoLayoutSmoke",
  ),
  shared(
    "design-spacing",
    "design-spacing",
    "runDesignSpacingSmoke",
    1280,
    900,
  ),
  shared(
    "design-layout-gestures",
    "design-layout-gestures",
    "runDesignLayoutGesturesSmoke",
  ),
  shared(
    "design-inspector-races",
    "design-inspector-races",
    "runDesignInspectorRacesSmoke",
    1440,
    960,
  ),
  shared(
    "design-inspector-edits",
    "design-inspector-edits",
    "runDesignInspectorEditsSmoke",
    1440,
    960,
  ),
  shared("design-layout", "design-layout", "runDesignLayoutSmoke", 1440, 960),
  shared(
    "design-layout-children",
    "design-layout-children",
    "runDesignLayoutChildrenSmoke",
    1440,
    960,
  ),
  shared(
    "design-frame-children",
    "design-frame-children",
    "runDesignFrameChildrenSmoke",
    1440,
    960,
  ),
  shared(
    "design-authored-frame",
    "design-authored-frame",
    "runDesignAuthoredFrameSmoke",
    1440,
    960,
  ),
  shared(
    "design-loading-edits",
    "design-loading-edits",
    "runDesignLoadingEditsSmoke",
    1440,
    960,
  ),
  {
    ...shared(
      "design-frame-recovery",
      "design-frame-recovery",
      "runDesignFrameRecoverySmoke",
      1440,
      960,
    ),
    // Its visibility/retirement checks install a context-wide simulated clock.
    // Later pointer and layout scenarios need their ordinary browser clock.
    fixture: {
      page: "design-frame-recovery",
      viewport: { width: 1440, height: 960 },
      navigation: "origin",
    },
  },
  shared(
    "design-inline-tools",
    "design-inline-tools",
    "runDesignInlineToolsSmoke",
  ),
  shared(
    "design-selection-tools",
    "design-selection-tools",
    "runDesignSelectionToolsSmoke",
  ),
  shared("design-layers-card", "design-layers-card", "runDesignLayersCardSmoke"),
  shared("design-style-card", "design-style-card", "runDesignStyleCardSmoke"),
  shared("design-canvas-marks", "design-canvas-marks", "runDesignCanvasMarksSmoke"),
  shared("design-step-aside", "design-step-aside", "runDesignStepAsideSmoke"),
  shared("design-component-signs", "design-component-signs", "runDesignComponentSignsSmoke"),
  shared("design-palette", "design-palette", "runDesignPaletteSmoke"),
  shared("design-show-code", "design-show-code", "runDesignShowCodeSmoke"),
  shared("design-right-click", "design-right-click", "runDesignRightClickSmoke"),
  shared("design-front-and-back", "design-front-and-back", "runDesignFrontAndBackSmoke"),
  shared("design-full-panel", "design-full-panel", "runDesignFullPanelSmoke"),
  shared("design-arrow-order", "design-arrow-order", "runDesignArrowOrderSmoke"),
  shared("design-drag-room", "design-drag-room", "runDesignDragRoomSmoke"),
  shared("design-quick-steps", "design-quick-steps", "runDesignQuickStepsSmoke"),
  shared("design-corners", "design-corners", "runDesignCornersSmoke"),
  shared("design-bar", "design-bar", "runDesignBarSmoke"),
  shared("design-warnings", "design-warnings", "runDesignWarningsSmoke"),
  shared("design-agent-mark", "design-agent-mark", "runDesignAgentMarkSmoke"),
  shared("design-styled-words", "design-styled-words", "runDesignStyledWordsSmoke"),
  shared("design-words-card", "design-words-card", "runDesignWordsCardSmoke"),
  shared("design-selection-actions", "design-selection-actions", "runDesignSelectionActionsSmoke"),
  shared("design-several-frames", "design-several-frames", "runDesignSeveralFramesSmoke"),
  shared("design-across-frames", "design-across-frames", "runDesignAcrossFramesSmoke"),
  shared("design-copy-several", "design-copy-several", "runDesignCopySeveralSmoke"),
  shared("design-camera", "design-camera", "runDesignCameraSmoke"),
  shared("design-preview", "design-preview", "runDesignPreviewSmoke"),
  fresh("design-gpu-canvas", "design-gpu-canvas", "runDesignGpuCanvasSmoke", 1280, 720),
  shared(
    "design-interaction-integrity",
    "design-interaction-integrity",
    "runDesignInteractionIntegritySmoke",
  ),
  shared(
    "design-panel-integrity",
    "design-panel-integrity",
    "runDesignPanelIntegritySmoke",
  ),
  shared(
    "design-canvas-refinements",
    "design-canvas-refinements",
    "runDesignCanvasRefinementsSmoke",
  ),
  shared(
    "design-playback",
    "design-playback",
    "runDesignFramePlaybackSmoke",
  ),
  shared(
    "design-system",
    "design-system",
    "runDesignSystemSmoke",
  ),
  shared(
    "design-live-page",
    "design-live-page",
    "runDesignLivePageSmoke",
  ),
  shared(
    "design-ask-agent",
    "design-ask-agent",
    "runDesignAskAgentSmoke",
  ),
  shared(
    "design-style-refinements",
    "design-style-refinements",
    "runDesignStyleRefinementsSmoke",
  ),
  shared("design-pages", "design-pages", "runDesignPagesSmoke"),
  shared("design-folders", "design-folders", "runDesignFoldersSmoke"),
  shared(
    "design-workspace-canvas",
    "design-workspace",
    "runDesignWorkspaceCanvasSmoke",
  ),
  shared("file-prefetch", "file-prefetch", "runFilePrefetchSmoke"),
  shared("personal-organization", "personal", "runPersonalOrganizationSmoke"),
  shared("mentions", "mentions", "runMentionsSmoke"),
  shared(
    "composer-attachments",
    "composer-attachments",
    "runComposerAttachmentsSmoke",
  ),
  fresh("message-hover", "message-hover", "runMessageHoverSmoke", 1100, 900),
  fresh("agents-tab", "agents-tab", "runAgentsTabSmoke", 1300, 900),
  fresh("running-chats", "running-chats", "runRunningChatsSmoke", 600, 400),
  shared("customize", "customize", "runCustomizeSmoke"),
  shared("customize-redesign", "customize-redesign", "runCustomizeRedesignSmoke"),
  fresh("customize-redesign-narrow", "customize-redesign", "runCustomizeRedesignNarrowSmoke", 1000, 700),
  shared("custom-providers", "custom-providers", "runCustomProvidersSmoke"),
  shared("tools", "tools", "runToolsSmoke"),
  shared("native-tools", "native-tools", "runNativeToolsSmoke"),
  shared("codex-transcript", "codex-transcript", "runCodexTranscriptSmoke"),
  fresh("settings-saved-project", "settings-saved-project", "runSettingsSavedProjectSmoke"),
  fresh("settings-project-scroll", "settings-scroll", "runSettingsProjectScrollSmoke", 1100, 480),
  shared("repo-settings", "repo-settings", "runRepoSettingsSmoke"),
  fresh("settings-script-fields", "settings-scripts", "runSettingsScriptFieldsSmoke", 1100, 900),
  shared("folder-workspace", "folder-workspace", "runFolderWorkspaceSmoke"),
  shared(
    "workspace-recovery-navigation",
    "folder-workspace",
    "runWorkspaceRecoveryNavigationSmoke",
  ),
  shared("folder-review", "folder-review", "runFolderReviewSmoke"),
  shared("folder-files", "folder-files", "runFolderFilesSmoke"),
  shared("start-from-scratch", "folder-create", "runStartFromScratchSmoke"),
  shared("folder-auto-setup", "folder-create", "runFolderAutoSetupSmoke"),
  shared(
    "create-project-selection",
    "folder-create",
    "runCreateProjectSelectionSmoke",
  ),
  shared("folder-create", "folder-create", "runFolderCreateSmoke"),
  shared("folder-design-setup", "folder-create", "runFolderDesignSetupSmoke"),
  fresh("shortcuts-list", "shortcuts-list", "runShortcutsListSmoke", 1000, 640),
  shared("dialog-chrome", "project-folder-setup", "runDialogChromeSmoke"),
  shared(
    "terminal-workbench",
    "terminal-workbench",
    "runTerminalWorkbenchSmoke",
  ),
  shared(
    "workspace-archives",
    "workspace-archives",
    "runWorkspaceArchivesSmoke",
    1100,
    800,
  ),
  shared("pr-actions", "pr-actions", "runPrActionsSmoke", 1100, 800),
  shared("queued-design-frame", "queued-design-frame", "runQueuedDesignFrameSmoke", 1100, 800),
  shared("cloud-projects", "cloud-projects", "runCloudProjectsSmoke", 1440, 900),
  shared(
    "activity-disclosure",
    "activity-disclosure",
    "runActivityDisclosureSmoke",
    1100,
    800,
  ),
  shared("sticky-bottom", "sticky-bottom", "runStickyBottomSmoke", 1100, 800),
  fresh("scroll-area-cleanup", "scroll-area-cleanup", "runScrollAreaCleanupSmoke", 900, 650),
  fresh("scroll-area-drag", "scroll-area-drag", "runScrollAreaDragSmoke", 900, 650),
  fresh("cloud-chat-edits", "cloud-chat-edits", "runCloudChatEditsSmoke", 900, 400),
  fresh("local-commands", "local-commands", "runLocalCommandsSmoke", 900, 700),
  fresh("cloud-handouts", "cloud-handouts", "runCloudHandoutsSmoke", 900, 700),
  fresh("notify-user", "notify-user", "runNotifyUserSmoke", 900, 700),
  fresh("cloud-workspace-details", "cloud-workspace-details", "runCloudWorkspaceDetailsSmoke", 900, 700),
  fresh("file-links", "file-links", "runFileLinksSmoke", 900, 700),
  fresh("team-sharing", "team-sharing", "runTeamSharingSmoke", 1200, 800),
  fresh("team-writing", "team-writing", "runTeamWritingSmoke", 1100, 700),
  // Subscription installs a context-wide clock. Keep it last, including in its
  // shard; its context is also isolated from other units in a sharded run.
  shared("subscription", "subscription", "runSubscriptionSmoke", 1100, 800),
];

const defaultSteps = scenarioRegistry.flatMap(({ id }) => {
  if (id === coreInline.id) return [{ id, phase: "model-menu" }];
  if (id === "file-prefetch") {
    return [
      { id },
      ...Object.keys(coreInline.phases)
        .slice(1)
        .map((phase) => ({ id: coreInline.id, phase })),
    ];
  }
  return [{ id }];
});

export function validateSmokePartition(partition = smokeShards) {
  if (
    !Array.isArray(partition) ||
    partition.length !== SHARD_COUNT ||
    !partition.every(Array.isArray)
  ) {
    throw new Error(
      "ui-smoke partition must contain three arrays of scenario IDs",
    );
  }
  const registryIds = new Set(scenarioRegistry.map(({ id }) => id));
  const assigned = new Set();
  for (const id of partition.flat()) {
    if (!registryIds.has(id))
      throw new Error(`unknown ui-smoke scenario in partition: ${id}`);
    if (assigned.has(id))
      throw new Error(`ui-smoke scenario assigned more than once: ${id}`);
    assigned.add(id);
  }
  const missing = [...registryIds].filter((id) => !assigned.has(id));
  if (missing.length)
    throw new Error(`ui-smoke partition is missing: ${missing.join(", ")}`);
}

/** `ids` names registry entries to run on their own; a shard already
 * selects its own, so the two do not combine. */
export function selectScenarios(shard, ids) {
  if (ids !== undefined) {
    if (shard !== undefined)
      throw new Error("--scenario cannot be combined with --shard");
    if (ids.length === 0)
      throw new Error("name at least one ui-smoke scenario");
    const registryIds = scenarioRegistry.map(({ id }) => id);
    const unknown = ids.filter((id) => !registryIds.includes(id));
    if (unknown.length)
      throw new Error(
        `unknown ui-smoke scenario: ${unknown.join(", ")}; valid scenarios: ${registryIds.join(", ")}`,
      );
    const named = new Set(ids);
    return scenarioRegistry.filter(({ id }) => named.has(id));
  }
  if (shard === undefined) return scenarioRegistry;
  if (!Number.isInteger(shard) || shard < 1 || shard > SHARD_COUNT) {
    throw new Error(`ui-smoke shard must be between 1 and ${SHARD_COUNT}`);
  }
  const assigned = new Set(smokeShards[shard - 1]);
  return scenarioRegistry.filter(({ id }) => assigned.has(id));
}

export function selectScenarioSteps(shard, ids) {
  const selected = new Set(selectScenarios(shard, ids).map(({ id }) => id));
  return defaultSteps.filter(({ id }) => selected.has(id));
}
