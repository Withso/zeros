// The skill drawers (Cust-Skills-Drawer, Cust-Skills-More). A Zeros skill:
// the book and name with ⋯ (Reload from disk, Show in Finder, Remove), When to
// use it and Instructions saved as you leave a field against the revision they
// were edited from, and where it is stored. Your skill's Name renames it as
// you leave the field. A change on disk keeps your edit and offers Reload
// (Cust-Skills-States #3). New skill: Name too, then Create skill. A
// SKILL.md with a problem opens on a card (Cust-Skills-More #3): an Error pill
// and why for one agents skip, or the front matter to fix, with Open file and
// Edit here, whose whole text saves well-formed. Built-in and other tools'
// skills open read-only with a lock pill naming the source; other tools'
// skills can be copied into this library.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Book, CircleAlert, Ellipsis, ExternalLink, Lock, RefreshCw, TriangleAlert } from "lucide-react";
import { zerosSkillSchema, type ExtensionEntry, type ZerosSkillInput } from "@zeros/protocol/agent-extensions";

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
import { frontMatter, homeRelative, skillDraftError, skillMetadata, type SkillFact, type SkillField, type SkillRow } from "./skills-view-model";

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
   * saved skill, or null when the save failed (the caller reports why). A new
   * skill also says whether agents use it (`enabled`). */
  onSave: (input: ZerosSkillInput, expectedRevision: string | null, enabled?: boolean) => Promise<ExtensionEntry | null>;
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
        ? await actions.onSave(draft, null, useOn)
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
            {notice === "changed" ? (
              // Cust-Skills-States #3: your edit stays until Reload takes the file's.
              <MessageRow tone={conflict ? "warning" : "neutral"} role="status" flush
                actions={conflict && live ? (
                  <Button variant="ghost" size="compact" disabled={saving} onClick={() => { adopt(live); setNotice(null); }}>
                    <RefreshCw aria-hidden="true" />Reload
                  </Button>
                ) : undefined}>
                {!live ? "Removed on disk" : conflict ? "This file changed on disk. Your edit is kept." : "Changed on disk"}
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

        {!creating && issue ? <Metadata facts={skillMetadata(row)} /> : <Stored path={creating ? null : row.entry.sourcePath} />}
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
 * source (Cust-Skills-More #1, #2). A built-in shows its Use switch on, as
 * Zeros ships it; another tool's skill can be copied into this library. */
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
        {row.group === "builtin" ? (
          // Zeros delivers its built-ins itself; the engine has no switch for them yet.
          <SettingsList>
            <SettingsRow label="Use this skill" hint="Agents load it in new chats">
              <Switch aria-label={`Use ${row.entry.name}`} checked disabled />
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
