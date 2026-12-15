// The skill drawers. A Zeros skill: When to use it and Instructions (saved
// with its revision), Reload (re-read; "Changed on disk" when the file moved),
// Remove with an inline confirm, and Metadata last. New skill: the same
// fields plus Name, fixed once created. A SKILL.md with unclosed front matter
// opens with its warning and its whole text in Instructions, so saving
// rewrites it well-formed; one that can't be read shows why.
// Built-in and other tools' skills open read-only with a lock pill naming the
// source; other tools' skills can be copied into this library.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Lock } from "lucide-react";
import type { ExtensionEntry, ZerosSkillInput } from "@zeros/protocol/agent-extensions";

import { cn } from "../../../shared/ui/cn";
import { Input, Textarea } from "../../../shared/ui";
import { Badge } from "../../../shared/ui/primitives/badge";
import { Button } from "../../../shared/ui/primitives/button";
import { Field } from "../../../shared/ui/primitives/field";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { skillDraftError, skillMetadata, type SkillField, type SkillRow } from "./skills-view-model";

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
  const [reloading, setReloading] = useState(false);
  const [notice, setNotice] = useState<"changed" | "current" | null>(null);
  const [confirming, setConfirming] = useState(false);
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
  // edits stay, and saving would be refused until the person picks one.
  const liveRevision = live?.revision ?? null;
  const moved = !creating && !!base && (live === null || liveRevision !== (base.revision ?? null));
  useEffect(() => {
    if (!moved) return;
    setNotice("changed");
    if (!dirty && live) adopt(live);
  }, [moved, liveRevision]); // eslint-disable-line react-hooks/exhaustive-deps

  const issue = live?.status === "invalid"
    ? live.statusDetail ?? "This SKILL.md can’t be read."
    : live?.warning ?? null;
  const repairable = creating || base?.revision !== undefined;
  const title = creating ? "New skill" : row.entry.name;

  const save = async () => {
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
      const saved = await actions.onSave(draft, creating ? null : base?.revision ?? null);
      // The saved file is the form's new base, so its revision is not a move.
      if (saved && !creating) { adopt(saved); setNotice(null); }
    } finally {
      setSaving(false);
    }
  };
  const reload = async () => {
    setReloading(true);
    try {
      const current = await actions.onReload();
      if (current === undefined) return;
      const changed = (current?.revision ?? null) !== (base?.revision ?? null);
      setNotice(changed ? "changed" : "current");
    } finally {
      setReloading(false);
    }
  };
  const errorFor = (field: SkillField) => fieldError?.field === field ? fieldError.message : undefined;

  const fields = repairable ? (
    <>
      {creating ? (
        <Field label="Name" hint="Fixed once created." error={errorFor("name")}>
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="review-changes"
            maxLength={64} spellCheck={false} disabled={saving} />
        </Field>
      ) : null}
      <Field label="When to use it" error={errorFor("description")}>
        <Input value={description} onChange={(event) => setDescription(event.target.value)}
          placeholder="Review changes for correctness and missing tests" maxLength={1000} disabled={saving} />
      </Field>
      <Field label="Instructions" error={errorFor("body")}>
        <Textarea value={body} onChange={(event) => setBody(event.target.value)} rows={14} maxLength={65536}
          className="font-mono text-3xxs leading-4" disabled={saving} />
      </Field>
      {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
    </>
  ) : null;

  return (
    <>
      <SideDrawerHeader title={title} />
      <SideDrawerBody>
        <FocusTitleIfLost />
        {creating ? (
          <p className="text-fg3 m-0 text-3xxs leading-4">
            {repositoryName ? `For ${repositoryName} on this computer.` : "For all your repositories on this computer."}
          </p>
        ) : (
          <section aria-label="Status" className="flex flex-col gap-2">
            {issue ? <MessageRow tone="warning" role="status" flush>{issue}</MessageRow> : null}
            {notice === "changed" ? (
              <MessageRow tone={dirty ? "warning" : "neutral"} role="status" flush
                actions={dirty && live ? <Button variant="ghost" size="compact" onClick={() => { adopt(live); setNotice("changed"); }}>Use disk version</Button> : undefined}>
                {live ? "Changed on disk" : "Removed on disk"}
              </MessageRow>
            ) : notice === "current" ? (
              <p className="text-fg3 m-0 text-3xxs leading-4" role="status">Up to date</p>
            ) : null}
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="compact" loading={reloading} disabled={busy || saving} onClick={() => void reload()}>Reload</Button>
              {actions.onShowFile && live ? (
                <Button variant="ghost" size="compact" onClick={() => actions.onShowFile?.(live)}>Show in Finder</Button>
              ) : null}
            </div>
          </section>
        )}

        {creating ? fields : repairable ? (
          <section aria-label="Skill" className="flex flex-col gap-4">
            {fields}
            {dirty ? (
              <div className="flex items-center justify-end gap-2">
                <Button variant="ghost" disabled={saving} onClick={() => { if (base) adopt(base); }}>Discard</Button>
                <Button variant="primary" loading={saving} disabled={busy} onClick={() => void save()}>Save changes</Button>
              </div>
            ) : null}
          </section>
        ) : null}

        {!creating && live && live.revision ? (
          <Section title="Remove">
            {confirming ? (
              <div className="flex items-center justify-between gap-4">
                <p className="text-fg2 m-0 text-xs leading-4.5">Remove this skill?</p>
                <div className="flex shrink-0 items-center gap-2">
                  <Button variant="ghost" size="compact" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
                  <Button variant="destructive-secondary" size="compact" loading={busy}
                    onClick={() => { void actions.onRemove(live).then((removed) => { if (!removed) setConfirming(false); }); }}>Remove</Button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-4">
                <p className="text-fg3 m-0 text-3xxs leading-4">Agents stop using it in new chats.</p>
                <Button variant="destructive-secondary" size="compact" disabled={busy || saving} onClick={() => setConfirming(true)}>Remove</Button>
              </div>
            )}
          </Section>
        ) : null}

        {row ? <Metadata row={row} /> : null}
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
 * source. Another tool's skill can be copied into this library. */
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
        title={row.entry.name}
        actions={<Badge variant="neutral" data-skill-source=""><Lock aria-hidden="true" />{row.group === "builtin" ? "Built into Zeros" : row.tool}</Badge>}
      />
      <SideDrawerBody>
        <FocusTitleIfLost />
        {row.entry.description ? <p className="text-fg2 m-0 text-xs leading-4.5">{row.entry.description}</p> : null}
        {onCopy ? (
          <Section title="Read-only">
            <div className="flex items-center justify-between gap-4">
              <p className="text-fg3 m-0 min-w-0 text-3xxs leading-4">{copyBlocked ?? "Copy it to edit your own version."}</p>
              <Button variant="secondary" size="compact" disabled={busy || !!copyBlocked} onClick={onCopy}>Copy to mine</Button>
            </div>
          </Section>
        ) : null}
        {row.entry.body ? (
          <Field label="Instructions">
            <Textarea value={row.entry.body} readOnly rows={14} className="font-mono text-3xxs leading-4" />
          </Field>
        ) : null}
        <Metadata row={row} />
      </SideDrawerBody>
    </>
  );
}
