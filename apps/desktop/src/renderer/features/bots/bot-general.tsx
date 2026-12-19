// General: the Bot's identity, its optional instructions, and Pause or
// Resume, Archive and Delete. Each change saves on its own against the
// Bot's revision; a stale revision reloads the profile and applies only the
// field the owner changed. Project, machine and model were chosen at create.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Pause, Pencil, Play, X } from "lucide-react";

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
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { toast } from "../../shared/ui/primitives/elements";
import { AvatarCustomize, BotAvatar, normalizeAvatar, type BotAvatarConfig } from "./avatar";
import { BotRetryLine } from "./bot-retry-line";
import { BOT_NAME_MAX } from "./bot-creator";
import { errorText, isRevisionConflict } from "./bots-model";
import { forgetBot, publishProfile, refreshBot, useBotProfile, type BotsScope } from "./bots-data";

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

type ProfileEdit = { name?: string; instructions?: string | null; avatar?: BotAvatarConfig };

/** Save one field change; one stale revision re-reads the Bot and applies the same change once more. */
export async function saveBotEdit(scope: BotsScope, profile: BotProfile, edit: ProfileEdit): Promise<BotProfile> {
  try {
    return await updateBot(scope.organizationId, profile.id, { expectedRevision: profile.revision, ...edit });
  } catch (error) {
    if (!isRevisionConflict(error)) throw error;
    const fresh = await getBot(scope.organizationId, profile.id);
    publishProfile(scope, fresh);
    return updateBot(scope.organizationId, profile.id, { expectedRevision: fresh.revision, ...edit });
  }
}

/** A lifecycle write against the revision the owner acted on. It is never
 * replayed at a newer revision: a Stop aimed at one turn must not stop the
 * next. The caller refreshes, so the owner can act again on what is now true. */
export async function runBotAction(scope: BotsScope, botId: string, action: BotAction, revision: number): Promise<void> {
  await performBotAction(scope.organizationId, botId, action, revision);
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
  return (
    <Dialog open={botId !== null} onOpenChange={onOpenChange}>
      {botId !== null && <GeneralBody scope={scope} botId={botId} onClose={() => onOpenChange(false)} onDeleted={onDeleted} />}
    </Dialog>
  );
}

function GeneralBody({ scope, botId, onClose, onDeleted }: {
  scope: BotsScope;
  botId: string;
  onClose: () => void;
  onDeleted: (botId: string) => void;
}) {
  const profile = useBotProfile(scope, botId);
  const bot = profile.data;
  const [customizing, setCustomizing] = useState(false);
  const [confirm, setConfirm] = useState<"archive" | "delete" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const save = useCallback(async (edit: ProfileEdit, label: string) => {
    if (!bot) return false;
    try {
      publishProfile(scope, await saveBotEdit(scope, bot, edit));
      return true;
    } catch (error) {
      toast.error(errorText(error, label));
      return false;
    }
  }, [bot, scope]);

  const act = useCallback(async (action: BotAction) => {
    if (!bot) return;
    setBusy(action);
    try {
      await runBotAction(scope, bot.id, action, bot.revision);
      if (action === "delete") {
        forgetBot(scope, bot.id);
        onDeleted(bot.id);
        return;
      }
      refreshBot(scope, bot.id);
      setConfirm(null);
      if (action === "archive") onClose();
    } catch (error) {
      toast.error(lifecycleErrorText(error, bot.name, action === "delete" ? "Couldn’t delete the Bot" : "Couldn’t update the Bot"));
      refreshBot(scope, bot.id);
      setConfirm(null);
    } finally {
      setBusy(null);
    }
  }, [bot, onClose, onDeleted, scope]);

  const name = bot?.name ?? "";
  return (
    <>
      <DialogContent
        className="max-w-150"
        showCloseButton={false}
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => {
          if (!customizing) return;
          event.preventDefault();
          setCustomizing(false);
        }}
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
            <IconButton type="button" size="standard" label="Close" className="-mr-1.5" onClick={onClose}>
              <X strokeWidth={1.5} />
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
              initial={normalizeAvatar(bot.avatar)}
              onDone={async (avatar) => {
                if (await save({ avatar }, "Couldn’t save the appearance")) setCustomizing(false);
              }}
            />
          ) : (
            <>
              <div className="bg-bg2 flex flex-col items-center gap-3 rounded-xl px-6 pt-7 pb-5">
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
                <NameField name={bot.name} onSave={(next) => save({ name: next }, "Couldn’t rename the Bot")} />
              </div>
              <InstructionsField
                key={bot.id}
                name={bot.name}
                value={bot.instructions ?? ""}
                onSave={(next) => save({ instructions: next.trim() ? next : null }, "Couldn’t save the instructions")}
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

/** The name pill: the name with a pencil; editing turns it into a field saved on Enter or blur. */
function NameField({ name, onSave }: { name: string; onSave: (name: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [invalid, setInvalid] = useState(false);
  const saving = useRef(false);
  useEffect(() => { if (!editing) setDraft(name); }, [editing, name]);

  const commit = async () => {
    if (saving.current) return;
    const next = draft.trim();
    if (!next) { setInvalid(true); return; }
    if (next === name) { setEditing(false); return; }
    saving.current = true;
    const ok = await onSave(next);
    saving.current = false;
    if (ok) setEditing(false);
  };

  if (!editing) {
    return (
      <span className="bg-bg1 text-fg1 inline-flex h-8 max-w-full items-center gap-1 rounded-lg pr-1 pl-3 text-sm font-medium" data-bot-name="">
        <span className="min-w-0 truncate">{name}</span>
        <IconButton type="button" size="compact" label={`Rename ${name}`} onClick={() => setEditing(true)} data-bot-rename="">
          <Pencil strokeWidth={1.5} />
        </IconButton>
      </span>
    );
  }
  return (
    <div className="flex flex-col items-center gap-1">
      <Input
        autoFocus
        aria-label="Bot name"
        value={draft}
        maxLength={BOT_NAME_MAX}
        aria-invalid={invalid || undefined}
        className="bg-bg1 h-8 w-56 text-center text-sm font-medium"
        onChange={(event) => { setDraft(event.target.value); setInvalid(false); }}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); void commit(); }
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setEditing(false); }
        }}
        onBlur={() => void commit()}
        data-bot-rename-input=""
      />
      {invalid && <p className="text-red-text m-0 text-3xxs leading-4" role="alert">Add a name.</p>}
    </div>
  );
}

/** Optional instructions, saved when the field loses focus. */
function InstructionsField({ name, value, onSave }: { name: string; value: string; onSave: (text: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value);
  const dirty = useRef(false);
  useEffect(() => { if (!dirty.current) setDraft(value); }, [value]);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor="bot-general-instructions" className="text-fg1 text-xs leading-4.5 font-medium">Instructions</label>
      <Textarea
        id="bot-general-instructions"
        value={draft}
        maxLength={INSTRUCTIONS_MAX}
        placeholder={generalCopy.instructionsPlaceholder}
        className="min-h-28"
        onChange={(event) => { dirty.current = true; setDraft(event.target.value); }}
        onBlur={async () => {
          if (!dirty.current) return;
          if (draft === value) { dirty.current = false; return; }
          if (await onSave(draft)) dirty.current = false;
        }}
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
