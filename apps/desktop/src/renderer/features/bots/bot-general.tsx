// General: the Bot's identity, its optional instructions, and Pause or
// Resume, Archive and Delete. Each change saves on its own; closing saves
// what is still open first, and General stays until it is saved (bot-edits).
// Machine and model were chosen at create.

import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type MutableRefObject, type ReactNode } from "react";
import { ArrowLeft, Pause, Pencil, Play, RefreshCw, X } from "lucide-react";

import { getBot, performBotAction, updateBot, type BotAction, type BotProfile } from "../../platform/cloud-bots";
import { Button } from "../../shared/ui/primitives/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Input } from "../../shared/ui/primitives/input";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Textarea } from "../../shared/ui/primitives/textarea";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { toast } from "../../shared/ui/primitives/elements";
import { AvatarCustomize, BotAvatar, normalizeAvatar, type BotAvatarConfig } from "./avatar";
import {
  conflictingFields,
  dropBotEdit,
  editBot,
  hasUnsavedEdits,
  keepMine,
  saveBotEdits,
  takeLatest,
  useBotEdits,
  type BotEditDeps,
  type BotEditField,
  type BotEditValues,
  type BotEdits,
} from "./bot-edits";
import { BotRetryLine } from "./bot-retry-line";
import { BOT_NAME_MAX } from "./bot-creator";
import { errorText, isLifecycleConflict, isMissing, isRevisionConflict, outcomeUnknown } from "./bots-model";
import { botKey, botProfileCache, forgetBot, publishProfile, refreshBot, useBotProfile, type BotsScope } from "./bots-data";

export const INSTRUCTIONS_MAX = 32_768;
// This release reads committed files and reports; it starts no sessions and edits nothing.
export const generalCopy = {
  instructionsPlaceholder: "e.g. Cite file paths and line numbers for each finding",
  instructionsHint: (name: string) => `${name} reviews committed files and reports findings.`,
  restore: (name: string) => `${name} is archived. Restore brings it back, asleep, with its history and queue.`,
  resume: (name: string) => `${name} is paused. Resume to send again. Queued messages wait for you.`,
  pause: (_name: string) => `Stop new messages until you resume. Queued messages stay.`,
  archive: (name: string) => `Stop ${name} and keep its history and queue. You can restore it later.`,
  delete: (name: string) => `Permanently delete ${name}, its history and its queue. Linked workspace sessions stay.`,
  saveFailed: "Couldn’t save your changes",
  avatarFailed: "Couldn’t save the avatar",
  actionFailed: (action: BotAction, name: string) => `Couldn’t ${action} ${name}`,
  archiveConfirm: (name: string) => ({
    title: `Archive ${name}?`,
    body: `${name} stops responding and leaves your Bots list. Its history stays readable under Archived and its queued messages are kept. Linked workspace sessions aren’t affected.`,
    note: `Restoring brings back the same ${name}, asleep. Queued messages wait until you send them.`,
    action: "Archive",
  }),
  deleteConfirm: (name: string) => ({
    title: `Delete ${name}?`,
    body: `${name}, its settings, its history and its queued messages are deleted for good. Linked workspace sessions aren’t deleted. This can’t be undone.`,
    note: `To keep its history, archive ${name} instead.`,
    action: "Delete",
  }),
};

const saving = (scope: BotsScope, botId: string): BotEditDeps => ({
  profile: () => botProfileCache.peekSnapshot(botKey(scope, botId)).data,
  read: () => getBot(scope.organizationId, botId),
  update: (patch) => updateBot(scope.organizationId, botId, patch),
  publish: (profile) => publishProfile(scope, profile),
});

/** A lifecycle write against the revision the owner acted on. It is never
 * replayed at a newer revision: a Stop aimed at one turn must not stop the
 * next. The caller refreshes, so the owner can act again on what is now true. */
export async function runBotAction(scope: BotsScope, botId: string, action: BotAction, revision: number): Promise<void> {
  await performBotAction(scope.organizationId, botId, action, revision);
}

const applied = (action: BotAction, lifecycle: BotProfile["lifecycle"]): boolean =>
  action === "pause" ? lifecycle === "paused"
    : action === "resume" ? lifecycle === "active"
      : action === "archive" ? lifecycle === "archived"
        : action === "restore" && lifecycle !== "archived";

/** One lifecycle write and what became of it. When the answer is lost or the
 * Bot moved on, the Bot is read before anything is called failed. */
export async function settleBotAction(
  scope: BotsScope, botId: string, action: BotAction, revision: number,
): Promise<"done" | "changed" | "failed"> {
  try {
    await runBotAction(scope, botId, action, revision);
    return "done";
  } catch (error) {
    const changed = isRevisionConflict(error) || isLifecycleConflict(error);
    if (!changed && !outcomeUnknown(error) && !isMissing(error)) return "failed";
    try {
      const fresh = await getBot(scope.organizationId, botId);
      publishProfile(scope, fresh);
      if (applied(action, fresh.lifecycle)) return "done";
    } catch (gone) {
      if (action === "delete" && isMissing(gone)) return "done";
    }
    return changed ? "changed" : "failed";
  }
}

/** What to say when a lifecycle write failed; a stale revision asks to look again. */
export function lifecycleErrorText(error: unknown, name: string, fallback: string): string {
  if (isRevisionConflict(error)) return `${name} changed. Check it and try again.`;
  return errorText(error, fallback);
}

export interface BotGeneralProps {
  scope: BotsScope;
  botId: string | null;
  onOpenChange: (open: boolean) => void;
  /** Delete finished: the Bot is gone from every list. */
  onDeleted: (botId: string) => void;
}

export function BotGeneral({ scope, botId, onOpenChange, onDeleted }: BotGeneralProps) {
  // Esc and Close ask the open settings first: they may still have something to save.
  const requestClose = useRef<(() => void) | null>(null);
  return (
    <Dialog open={botId !== null} onOpenChange={(open) => { if (!open && requestClose.current) requestClose.current(); else onOpenChange(open); }}>
      {botId !== null && (
        <GeneralBody
          key={botId}
          scope={scope}
          botId={botId}
          requestCloseRef={requestClose}
          onClose={() => onOpenChange(false)}
          onDeleted={onDeleted}
        />
      )}
    </Dialog>
  );
}

function GeneralBody({ scope, botId, requestCloseRef, onClose, onDeleted }: {
  scope: BotsScope;
  botId: string;
  requestCloseRef: MutableRefObject<(() => void) | null>;
  onClose: () => void;
  onDeleted: (botId: string) => void;
}) {
  const profile = useBotProfile(scope, botId);
  const bot = profile.data;
  // An archived Bot is only for reading until Restore.
  const archived = bot?.lifecycle === "archived";
  const key = botKey(scope, botId);
  const edits = useBotEdits(key);
  const [customizing, setCustomizing] = useState(false);
  const [confirm, setConfirm] = useState<"archive" | "delete" | null>(null);
  const [busy, setBusy] = useState<BotAction | null>(null);
  const [failed, setFailed] = useState<BotAction | null>(null);
  // Closing waits for the save; editing again keeps General open.
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const close = useCallback((next: boolean) => { closingRef.current = next; setClosing(next); }, []);

  const deps = useMemo(() => saving(scope, botId), [botId, scope]);
  const save = useCallback(() => saveBotEdits(key, deps), [deps, key]);
  const canSave = useCallback(() => hasUnsavedEdits(key) && deps.profile()?.lifecycle !== "archived", [deps, key]);
  const nameRef = useRef("");
  nameRef.current = bot?.name ?? nameRef.current;

  /** Close once nothing is left to save; otherwise show what is in the way.
   * What an archived Bot can't take stays for the next time. */
  const finish = useCallback(async () => {
    while (canSave()) if ((await save()) !== "saved") return setCustomizing(false);
    if (!closingRef.current) return;
    if (!hasUnsavedEdits(key)) dropBotEdit(key);
    onClose();
  }, [canSave, key, onClose, save]);
  const requestClose = useCallback(() => {
    close(true);
    void finish();
  }, [close, finish]);
  useEffect(() => {
    requestCloseRef.current = requestClose;
    return () => { requestCloseRef.current = null; };
  }, [requestClose, requestCloseRef]);

  // Left another way (another page or Bot): save what is open. If that fails, General has it when it opens again.
  useEffect(() => () => {
    if (!canSave()) return;
    void save().then((result) => {
      if (result === "saved") return;
      toast.error(result === "conflict" ? `${nameRef.current} changed on another device` : generalCopy.saveFailed);
    });
  }, [canSave, save]);

  const edit = <F extends BotEditField>(field: F, from: BotEditValues[F], mine: BotEditValues[F]) => {
    close(false);
    editBot(key, field, from, mine);
  };

  const act = useCallback(async (action: BotAction) => {
    if (!bot) return;
    setBusy(action);
    setFailed((shown) => (shown === action ? shown : null));
    try {
      // Leaving a field saves it: the action follows that save, at the revision it made.
      // An archived Bot takes no edits, so Archive needs them saved.
      if (hasUnsavedEdits(key) && (await save()) !== "saved" && action === "archive") return;
      const now = botProfileCache.peekSnapshot(key).data;
      const outcome = await settleBotAction(scope, bot.id, action, now?.lifecycle === bot.lifecycle ? now.revision : bot.revision);
      if (outcome === "done" && action === "delete") {
        forgetBot(scope, bot.id);
        onDeleted(bot.id);
        return;
      }
      setFailed(outcome === "failed" ? action : null);
      if (outcome === "changed") toast.error(`${bot.name} changed. Check it and try again.`);
      refreshBot(scope, bot.id);
      if (outcome === "done" && action === "archive") onClose();
    } finally {
      setConfirm(null);
      setBusy(null);
    }
  }, [bot, key, onClose, onDeleted, save, scope]);

  const name = bot?.name ?? "";
  const unsettled = !!edits?.problem || (archived && hasUnsavedEdits(key));
  const shownFailure = failed && bot && !applied(failed, bot.lifecycle) ? failed : null;
  return (
    <>
      <DialogContent
        className="flex max-h-[calc(100vh-2rem)] max-w-150 flex-col"
        showCloseButton={false}
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => {
          // Esc leaves the name or Appearance first, then General.
          const renaming = document.activeElement?.hasAttribute("data-bot-rename-input");
          if (!customizing && !renaming) return;
          event.preventDefault();
          if (!renaming) setCustomizing(false);
        }}
        aria-busy={(closing && edits?.saving) || undefined}
        data-bot-general={botId}
      >
        <div className="flex shrink-0 items-center gap-2 px-5 pt-4 pb-3">
          {customizing && (
            <IconButton type="button" size="standard" label="Back" className="-ml-1.5" onClick={() => setCustomizing(false)}>
              <ArrowLeft strokeWidth={1.5} />
            </IconButton>
          )}
          <DialogTitle className="text-fg1 m-0 min-w-0 flex-1 text-sm font-semibold">
            {customizing ? "Appearance" : "General"}
          </DialogTitle>
          <Tooltip label="Close" shortcut="Esc">
            <IconButton type="button" size="standard" label="Close" className="-mr-1.5" onClick={requestClose}>
              {closing && edits?.saving ? <ZerosSpinner size={14} /> : <X strokeWidth={1.5} />}
            </IconButton>
          </Tooltip>
        </div>
        <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-5 pb-5">
          {!bot ? (
            profile.readError ? (
              <BotRetryLine cause="Couldn’t load this Bot’s settings" onRetry={profile.refresh} />
            ) : (
              <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading settings">
                <div className="bg-bg2 h-52 rounded-xl" aria-hidden="true" />
                <SkeletonLine className="w-24" />
                <SkeletonLine className="w-full" />
              </div>
            )
          ) : customizing ? (
            <AppearanceEditor
              initial={edits?.fields.avatar?.mine ?? normalizeAvatar(bot.avatar)}
              onDone={async (avatar) => {
                edit("avatar", normalizeAvatar(bot.avatar), avatar);
                if (hasUnsavedEdits(key)) await save();
                setCustomizing(false);
              }}
            />
          ) : (
            <>
              <div className="bg-bg2 flex flex-col items-center gap-3 rounded-xl px-6 pt-7 pb-5">
                {archived ? (
                  <BotAvatar avatar={edits?.fields.avatar?.mine ?? bot.avatar} size={96} motion="still" />
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={`Edit ${name}’s appearance`}
                    className="group/av relative h-auto rounded-2xl p-0 hover:bg-transparent"
                    onClick={() => setCustomizing(true)}
                    data-bot-general-avatar=""
                  >
                    <BotAvatar avatar={bot.avatar} size={96} motion="still" />
                    <span className="border-border2 bg-bg1 text-fg2 group-hover/av:text-fg1 absolute -right-1 -bottom-1 inline-flex size-6 items-center justify-center rounded-full border shadow-(--shadow-dropdown)">
                      <Pencil className="size-3" strokeWidth={1.5} aria-hidden="true" />
                    </span>
                  </Button>
                )}
                <NameField
                  name={bot.name}
                  readOnly={archived}
                  draft={edits?.fields.name?.mine}
                  onDraft={(next) => edit("name", bot.name, next)}
                  onCommit={() => void save()}
                  onCancel={() => { if (!edits?.saving) dropBotEdit(key, "name"); }}
                />
              </div>
              <InstructionsField
                name={bot.name}
                readOnly={archived}
                value={edits?.fields.instructions?.mine ?? bot.instructions ?? ""}
                onChange={(next) => edit("instructions", bot.instructions ?? "", next)}
                onLeave={() => { if (canSave()) void save(); }}
              />
              <div className="border-border1 bg-bg1-raised flex flex-col rounded-xl border px-4" data-bot-general-lifecycle="">
                {bot.lifecycle === "archived" ? (
                  <SettingRow title="Restore" detail={generalCopy.restore(bot.name)}>
                    <Button type="button" variant="secondary" loading={busy === "restore"} onClick={() => void act("restore")} data-bot-general-restore="">
                      Restore
                    </Button>
                  </SettingRow>
                ) : bot.lifecycle === "paused" ? (
                  <SettingRow title="Resume" detail={generalCopy.resume(bot.name)}>
                    <Button type="button" variant="secondary" loading={busy === "resume"} onClick={() => void act("resume")} data-bot-general-pause="resume">
                      <Play strokeWidth={1.5} />
                      Resume
                    </Button>
                  </SettingRow>
                ) : (
                  <SettingRow title="Pause" detail={generalCopy.pause(bot.name)}>
                    <Button type="button" variant="secondary" loading={busy === "pause"} onClick={() => void act("pause")} data-bot-general-pause="pause">
                      <Pause strokeWidth={1.5} />
                      Pause
                    </Button>
                  </SettingRow>
                )}
                {bot.lifecycle !== "archived" && (
                  <SettingRow title="Archive" detail={generalCopy.archive(bot.name)}>
                    <Button type="button" variant="destructive-secondary" onClick={() => setConfirm("archive")} data-bot-general-archive="">
                      Archive
                    </Button>
                  </SettingRow>
                )}
                <SettingRow title="Delete" detail={generalCopy.delete(bot.name)}>
                  <Button type="button" variant="destructive" onClick={() => setConfirm("delete")} data-bot-general-delete="">
                    Delete
                  </Button>
                </SettingRow>
              </div>
            </>
          )}
        </div>
        {bot && !customizing && (edits && unsettled || shownFailure) && (
          <div className="border-border1 flex shrink-0 flex-col gap-2 border-t px-5 py-3" data-bot-general-footer="">
            {edits && unsettled && (
              <EditProblem
                edits={edits}
                bot={bot}
                onDiscard={() => { dropBotEdit(key); void finish(); }}
                onRetry={() => void finish()}
                onUseLatest={() => { takeLatest(key, bot); void finish(); }}
                onSaveMine={() => { keepMine(key, bot); void finish(); }}
              />
            )}
            {shownFailure && (
              <BotRetryLine
                cause={generalCopy.actionFailed(shownFailure, bot.name)}
                busy={busy === shownFailure}
                onRetry={() => void act(shownFailure)}
              />
            )}
          </div>
        )}
      </DialogContent>
      {bot && (
        <LifecycleConfirm
          kind={confirm}
          name={bot.name}
          busy={busy === confirm}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { if (confirm) void act(confirm); }}
        />
      )}
    </>
  );
}

function SettingRow({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  return (
    <div className="border-border1 flex min-h-14 items-center gap-4 border-b py-3 last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-fg1 text-xs leading-4.5 font-medium">{title}</span>
        <span className="text-fg2 text-3xxs leading-4">{detail}</span>
      </div>
      {children}
    </div>
  );
}

/** Unsaved edits that need the owner: a save that failed, a value another device
 * changed too, or text an archived Bot can't take. */
function EditProblem({ edits, bot, onDiscard, onRetry, onUseLatest, onSaveMine }: {
  edits: BotEdits;
  bot: BotProfile;
  onDiscard: () => void;
  onRetry: () => void;
  onUseLatest: () => void;
  onSaveMine: () => void;
}) {
  const archived = bot.lifecycle === "archived";
  const conflicts = edits.problem === "conflict" && !archived ? conflictingFields(edits, bot) : [];
  if (!conflicts.length) {
    const avatarOnly = Object.keys(edits.fields).join() === "avatar";
    return (
      <BotRetryLine
        cause={avatarOnly ? generalCopy.avatarFailed : generalCopy.saveFailed}
        busy={edits.saving}
        onDiscard={onDiscard}
        onRetry={archived ? undefined : onRetry}
      />
    );
  }
  const { name, instructions, avatar } = edits.fields;
  return (
    <div className="flex min-w-0 flex-col gap-3" role="group" aria-label={`${bot.name} changed on another device`} data-bot-conflict="">
      <div className="flex min-w-0 items-start gap-2" role="status">
        <RefreshCw className="text-yellow-text mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-fg1 text-xs leading-4.5 font-medium">{bot.name} changed on another device</span>
          <span className="text-fg2 text-3xxs leading-4">Your edits are kept. Review the latest before saving again.</span>
        </div>
      </div>
      <dl className="border-border1 bg-bg1-raised m-0 max-h-32 overflow-y-auto rounded-lg border px-3" tabIndex={0} aria-label="Yours and the latest">
        {conflicts.includes("name") && <ConflictRow label="Name" mine={name!.mine.trim()} latest={bot.name} />}
        {conflicts.includes("instructions") && (
          <ConflictRow label="Instr." mine={instructions!.mine.trim() || "None"} latest={bot.instructions || "None"} />
        )}
        {conflicts.includes("avatar") && (
          <ConflictRow
            label="Avatar"
            mine={<BotAvatar avatar={avatar!.mine} size={24} motion="still" />}
            latest={<BotAvatar avatar={bot.avatar} size={24} motion="still" />}
          />
        )}
      </dl>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className="text-fg2" disabled={edits.saving} onClick={onUseLatest} data-bot-use-latest="">Use latest</Button>
        <Button type="button" variant="primary" disabled={edits.saving} onClick={onSaveMine} data-bot-save-mine="">Save mine</Button>
      </div>
    </div>
  );
}

function ConflictRow({ label, mine, latest }: { label: string; mine: ReactNode; latest: ReactNode }) {
  return (
    <div className="border-border1 grid grid-cols-[3.5rem_minmax(0,1fr)_minmax(0,1fr)] gap-3 border-b py-2 text-xs leading-4.5 last:border-b-0">
      <dt className="text-fg2">{label}</dt>
      <dd className="text-fg1 m-0 flex min-w-0 gap-1" data-bot-mine="">
        <span className="min-w-0 break-words whitespace-pre-wrap">{mine}</span>
        <span className="text-fg2 shrink-0">· yours</span>
      </dd>
      <dd className="text-fg2 m-0 flex min-w-0 gap-1" data-bot-latest="">
        <span className="min-w-0 break-words whitespace-pre-wrap">{latest}</span>
        <span className="shrink-0">· latest</span>
      </dd>
    </div>
  );
}

/** Choosing Discard, Retry or a version is not leaving the field: only that choice decides. */
const decides = (event: FocusEvent) => event.relatedTarget instanceof Element && !!event.relatedTarget.closest("[data-bot-general-footer]");

/** The name pill: the name with a pencil; editing turns it into a field saved on Enter or blur. */
function NameField({ name, readOnly, draft, onDraft, onCommit, onCancel }: {
  name: string;
  readOnly: boolean;
  /** An unsaved name; the field stays until it is saved or given up. */
  draft: string | undefined;
  onDraft: (name: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);

  const commit = () => {
    if (draft !== undefined && !draft.trim()) { setInvalid(true); return; }
    setOpen(false);
    if (draft !== undefined) onCommit();
  };

  if (readOnly) {
    return (
      <span className="bg-bg1 text-fg1 inline-flex h-8 max-w-full items-center rounded-lg px-3 text-sm font-medium" data-bot-name="">
        <span className="min-w-0 truncate">{draft?.trim() || name}</span>
      </span>
    );
  }
  if (!open && draft === undefined) {
    return (
      <span className="bg-bg1 text-fg1 inline-flex h-8 max-w-full items-center gap-1 rounded-lg pr-1 pl-3 text-sm font-medium" data-bot-name="">
        <span className="min-w-0 truncate">{name}</span>
        <IconButton type="button" size="compact" label={`Rename ${name}`} onClick={() => { setInvalid(false); setOpen(true); }} data-bot-rename="">
          <Pencil strokeWidth={1.5} />
        </IconButton>
      </span>
    );
  }
  return (
    <div className="flex flex-col items-center gap-1">
      <Input
        autoFocus={open}
        aria-label="Bot name"
        value={draft ?? name}
        maxLength={BOT_NAME_MAX}
        aria-invalid={invalid || undefined}
        className="bg-bg1 h-8 w-56 text-center text-sm font-medium"
        onChange={(event) => { onDraft(event.target.value); setInvalid(false); }}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); commit(); }
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); onCancel(); }
        }}
        onBlur={(event) => { if (decides(event)) setOpen(false); else commit(); }}
        data-bot-rename-input=""
      />
      {invalid && <p className="text-red-text m-0 text-3xxs leading-4" role="alert">Add a name.</p>}
    </div>
  );
}

/** Optional instructions, saved when the field loses focus or General closes. */
function InstructionsField({ name, readOnly, value, onChange, onLeave }: {
  name: string;
  readOnly: boolean;
  value: string;
  onChange: (text: string) => void;
  onLeave: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor="bot-general-instructions" className="text-fg1 text-xs leading-4.5 font-medium">Instructions</label>
      <Textarea
        id="bot-general-instructions"
        value={value}
        maxLength={INSTRUCTIONS_MAX}
        readOnly={readOnly}
        placeholder={readOnly ? undefined : generalCopy.instructionsPlaceholder}
        className="min-h-28"
        onChange={(event) => onChange(event.target.value)}
        onBlur={(event) => { if (!decides(event)) onLeave(); }}
        data-bot-instructions=""
      />
      <span className="text-fg3 text-3xxs leading-4" data-bot-instructions-hint="">{generalCopy.instructionsHint(name)}</span>
    </div>
  );
}

function AppearanceEditor({ initial, onDone }: { initial: BotAvatarConfig; onDone: (avatar: BotAvatarConfig) => Promise<void> }) {
  const [avatar, setAvatar] = useState(initial);
  const [saving, setSaving] = useState(false);
  const done = async () => {
    setSaving(true);
    await onDone(avatar);
    setSaving(false);
  };
  return (
    <div className="flex flex-col gap-4" data-bot-general-appearance="">
      <div className="bg-bg2 flex h-52 items-center justify-center rounded-xl">
        <BotAvatar avatar={avatar} size={160} motion="still" />
      </div>
      <AvatarCustomize value={avatar} onChange={setAvatar} onDone={() => void done()} />
      <div className="flex justify-end">
        <Button type="button" variant="primary" loading={saving} onClick={() => void done()}>Done</Button>
      </div>
    </div>
  );
}

/** Archive and Delete ask first, over General. */
export function LifecycleConfirm({ kind, name, busy, onCancel, onConfirm }: {
  kind: "archive" | "delete" | null;
  name: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const copy = kind === "archive" ? generalCopy.archiveConfirm(name) : kind === "delete" ? generalCopy.deleteConfirm(name) : null;
  return (
    <Dialog open={!!copy} onOpenChange={(open) => { if (!open) onCancel(); }}>
      {copy && (
        <DialogContent
          size="sm"
          showCloseButton={false}
          aria-describedby={undefined}
          onSubmitShortcut={onConfirm}
          submitDisabled={busy}
          data-bot-confirm={kind}
        >
          <DialogHeader>
            <DialogTitle>{copy.title}</DialogTitle>
          </DialogHeader>
          <DialogBody className="gap-2">
            <p className="text-fg2 m-0 text-xs leading-4.5">{copy.body}</p>
            <p className="text-fg3 m-0 text-3xxs leading-4">{copy.note}</p>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
            <Button
              type="button"
              variant={kind === "delete" ? "destructive" : "primary"}
              loading={busy}
              onClick={onConfirm}
              data-bot-confirm-action={kind}
            >
              {copy.action}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
