// ============================================
// COMPONENT: DesignSystemTokenTable
// PURPOSE: One token section of the Design system view as a card: a row per
//          token with its value per theme, edited in place (colour picker or
//          text), a usage note behind the note icon, delete on hover with
//          Undo, and Add for a new token, also per group. Every edit writes
//          tokens.json through the view's edit queue.
// USED IN: DesignSystemView
// ============================================

import React, { useEffect, useId, useRef, useState } from "react";
import { Plus, StickyNote, Trash2, X } from "./design-icons";

import { Button, IconButton, Input, Popover, PopoverContent, PopoverTrigger, Textarea, Tooltip } from "../../shared/ui/primitives";
import { cn } from "../../shared/ui/cn";
import { DesignColorPicker } from "./design-color-picker";
import { DesignColorSwatch } from "./design-color-swatch";
import { designSystemTokenNameProblem, type DesignSystemTokenEdit } from "./design-system-edit";
import { designSystemTokenValue, type DesignSystemToken, type DesignSystemTokenSection } from "./design-system-files";

/** Applies an edit; resolves to the message shown when it was refused. */
export type DesignSystemApplyEdit = (edit: DesignSystemTokenEdit) => Promise<string | null>;

const NAME_LIMIT = 22;

/** "radius-settings-group" → "radius-se…group": both ends stay readable. */
export function designSystemMiddleTruncate(name: string, limit = NAME_LIMIT): string {
  const points = Array.from(name);
  if (points.length <= limit) return name;
  const head = Math.ceil((limit - 1) / 2);
  return `${points.slice(0, head).join("")}…${points.slice(points.length - (limit - 1 - head)).join("")}`;
}

/** A value the view may paint: a colour with no image, URL or reference. */
export function designSystemSwatch(value: string | null): string | null {
  if (!value || /url\(|image|var\(|expression/i.test(value)) return null;
  return typeof CSS !== "undefined" && CSS.supports("color", value) ? value : null;
}

/** "4px" edits as 4 with a px unit; anything else edits as written. */
export function designSystemValueUnit(value: string | null): { amount: string; unit: string } | null {
  const match = value ? /^(-?\d*\.?\d+)(px|ms|rem|em|%)$/.exec(value.trim()) : null;
  return match ? { amount: match[1], unit: match[2] } : null;
}

export function DesignSystemTokenTable({
  section,
  editable,
  onEdit,
}: {
  section: DesignSystemTokenSection;
  editable: boolean;
  onEdit: DesignSystemApplyEdit;
}) {
  const themes = section.themes.length ? section.themes : [{ id: "default", name: "Value" }];
  const themed = section.themes.length > 0;
  const wide = section.kind === "value" && section.tokens.some((token) => Object.values(token.values).some((value) => value.length > 14));
  const [adding, setAdding] = useState<{ group: string | null } | null>(null);
  const groups = groupTokens(section.tokens);
  // The header's Add goes under the last ungrouped run, or at the end.
  const lastRun = (group: string | null) => groups.reduce((found, run, at) => (run.group === group ? at : found), -1);
  const addAt = adding ? lastRun(adding.group) : -1;

  const addRow = (group: string | null) => (
    <DesignSystemNewToken
      key={`new-${group ?? ""}`}
      onCancel={() => setAdding(null)}
      onAdd={async (name) => {
        const refused = await onEdit({ kind: "add", section: section.id, name, group });
        if (!refused) setAdding(null);
        return refused;
      }}
    />
  );

  return (
    <section
      aria-label={section.label}
      data-design-system-table={section.id}
      className="border-border1 bg-bg1 m-4 max-w-5xl overflow-hidden rounded-lg border"
    >
      <header className="border-border1 flex h-14 items-center gap-3 border-b px-4">
        <h2 className="text-fg1 m-0 min-w-0 flex-1 truncate text-base font-medium" data-design-system-title="">{section.label}</h2>
        <Button variant="secondary" disabled={!editable} data-design-system-add="" onClick={() => setAdding({ group: null })}>
          <Plus aria-hidden />Add
        </Button>
      </header>
      {section.note ? <p className="text-fg2 border-border1 m-0 border-b px-4 py-2.5 text-xs">{section.note}</p> : null}
      <div role="table" aria-label={section.label} className="overflow-x-auto">
        {/* Every row takes the widest row's width, so lines and group rows
            run the full width when more themes scroll sideways; names stay. */}
        <div className="w-max min-w-full">
        <div role="row" className="border-border1 text-fg3 flex h-8 min-w-max items-center gap-4 border-b px-4 text-3xxs">
          <span role="columnheader" className="bg-bg1 sticky left-0 z-2 -ml-4 w-40 shrink-0 self-stretch pl-4 leading-8">Name</span>
          {themes.map((theme) => (
            <span role="columnheader" key={theme.id} className={cn("shrink-0", wide ? "w-72" : "w-36")}>{themed ? theme.name : "Value"}</span>
          ))}
        </div>
        {groups.map(({ group, tokens }, groupIndex) => (
          <div role="rowgroup" key={`${groupIndex}:${group ?? ""}`} aria-label={group ?? undefined}>
            {group ? (
              <div role="row" className="border-border1 flex h-10 min-w-max items-center gap-2 border-b px-4" data-design-system-group={group}>
                <span role="rowheader" className="text-fg1 sticky left-4 max-w-80 min-w-0 truncate text-xs font-medium">{group}</span>
                <span aria-hidden className="flex-1" />
                <span role="cell" className="sticky right-4 flex">
                  <Tooltip label={`Add to ${group}`} side="left">
                    <IconButton label={`Add to ${group}`} size="compact" disabled={!editable} onClick={() => setAdding({ group })}>
                      <Plus aria-hidden />
                    </IconButton>
                  </Tooltip>
                </span>
              </div>
            ) : null}
            {tokens.map((token) => (
              <DesignSystemTokenRow
                key={token.name}
                token={token}
                section={section}
                themes={themes}
                themed={themed}
                wide={wide}
                editable={editable}
                onEdit={onEdit}
                onDelete={() => void onEdit({ kind: "delete", section: section.id, token: token.name })}
              />
            ))}
            {adding && addAt === groupIndex ? addRow(adding.group) : null}
          </div>
        ))}
        {adding && addAt < 0 ? addRow(adding.group) : null}
        </div>
      </div>
    </section>
  );
}

/** Tokens in file order, split where the group changes; a section with no
 * groups is one list. */
function groupTokens(tokens: readonly DesignSystemToken[]): { group: string | null; tokens: DesignSystemToken[] }[] {
  const groups: { group: string | null; tokens: DesignSystemToken[] }[] = [];
  for (const token of tokens) {
    const last = groups.at(-1);
    if (last && last.group === token.group) last.tokens.push(token);
    else groups.push({ group: token.group, tokens: [token] });
  }
  return groups.length ? groups : [{ group: null, tokens: [] }];
}

function DesignSystemTokenRow({
  token,
  section,
  themes,
  themed,
  wide,
  editable,
  onEdit,
  onDelete,
}: {
  token: DesignSystemToken;
  section: DesignSystemTokenSection;
  themes: readonly { id: string; name: string }[];
  themed: boolean;
  wide: boolean;
  editable: boolean;
  onEdit: DesignSystemApplyEdit;
  onDelete: () => void;
}) {
  const shown = designSystemMiddleTruncate(token.name);
  return (
    <div
      role="row"
      data-design-system-token={token.name}
      className="group/ds-token border-border1 hover:bg-bg1-hover flex h-10 min-w-max items-center gap-4 border-b px-4"
    >
      <span role="rowheader" className="text-fg1 bg-bg1 group-hover/ds-token:bg-bg1-hover sticky left-0 z-2 -ml-4 flex w-40 shrink-0 items-center self-stretch pl-4 font-mono text-3xxs">
        <span className="min-w-0 truncate">
          {shown === token.name ? token.name : (
            <Tooltip label={token.name} side="top"><span tabIndex={0} aria-label={token.name}>{shown}</span></Tooltip>
          )}
        </span>
      </span>
      {themes.map((theme, index) => {
        const { value, inheritedFrom } = designSystemTokenValue(token, themed ? theme.id : null, section.themes);
        return (
          <span role="cell" key={theme.id} className={cn("shrink-0", wide ? "w-72" : "w-36")}>
            <DesignSystemValueField
              label={themed ? `${token.name}, ${theme.name}` : token.name}
              color={section.kind === "color"}
              value={inheritedFrom ? null : value}
              shownValue={value}
              placeholder={inheritedFrom ? `Inherits ${inheritedFrom}` : ""}
              required={!themed || index === 0}
              editable={editable}
              onCommit={(next) => onEdit({ kind: "value", section: section.id, token: token.name, theme: themed ? theme.id : null, value: next })}
            />
          </span>
        );
      })}
      <span role="cell" className="flex min-w-4 flex-1 items-center justify-end gap-0.5">
      <DesignSystemUsageNote token={token} editable={editable} onSave={(usage) => onEdit({ kind: "usage", section: section.id, token: token.name, usage })} />
      <Tooltip label="Delete" side="top">
        <IconButton
          label={`Delete ${token.name}`}
          size="compact"
          disabled={!editable}
          className="opacity-0 group-focus-within/ds-token:opacity-100 group-hover/ds-token:opacity-100"
          onClick={onDelete}
        >
          <Trash2 aria-hidden />
        </IconButton>
      </Tooltip>
      </span>
    </div>
  );
}

/** A value in place: type and press Enter, or pick a colour. Escape puts the
 * written value back. An inherited theme shows "Inherits Dark" until typed. */
function DesignSystemValueField({
  label,
  color,
  value,
  shownValue,
  placeholder,
  required,
  editable,
  onCommit,
}: {
  label: string;
  color: boolean;
  /** The token's own value for this theme; null when it inherits. */
  value: string | null;
  /** What the theme resolves to, for the swatch. */
  shownValue: string | null;
  placeholder: string;
  required: boolean;
  editable: boolean;
  onCommit: (value: string) => Promise<string | null>;
}) {
  // An inheriting theme takes the unit of the value it shows.
  const unit = color ? null : designSystemValueUnit(value ?? shownValue);
  const written = value === null ? "" : unit ? designSystemValueUnit(value)?.amount ?? value : value;
  const [draft, setDraft] = useState(written);
  const [saving, setSaving] = useState(false);
  const focused = useRef(false);
  /** The draft when the field was focused: leaving an untouched field never
   * writes, even if the file changed meanwhile. */
  const focusDraft = useRef(written);
  useEffect(() => {
    if (!focused.current) setDraft(written);
  }, [written]);

  const commit = async (text: string) => {
    if (text === focusDraft.current) {
      setDraft(written);
      return;
    }
    const typed = text.trim();
    const next = unit && /^-?(\d+\.?\d*|\.\d+)$/.test(typed) ? `${typed}${unit.unit}` : typed;
    if (next === (value ?? "") || (!next && required)) {
      setDraft(written);
      return;
    }
    setSaving(true);
    const refused = await onCommit(next);
    setSaving(false);
    if (refused) setDraft(written);
  };

  return (
    <div className="relative flex items-center" data-design-system-value={label}>
      {color ? (
        <span className="absolute left-1 z-1 flex">
          <DesignColorPicker
            value={shownValue ?? "transparent"}
            label={label}
            side="bottom"
            align="start"
            tokenPicker={false}
            disabled={!editable}
            className="size-5"
            trigger={<DesignColorSwatch value={designSystemSwatch(shownValue) ?? "transparent"} className="size-3.5" />}
            onCommit={async (next) => {
              const refused = await onCommit(next);
              if (refused) throw new Error(refused);
            }}
          />
        </span>
      ) : null}
      <Input
        size="compact"
        mono
        aria-label={label}
        value={draft}
        placeholder={placeholder}
        disabled={!editable}
        aria-busy={saving || undefined}
        className={cn("bg-bg2 w-full border-transparent", color && "pl-7", unit && "pr-7", placeholder && "placeholder:text-fg3 placeholder:font-sans placeholder:text-xs")}
        onFocus={(event) => {
          focused.current = true;
          focusDraft.current = event.currentTarget.value;
        }}
        onBlur={(event) => {
          focused.current = false;
          void commit(event.currentTarget.value);
        }}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape" && draft !== written) {
            // Escape reverts the draft; the next one leaves the view.
            event.preventDefault();
            setDraft(written);
          }
        }}
      />
      {unit ? <span className="text-fg3 pointer-events-none absolute right-2 font-mono text-3xxs">{unit.unit}</span> : null}
    </div>
  );
}

function DesignSystemUsageNote({
  token,
  editable,
  onSave,
}: {
  token: DesignSystemToken;
  editable: boolean;
  onSave: (usage: string | null) => Promise<string | null>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(token.usage ?? "");
  const titleId = useId();
  const escaped = useRef(false);
  const has = Boolean(token.usage);
  const close = (save: boolean) => {
    setOpen(false);
    if (save && editable && draft.trim() !== (token.usage ?? "")) void onSave(draft.trim() || null);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setDraft(token.usage ?? "");
          setOpen(true);
        } else {
          // Escape discards the draft; clicking away keeps it.
          close(!escaped.current);
          escaped.current = false;
        }
      }}
    >
      <Tooltip label={has ? "Usage note" : "Add a usage note"} side="top" disabled={open}>
        <PopoverTrigger asChild>
          <IconButton
            label={has ? `Usage note for ${token.name}` : `Add a usage note to ${token.name}`}
            size="compact"
            data-design-system-note={has ? "set" : "empty"}
            className={cn(has ? "text-yellow-text" : "opacity-0 group-focus-within/ds-token:opacity-100 group-hover/ds-token:opacity-100", open && "opacity-100")}
          >
            <StickyNote aria-hidden />
          </IconButton>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        side="left"
        align="start"
        className="w-72 p-0"
        aria-labelledby={titleId}
        data-design-system-note-popover=""
        onEscapeKeyDown={() => { escaped.current = true; }}
      >
        <div className="flex h-9 items-center gap-2 pr-1 pl-3">
          <StickyNote className="text-fg3 size-3.5" aria-hidden />
          <span id={titleId} className="text-fg1 min-w-0 flex-1 truncate text-xs font-medium">Usage notes</span>
          {has ? (
            <IconButton label="Delete the note" size="compact" disabled={!editable} onClick={() => { setDraft(""); setOpen(false); void onSave(null); }}>
              <Trash2 aria-hidden />
            </IconButton>
          ) : null}
          <IconButton label="Close" size="compact" onClick={() => close(true)}><X aria-hidden /></IconButton>
        </div>
        <div className="px-3 pb-2">
          <Textarea
            aria-label={`Usage note for ${token.name}`}
            value={draft}
            readOnly={!editable}
            rows={3}
            placeholder="When to use it, in a sentence."
            className="text-xs"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                close(true);
              }
            }}
          />
        </div>
        <p className="text-fg3 border-border1 m-0 border-t px-3 py-2 text-3xxs">Agents read this before they build UI.</p>
      </PopoverContent>
    </Popover>
  );
}

function DesignSystemNewToken({ onAdd, onCancel }: { onAdd: (name: string) => Promise<string | null>; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async () => {
    const local = designSystemTokenNameProblem(name);
    if (local) return setProblem(local);
    setProblem(await onAdd(name.trim()));
  };
  return (
    <div role="row" className="border-border1 flex h-10 min-w-max items-center gap-4 border-b px-4" data-design-system-new="">
      <span role="cell" className="w-36 shrink-0">
        <Input
          size="compact"
          mono
          autoFocus
          aria-label="New token name"
          aria-invalid={problem ? true : undefined}
          placeholder="token-name"
          value={name}
          onChange={(event) => { setName(event.target.value); setProblem(null); }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void submit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
        />
      </span>
      <span role="cell" className={cn("min-w-0 flex-1 truncate text-3xxs", problem ? "text-red-text" : "text-fg3")} aria-live="polite">
        {problem ?? "Enter to add, with the last token's value to start from."}
      </span>
      <IconButton label="Cancel" size="compact" onClick={onCancel}><X aria-hidden /></IconButton>
    </div>
  );
}
