// The skill drawers (Cust-Skills-Drawer, Cust-Skills-More). A Zeros skill:
// the book and name with ⋯ (Reload from disk, Show in Finder, Remove), When to
// use it and Instructions saved as you leave a field against the revision they
// were edited from, and where it is stored. Your skill's Name renames it as
// you leave the field. A change on disk keeps your edit and offers Reload
// (Cust-Skills-States #3). New skill: Name too, then Create skill. A
// SKILL.md with a problem opens on a card (Cust-Skills-More #3): an Error pill
// and why for one agents skip, or the front matter to fix, with Open file and
// Edit here, whose whole text saves well-formed. Used in picks every
// repository or some. Built-in, repository and other tools' skills open
// read-only with a lock pill naming the source; other tools' skills can be
// copied into this library.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Book, ChevronDown, CircleAlert, Ellipsis, ExternalLink, Lock, RefreshCw, TriangleAlert } from "lucide-react";
import { zerosSkillSchema, type ExtensionEntry, type ZerosSkillInput } from "@zeros/protocol/agent-extensions";

import { cn } from "../../../shared/ui/cn";
import { Input, Textarea } from "../../../shared/ui";
import { Badge } from "../../../shared/ui/primitives/badge";
import { Button } from "../../../shared/ui/primitives/button";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "../../../shared/ui/primitives/popover";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../../shared/ui/primitives/dropdown-menu";
import { Field } from "../../../shared/ui/primitives/field";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { Switch } from "../../../shared/ui/primitives/switch";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { SettingsList, SettingsRow } from "../../settings/settings-ui";
import { NoticeCard } from "./notice-card";
import {
  frontMatter, homeRelative, skillDraftError, skillMetadata, toggleUsedIn, usedInChoices, usedInLabel,
  type SkillFact, type SkillField, type SkillRepository, type SkillRow,
} from "./skills-view-model";

function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-2", className)}>
      <h3 id={id} className="text-fg1 m-0 text-xs leading-4.5 font-medium">{title}</h3>
      {children}
    </section>
  );
}

/** Metadata as card rows (Cust-Skills-More #1, #3). */
function Metadata({ facts }: { facts: SkillFact[] }) {
  return (
    <Section title="Metadata">
      <SettingsList>
        {facts.map((fact) => (
          <SettingsRow key={fact.label} label={fact.label}>
            <span className={cn("text-fg3 min-w-0 truncate text-3xxs leading-4", fact.mono && "font-mono")} title={fact.title}>{fact.value}</span>
          </SettingsRow>
        ))}
      </SettingsList>
    </Section>
  );
}

/** What's wrong with a SKILL.md, on a card with Reload (Cust-Skills-More #3):
 * the problem, why, and the front matter when there is some to show. */
function SkillProblem({ tone, title, detail, code, reload }: {
  tone: "error" | "warning";
  title: string;
  detail: string;
  code: string | null;
  reload: ReactNode;
}) {
  const Icon = tone === "error" ? CircleAlert : TriangleAlert;
  return (
    <div data-skill-problem="" role="status" className="bg-bg1-raised border-border1 flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex min-w-0 items-start gap-2">
        <Icon aria-hidden="true" className={cn("mt-px size-4 shrink-0", tone === "error" ? "text-red-text" : "text-yellow-text")} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-fg1 text-xs leading-4.5 font-medium">{title}</span>
          <span className="text-fg3 truncate text-3xxs leading-4" title={detail}>{detail}</span>
        </span>
        {reload}
      </div>
      {code ? (
        <pre className="bg-bg1 text-fg2 m-0 max-h-40 overflow-auto rounded-md px-3 py-2 font-mono text-3xxs leading-4 whitespace-pre">{code}</pre>
      ) : null}
    </div>
  );
}

/** The header pill for a SKILL.md with a problem. */
function ProblemPill({ tone }: { tone: "error" | "warning" }) {
  return (
    <Badge variant="neutral" className="font-normal">
      <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", tone === "error" ? "bg-red-text" : "bg-yellow-text")} />
      {tone === "error" ? "Error" : "Needs a fix"}
    </Badge>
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

/** Used in (Cust-Skills-Drawer #1, #2): every repository, or the ones
 * ticked. Unticking the last one uses it everywhere again. */
function UsedIn({ name, value, repositories, disabled, onChange }: {
  name: string;
  value: readonly string[] | undefined;
  repositories: readonly SkillRepository[];
  disabled: boolean;
  onChange: (next: string[] | null) => void;
}) {
  const label = usedInLabel(value, repositories);
  const choices = usedInChoices(value, repositories);
  return (
    <SettingsRow label="Used in">
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="secondary" size="compact" aria-label={`Used in: ${label}`} className="max-w-56" disabled={disabled}>
            <span className="min-w-0 truncate">{label}</span>
            <ChevronDown aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" size="md" className="flex max-h-96 flex-col gap-2" data-skill-used-in="">
          <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">{`Use ${name || "this skill"} in`}</p>
          <ul aria-label={`Use ${name || "this skill"} in`} className="m-0 flex list-none flex-col overflow-y-auto p-0">
            <li className="flex min-h-8 items-center">
              <Checkbox checked={!value?.length} disabled={disabled || !value?.length} onChange={() => onChange(null)} label="All repositories" />
            </li>
            {choices.map((choice) => (
              <li key={choice.repoRoot} className="flex min-h-8 items-center">
                <Checkbox checked={choice.used} disabled={disabled} onChange={() => onChange(toggleUsedIn(value, choice.repoRoot, !choice.used))} label={choice.label} />
              </li>
            ))}
            {choices.length === 0 ? <li className="text-fg3 text-3xxs leading-4">No repositories on this computer yet.</li> : null}
          </ul>
        </PopoverContent>
      </Popover>
    </SettingsRow>
  );
}

/** "Stored": where the SKILL.md lives, or that it's saved on create; Used in
 * first when the skill has one. */
function Stored({ path, usedIn }: { path: string | null; usedIn?: ReactNode }) {
  return (
    <SettingsList>
      {usedIn}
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
   * saved skill, or null when the save failed (the caller reports why). A new
   * skill also says whether agents use it (`enabled`). */
  onSave: (input: ZerosSkillInput, expectedRevision: string | null, enabled?: boolean, usedIn?: string[] | null) => Promise<ExtensionEntry | null>;
  /** Re-reads the library; resolves the skill as it is on disk now (null when gone). */
  onReload: () => Promise<ExtensionEntry | null | undefined>;
  onRemove: (entry: ExtensionEntry) => Promise<boolean>;
  onCancel: () => void;
  /** Shows the SKILL.md in Finder (native app only). */
  onShowFile?: (entry: ExtensionEntry) => void;
  /** Opens the SKILL.md in its default app (native app only). */
  onOpenFile?: (entry: ExtensionEntry) => void;
  /** Renames your skill; resolves why it couldn't (a taken name), or null
   * when it was renamed or nothing happened. */
  onRename?: (entry: ExtensionEntry, newName: string) => Promise<{ error: string } | null>;
  /** The Use switch: agents load the skill in new chats only while it's on. */
  use?: { on: boolean; onChange: (on: boolean) => void };
  /** Used in: this computer's repositories, and a change to an existing skill's. */
  usedIn?: { repositories: readonly SkillRepository[]; onChange?: (next: string[] | null) => void };
}

/** One Zeros skill (`row`), or a new one when `row` is null. `row` is the
 * live list entry, which may move under the form. */
export function SkillDrawerContent({ row, gone = false, busy, actions }: {
  row: SkillRow | null;
  /** The skill is no longer on disk; `row` is how it was last listed. */
  gone?: boolean;
  busy: boolean;
  actions: SkillDrawerActions;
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
  const [renaming, setRenaming] = useState(false);
  const [notice, setNotice] = useState<"changed" | "current" | null>(null);
  // New skill's Use switch (Cust-Skills-Drawer #2): on unless switched off.
  const [useOn, setUseOn] = useState(true);
  // New skill's Used in: every repository unless some are ticked.
  const [draftUsedIn, setDraftUsedIn] = useState<string[] | null>(null);
  // A SKILL.md with a problem shows its card until Edit here (Cust-Skills-More #3).
  const [editing, setEditing] = useState(false);
  const bodyField = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { if (editing) bodyField.current?.focus({ preventScroll: true }); }, [editing]);
  const dirty = creating
    ? !!(name || description || body)
    : description !== (base?.description ?? "") || body !== (base?.body ?? "");
  const adopt = (entry: ExtensionEntry) => {
    setBase(entry);
    setName(entry.id);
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
  const showFields = repairable && (!issue || editing);
  const title = creating ? "New skill" : row.entry.name;

  const save = async (over?: ExtensionEntry): Promise<ExtensionEntry | null> => {
    const draft = { name: creating ? name.trim() : base?.id ?? name, description, body };
    const problem = skillDraftError(draft);
    if (problem) {
      if (problem.field) { setFieldError({ field: problem.field, message: problem.message }); setError(null); }
      else setError(problem.message);
      return null;
    }
    setFieldError(null);
    setError(null);
    setSaving(true);
    try {
      const result = creating
        ? await actions.onSave(draft, null, useOn, draftUsedIn)
        : await actions.onSave(draft, (over ?? base)?.revision ?? null);
      // The saved file is the form's new base, so its revision is not a move.
      if (result && !creating) { adopt(result); setNotice(null); setSaved(true); }
      return result;
    } finally {
      setSaving(false);
    }
  };
  // Renamed as you leave Name (Cust-Skills-Drawer #1): edits elsewhere save
  // first; a taken name says so under the field and changes nothing.
  const renameOnLeave = async () => {
    if (creating || !actions.onRename || !base || renaming || saving || busy) return;
    const next = name.trim();
    if (next === base.id) { if (name !== next) setName(next); return; }
    const valid = zerosSkillSchema.shape.name.safeParse(next);
    if (!valid.success) { setFieldError({ field: "name", message: valid.error.issues[0]?.message ?? "Check the name." }); return; }
    if (conflict) return;
    const from = dirty ? await save() : base;
    if (!from) return;
    setFieldError(null);
    setRenaming(true);
    try {
      const failed = await actions.onRename(from, next);
      if (failed) { setName(next); setFieldError({ field: "name", message: failed.error }); }
    } finally {
      setRenaming(false);
    }
  };
  // Saved as you leave a field (Q4): nothing to press, and a change on disk
  // holds the save until the person picks a version.
  const saveOnLeave = () => { if (!creating && dirty && !conflict && !saving && !busy && !renaming) void save(); };
  const reload = async () => {
    const current = await actions.onReload();
    if (current === undefined) return;
    const changed = (current?.revision ?? null) !== (base?.revision ?? null);
    setNotice(changed ? "changed" : "current");
  };
  const edit = (set: (value: string) => void) => (value: string) => { set(value); setSaved(false); };
  const errorFor = (field: SkillField) => fieldError?.field === field ? fieldError.message : undefined;

  const fields = showFields ? (
    <>
      {creating ? (
        <Field label="Name" error={errorFor("name")}>
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="review-tests"
            maxLength={64} spellCheck={false} disabled={saving} className="font-mono" />
        </Field>
      ) : actions.onRename && !issue ? (
        <Field label="Name" error={errorFor("name")}>
          <Input value={name} onChange={(event) => { setName(event.target.value); if (fieldError?.field === "name") setFieldError(null); }}
            onBlur={() => void renameOnLeave()} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
            maxLength={64} spellCheck={false} disabled={renaming} className="font-mono" />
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
        <Textarea ref={bodyField} value={body} onChange={(event) => edit(setBody)(event.target.value)} onBlur={saveOnLeave} rows={14} maxLength={65536}
          placeholder="Steps the agent should follow…" className={cn("min-h-48 text-xs leading-4.5", issue && "font-mono")} disabled={saving && creating} />
      </Field>
      {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
    </>
  ) : null;

  // ⋯: Reload and Show in Finder; Remove needs the revision it removes.
  const menu = !creating && live ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={`More for ${row.entry.name}`}><Ellipsis /></IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={busy || saving} onSelect={() => void reload()}>Reload from disk</DropdownMenuItem>
        {actions.onShowFile ? <DropdownMenuItem onSelect={() => actions.onShowFile?.(live)}>Show in Finder</DropdownMenuItem> : null}
        {live.revision ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" disabled={busy || saving} onSelect={() => void actions.onRemove(live)}>{`Remove ${row.entry.name}`}</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : undefined;

  const reloadButton = (
    <Button variant="secondary" size="compact" className="shrink-0" disabled={busy || saving} onClick={() => void reload()}>
      <RefreshCw aria-hidden="true" />Reload
    </Button>
  );
  const problemTitle = invalid ? "SKILL.md can’t be read" : "SKILL.md needs a fix";
  // The engine's own "SKILL.md can’t be read." isn't said twice.
  const problemDetail = !issue ? "" : !invalid ? issue
    : issue.replace(/[.\s]+$/, "") === problemTitle ? "Agents skip this skill until it’s fixed." : `${issue} Agents skip this skill until it’s fixed.`;
  const openFile = actions.onOpenFile && live ? actions.onOpenFile : undefined;

  return (
    <>
      <SideDrawerHeader
        title={<SkillTitle name={title} />}
        {...(issue && !creating ? { status: <ProblemPill tone={invalid ? "error" : "warning"} /> } : {})}
        actions={menu}
      />
      <SideDrawerBody>
        <FocusTitleIfLost />
        {!creating && (issue || notice) ? (
          <section aria-label="Status" className="flex flex-col gap-2">
            {issue ? (
              <SkillProblem tone={invalid ? "error" : "warning"} title={problemTitle} detail={problemDetail}
                code={invalid ? null : frontMatter(live?.body)} reload={reloadButton} />
            ) : null}
            {notice === "changed" && conflict && live ? (
              // Cust-Skills-States #3: your edit stays until Reload takes the file's.
              <NoticeCard tone="warning" role="status" data-skill-changed="" title="This file changed on disk. Your edit is kept."
                action={<Button variant="secondary" size="compact" disabled={saving} onClick={() => { adopt(live); setNotice(null); }}>Reload</Button>} />
            ) : notice === "changed" ? (
              <MessageRow tone={conflict ? "warning" : "neutral"} role="status" flush>
                {!live ? "Removed on disk" : "Changed on disk"}
              </MessageRow>
            ) : notice === "current" ? (
              <p className="text-fg3 m-0 text-3xxs leading-4" role="status">Up to date</p>
            ) : null}
            {issue && (openFile || (repairable && !editing)) ? (
              <div className="flex items-center gap-2">
                {openFile && live ? (
                  <Button variant="secondary" size="compact" onClick={() => openFile(live)}><ExternalLink aria-hidden="true" />Open file</Button>
                ) : null}
                {repairable && !editing ? <Button variant="secondary" size="compact" onClick={() => setEditing(true)}>Edit here</Button> : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {creating ? (
          <SettingsList>
            <SettingsRow label="Use this skill" hint="Agents load it in new chats">
              <Switch aria-label="Use this skill" checked={useOn} disabled={saving} onCheckedChange={setUseOn} />
            </SettingsRow>
          </SettingsList>
        ) : actions.use && live && !issue ? (
          <SettingsList>
            <SettingsRow label="Use this skill" hint="Agents load it in new chats">
              <Switch aria-label={`Use ${row.entry.name}`} checked={actions.use.on} disabled={busy} onCheckedChange={actions.use.onChange} />
            </SettingsRow>
          </SettingsList>
        ) : null}
        {showFields ? <section aria-label="Skill" className="flex flex-col gap-4">{fields}</section> : null}

        {!creating && issue ? <Metadata facts={skillMetadata(row)} /> : (
          <Stored path={creating ? null : row.entry.sourcePath}
            usedIn={actions.usedIn && (creating || live) ? (
              <UsedIn name={creating ? name.trim() : row.entry.name} repositories={actions.usedIn.repositories}
                value={creating ? draftUsedIn ?? undefined : live?.usedIn}
                disabled={creating ? saving : busy || !actions.usedIn.onChange}
                onChange={creating ? setDraftUsedIn : (next) => actions.usedIn?.onChange?.(next)} />
            ) : undefined} />
        )}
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

/** A built-in, repository or another tool's skill: read-only, with a lock
 * pill naming its source (Cust-Skills-More #1, #2). Built-in and repository
 * skills keep their Use switch (D13); a repository skill opens in its
 * editor; another tool's skill can be copied into this library. */
export function ReadOnlySkillDrawerContent({ row, busy, copyBlocked, onCopy, use, onOpen }: {
  row: SkillRow;
  busy: boolean;
  /** Why Copy to mine can't run, such as instructions too long to copy. */
  copyBlocked?: string | null;
  onCopy?: () => void;
  /** The Use switch, where Zeros can honour it (built-in and repository skills). */
  use?: { on: boolean; onChange: (on: boolean) => void };
  /** Opens the SKILL.md in its default app (a repository skill, native app only). */
  onOpen?: () => void;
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
        {row.group === "repo" ? (
          <MessageRow tone="neutral" flush
            actions={onOpen ? <Button variant="secondary" size="compact" onClick={onOpen}><ExternalLink aria-hidden="true" />Open</Button> : undefined}>
            Edit it in this repository’s .zeros/skills.
          </MessageRow>
        ) : null}
        {use ? (
          <SettingsList>
            <SettingsRow label="Use this skill" hint="Agents load it in new chats">
              <Switch aria-label={`Use ${row.entry.name}`} checked={use.on} disabled={busy} onCheckedChange={use.onChange} />
            </SettingsRow>
          </SettingsList>
        ) : null}
        <Field label="When to use it">
          <Input value={row.entry.description} readOnly className="text-fg2" />
        </Field>
        {row.entry.body ? (
          <Field label="Instructions" hint="Read-only">
            <Textarea value={row.entry.body} readOnly rows={14} className="text-fg2 text-xs leading-4.5" />
          </Field>
        ) : null}
        <Metadata facts={skillMetadata(row)} />
      </SideDrawerBody>
    </>
  );
}
