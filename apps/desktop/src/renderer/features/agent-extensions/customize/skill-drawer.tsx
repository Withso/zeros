// The skill drawers (Cust-Skills-Drawer, Cust-Skills-More). A Zeros skill:
// the book and name with ⋯ (Reload from disk, Show in Finder, Remove), When to
// use it and Instructions saved as you leave a field against the revision they
// were edited from, and where it is stored. A change on disk keeps your edit
// and says so. New skill: Name too, fixed once created, then Create skill. A
// SKILL.md agents skip opens with an Error pill, why, and its whole text, so
// saving rewrites it well-formed. Built-in and other tools' skills open
// read-only with a lock pill naming the source; other tools' skills can be
// copied into this library.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Book, Ellipsis, Lock } from "lucide-react";
import type { ExtensionEntry, ZerosSkillInput } from "@zeros/protocol/agent-extensions";

import { cn } from "../../../shared/ui/cn";
import { Input, Textarea } from "../../../shared/ui";
import { Badge } from "../../../shared/ui/primitives/badge";
import { Button } from "../../../shared/ui/primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../../shared/ui/primitives/dropdown-menu";
import { Field } from "../../../shared/ui/primitives/field";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { Switch } from "../../../shared/ui/primitives/switch";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { SettingsList, SettingsRow } from "../../settings/settings-ui";
import { homeRelative, skillDraftError, skillMetadata, type SkillField, type SkillRow } from "./skills-view-model";

function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-2", className)}>
      <h3 id={id} className="text-fg1 m-0 text-xs leading-4.5 font-medium">{title}</h3>
      {children}
    </section>
  );
}

function Metadata({ row }: { row: SkillRow }) {
  return (
    <Section title="Metadata">
      <dl className="m-0 flex flex-col gap-2">
        {skillMetadata(row).map((fact) => (
          <div key={fact.label} className="flex min-w-0 gap-4">
            <dt className="text-fg3 w-24 shrink-0 text-3xxs leading-4">{fact.label}</dt>
            <dd className={cn("text-fg2 m-0 min-w-0 text-3xxs leading-4 break-all", fact.mono && "font-mono")}>{fact.value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

/** The drawer title: a book tile and the skill's name (Cust-Skills-Drawer #1). */
function SkillTitle({ name }: { name: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span aria-hidden="true" className="bg-selected-bg text-fg2 flex size-5 shrink-0 items-center justify-center rounded-sm"><Book className="size-3" /></span>
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

/** "Stored": where the SKILL.md lives, or that it's saved on create. */
function Stored({ path }: { path: string | null }) {
  return (
    <SettingsList>
      <SettingsRow label="Stored">
        <span className={cn("text-fg3 min-w-0 truncate text-3xxs leading-4", path && "font-mono")} title={path ?? undefined}>
          {path ? homeRelative(path) : "Saved when you create it"}
        </span>
      </SettingsRow>
    </SettingsList>
  );
}

/** A drawer whose content replaced the control that had focus (Create skill,
 * Copy to mine) moves focus to its title, so Escape and Tab keep working. */
function FocusTitleIfLost() {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    ref.current?.closest<HTMLElement>("[role=dialog]")?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
  }, []);
  return <span ref={ref} hidden />;
}

export interface SkillDrawerActions {
  /** Saves the draft against the revision it was edited from; resolves the
   * saved skill, or null when the save failed (the caller reports why). */
  onSave: (input: ZerosSkillInput, expectedRevision: string | null) => Promise<ExtensionEntry | null>;
  /** Re-reads the library; resolves the skill as it is on disk now (null when gone). */
  onReload: () => Promise<ExtensionEntry | null | undefined>;
  onRemove: (entry: ExtensionEntry) => Promise<boolean>;
  onCancel: () => void;
  /** Shows the SKILL.md in Finder (native app only). */
  onShowFile?: (entry: ExtensionEntry) => void;
  /** The Use switch: agents load the skill in new chats only while it's on. */
  use?: { on: boolean; onChange: (on: boolean) => void };
}

/** One Zeros skill (`row`), or a new one when `row` is null. `row` is the
 * live list entry, which may move under the form. */
export function SkillDrawerContent({ row, gone = false, busy, actions, repositoryName }: {
  row: SkillRow | null;
  /** The skill is no longer on disk; `row` is how it was last listed. */
  gone?: boolean;
  busy: boolean;
  actions: SkillDrawerActions;
  /** The repository library being edited, if not the user library. */
  repositoryName?: string;
}) {
  const creating = row === null;
  const live = gone ? null : row?.entry ?? null;
  const [base, setBase] = useState<ExtensionEntry | null>(row?.entry ?? null);
  const [name, setName] = useState(row?.entry.id ?? "");
  const [description, setDescription] = useState(row?.entry.description ?? "");
  const [body, setBody] = useState(row?.entry.body ?? "");
  const [fieldError, setFieldError] = useState<{ field: SkillField; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState<"changed" | "current" | null>(null);
  const dirty = creating
    ? !!(name || description || body)
    : description !== (base?.description ?? "") || body !== (base?.body ?? "");
  const adopt = (entry: ExtensionEntry) => {
    setBase(entry);
    setDescription(entry.description);
    setBody(entry.body ?? "");
    setFieldError(null);
    setError(null);
  };
  // The file moved under the form: an untouched form takes the new version;
  // an edit is kept, and saves wait until the person picks one.
  const liveRevision = live?.revision ?? null;
  const moved = !creating && !!base && (live === null || liveRevision !== (base.revision ?? null));
  useEffect(() => {
    if (!moved) return;
    setNotice("changed");
    if (!dirty && live) adopt(live);
  }, [moved, liveRevision]); // eslint-disable-line react-hooks/exhaustive-deps
  const conflict = moved && dirty;

  const invalid = live?.status === "invalid";
  const issue = invalid ? live?.statusDetail ?? "This SKILL.md can’t be read." : live?.warning ?? null;
  const repairable = creating || base?.revision !== undefined;
  const title = creating ? "New skill" : row.entry.name;

  const save = async (over?: ExtensionEntry) => {
    const draft = { name: creating ? name.trim() : base?.id ?? name, description, body };
    const problem = skillDraftError(draft);
    if (problem) {
      if (problem.field) { setFieldError({ field: problem.field, message: problem.message }); setError(null); }
      else setError(problem.message);
      return;
    }
    setFieldError(null);
    setError(null);
    setSaving(true);
    try {
      const result = await actions.onSave(draft, creating ? null : (over ?? base)?.revision ?? null);
      // The saved file is the form's new base, so its revision is not a move.
      if (result && !creating) { adopt(result); setNotice(null); setSaved(true); }
    } finally {
      setSaving(false);
    }
  };
  // Saved as you leave a field (Q4): nothing to press, and a change on disk
  // holds the save until the person picks a version.
  const saveOnLeave = () => { if (!creating && dirty && !conflict && !saving && !busy) void save(); };
  const reload = async () => {
    const current = await actions.onReload();
    if (current === undefined) return;
    const changed = (current?.revision ?? null) !== (base?.revision ?? null);
    setNotice(changed ? "changed" : "current");
  };
  const edit = (set: (value: string) => void) => (value: string) => { set(value); setSaved(false); };
  const errorFor = (field: SkillField) => fieldError?.field === field ? fieldError.message : undefined;

  const fields = repairable ? (
    <>
      {creating ? (
        <Field label="Name" hint="Fixed once created." error={errorFor("name")}>
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="review-tests"
            maxLength={64} spellCheck={false} disabled={saving} className="font-mono" />
        </Field>
      ) : (
        <Field label="Name">
          <Input value={base?.id ?? row.entry.id} readOnly className="text-fg2 font-mono" />
        </Field>
      )}
      <Field label="When to use it" hint="Agents read this to decide when to load the skill." error={errorFor("description")}>
        <Input value={description} onChange={(event) => edit(setDescription)(event.target.value)} onBlur={saveOnLeave}
          placeholder="Review changes for correctness and missing tests" maxLength={1000} disabled={saving && creating} />
      </Field>
      <Field label="Instructions" hint={saved && !dirty ? "Saved" : undefined} error={errorFor("body")}>
        <Textarea value={body} onChange={(event) => edit(setBody)(event.target.value)} onBlur={saveOnLeave} rows={14} maxLength={65536}
          placeholder="Steps the agent should follow…" className={cn("min-h-48 text-xs leading-4.5", issue && "font-mono")} disabled={saving && creating} />
      </Field>
      {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
    </>
  ) : null;

  const menu = !creating && live && live.revision ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={`More for ${row.entry.name}`}><Ellipsis /></IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={busy || saving} onSelect={() => void reload()}>Reload from disk</DropdownMenuItem>
        {actions.onShowFile ? <DropdownMenuItem onSelect={() => actions.onShowFile?.(live)}>Show in Finder</DropdownMenuItem> : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={busy || saving} onSelect={() => void actions.onRemove(live)}>{`Remove ${row.entry.name}`}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : undefined;

  return (
    <>
      <SideDrawerHeader
        title={<SkillTitle name={title} />}
        {...(invalid ? { status: <Badge variant="neutral" className="font-normal"><span aria-hidden="true" className="bg-red-text size-1.5 shrink-0 rounded-full" />Error</Badge> } : {})}
        actions={menu}
      />
      <SideDrawerBody>
        <FocusTitleIfLost />
        {creating ? (
          <p className="text-fg3 m-0 text-3xxs leading-4">
            {repositoryName ? `For ${repositoryName} on this computer.` : "For all your repositories on this computer."}
          </p>
        ) : issue || notice ? (
          <section aria-label="Status" className="flex flex-col gap-2">
            {issue ? (
              <MessageRow tone={invalid ? "error" : "warning"} role="status" flush
                actions={<Button variant="ghost" size="compact" disabled={busy || saving} onClick={() => void reload()}>Reload</Button>}>
                {invalid ? `${issue} Agents skip this skill until it’s fixed.` : issue}
              </MessageRow>
            ) : null}
            {notice === "changed" ? (
              <MessageRow tone={conflict ? "warning" : "neutral"} role="status" flush
                actions={conflict && live ? (
                  <>
                    <Button variant="ghost" size="compact" onClick={() => { adopt(live); setNotice("changed"); }}>Use disk version</Button>
                    <Button variant="ghost" size="compact" disabled={busy || saving} onClick={() => void save(live)}>Save mine</Button>
                  </>
                ) : undefined}>
                {!live ? "Removed on disk" : conflict ? "Changed on disk. Your edit is kept." : "Changed on disk"}
              </MessageRow>
            ) : notice === "current" ? (
              <p className="text-fg3 m-0 text-3xxs leading-4" role="status">Up to date</p>
            ) : null}
          </section>
        ) : null}

        {!creating && actions.use && live ? (
          <SettingsList>
            <SettingsRow label="Use this skill" hint="Agents load it in new chats">
              <Switch aria-label={`Use ${row.entry.name}`} checked={actions.use.on} disabled={busy} onCheckedChange={actions.use.onChange} />
            </SettingsRow>
          </SettingsList>
        ) : null}
        {repairable ? <section aria-label="Skill" className="flex flex-col gap-4">{fields}</section> : null}

        <Stored path={creating ? null : row.entry.sourcePath} />
      </SideDrawerBody>
      {creating ? (
        <SideDrawerFooter>
          <Button variant="ghost" disabled={saving} onClick={actions.onCancel}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={busy} onClick={() => void save()}>Create skill</Button>
        </SideDrawerFooter>
      ) : null}
    </>
  );
}

/** A built-in or another tool's skill: read-only, with a lock pill naming its
 * source (Cust-Skills-More #1, #2). Another tool's skill can be copied into
 * this library. */
export function ReadOnlySkillDrawerContent({ row, busy, copyBlocked, onCopy }: {
  row: SkillRow;
  busy: boolean;
  /** Why Copy to mine can't run, such as instructions too long to copy. */
  copyBlocked?: string | null;
  onCopy?: () => void;
}) {
  return (
    <>
      <SideDrawerHeader
        title={<SkillTitle name={row.entry.name} />}
        status={<Badge variant="neutral" className="font-normal" data-skill-source=""><Lock aria-hidden="true" />{row.group === "builtin" ? "Built into Zeros" : row.tool}</Badge>}
      />
      <SideDrawerBody>
        <FocusTitleIfLost />
        {onCopy ? (
          <MessageRow tone="neutral" flush
            actions={<Button variant="secondary" size="compact" disabled={busy || !!copyBlocked} onClick={onCopy}>Copy to mine</Button>}>
            {copyBlocked ?? `Edit it in ${row.tool}, or copy it to yours to change it here.`}
          </MessageRow>
        ) : null}
        <Field label="When to use it">
          <Input value={row.entry.description} readOnly className="text-fg2" />
        </Field>
        {row.entry.body ? (
          <Field label="Instructions">
            <Textarea value={row.entry.body} readOnly rows={14} className="text-fg2 text-xs leading-4.5" />
          </Field>
        ) : null}
        <Metadata row={row} />
      </SideDrawerBody>
    </>
  );
}
