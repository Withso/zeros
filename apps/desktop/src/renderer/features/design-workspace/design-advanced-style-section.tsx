import React, { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Minus, Plus } from "./design-icons";

import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import { cn } from "../../shared/ui/cn";
import { Input } from "../../shared/ui/primitives";
import { designInputResetsOnAltBackspace, useDesignFieldOverlays } from "./design-field-overlays";
import { useDesignFieldOrigin } from "./design-field-origins";
import { designCssPropertySuggestions } from "./design-computed-css";
import { DesignCardContext, InspectorIconButton, InspectorSection } from "./design-inspector-kit";
import { DesignPanelGroup } from "./design-style-panel";
import type { DesignLayoutFieldOptions } from "./design-layout-values";
import { DesignShowCodeContext } from "./design-show-code";
import {
  designAdvancedDeclarationSupport,
  designAdvancedPropertyName,
  designAdvancedStyleRows,
  type DesignAdvancedStyleRow,
} from "./design-style-advanced";
import {
  DesignStyleOriginLabelContext,
  type DesignStyleOriginLabel,
} from "./design-style-provenance";

interface DesignAdvancedStyleSectionProps {
  details: DesignRuntimeNodeDetails;
  renderField: (
    label: string,
    property: string,
    value: string,
    options?: DesignLayoutFieldOptions,
  ) => React.ReactNode;
  onCommit: (styles: Record<string, string | null>, label: string) => void;
  disabled?: boolean;
}

function provenanceTitle(
  row: DesignAdvancedStyleRow,
  label: DesignStyleOriginLabel | null,
): string | undefined {
  if (!row.authored) return undefined;
  const where = [row.authored.selector, label?.(row.authored)].filter(Boolean).join(" in ");
  return `${row.property}: ${row.value}${where ? ` — from ${where}` : ""}`;
}

/** One declaration as written. Its own control shows what it comes to, or
 * can't show it at all, so here it takes any value the browser accepts. */
function WrittenStyleField({ property, value, disabled, onCommit }: {
  property: string;
  value: string;
  disabled: boolean;
  onCommit: (value: string | null) => void;
}) {
  const calm = useContext(DesignCardContext) !== false;
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const overlays = useDesignFieldOverlays();
  const { hidden } = useDesignFieldOrigin(property);
  const skipRef = useRef(false);
  const next = draft.trim();
  const accepted = !next || designAdvancedDeclarationSupport(property, next).value;
  const settle = () => {
    if (skipRef.current) skipRef.current = false;
    else if (!accepted || next === value) setDraft(value);
    else onCommit(next || null);
  };
  return (
    <div className={cn("flex items-center gap-2", calm && "h-7 pl-2")} data-design-filter-out={hidden ? "" : undefined}>
      <span className="text-fg2 min-w-0 flex-1 truncate text-xs">{property}</span>
      <div className="zd-field min-w-0 flex-1" data-design-style-property={property} data-design-field-label={property}>
        <Input
          aria-label={property}
          aria-invalid={!accepted}
          value={draft}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          className="h-full px-2"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={settle}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              settle();
            } else if (event.key === "Backspace" && event.altKey && !event.metaKey && !event.ctrlKey && designInputResetsOnAltBackspace(event.currentTarget)) {
              event.preventDefault();
              skipRef.current = true;
              setDraft(value);
              const input = event.currentTarget;
              input.blur();
              overlays.resetField(input);
            } else if (event.key === "Escape" && draft !== value) {
              event.preventDefault();
              event.stopPropagation();
              setDraft(value);
            }
          }}
        />
      </div>
    </div>
  );
}

/** More styles: the authored declarations no Style control above covers, so
 * CSS an agent or a stylesheet writes stays visible and editable, and any
 * property can be added by name. Classes belong to the markup and are not
 * listed here. */
export function DesignAdvancedStyleSection({
  details,
  renderField,
  onCommit,
  disabled = false,
}: DesignAdvancedStyleSectionProps) {
  const complete = useContext(DesignShowCodeContext) !== null;
  const calm = useContext(DesignCardContext) !== false;
  const rows = useMemo(() => designAdvancedStyleRows(details, complete), [complete, details]);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const nameRef = useRef<HTMLInputElement | null>(null);
  const suggestionsId = useId();
  const suggestions = useMemo(
    () => (adding ? designCssPropertySuggestions() : []),
    [adding],
  );
  const originLabel = useContext(DesignStyleOriginLabelContext);
  const property = designAdvancedPropertyName(name);
  const support = property
    ? designAdvancedDeclarationSupport(property, value)
    : { name: false, value: true };
  const ready = !!property && support.name && support.value && !!value.trim();

  const reset = () => {
    setAdding(false);
    setName("");
    setValue("");
  };
  const add = () => {
    if (!ready || !property) return;
    onCommit({ [property]: value.trim() }, property);
    reset();
  };

  const startAdding = () => {
    setAdding(true);
    window.requestAnimationFrame(() => nameRef.current?.focus());
  };

  const addButton = (
    <InspectorIconButton
      label="Add style"
      disabled={disabled}
      onClick={startAdding}
    >
      <Plus className="size-3" />
    </InspectorIconButton>
  );
  const content = (
    <>
      {rows.length > 0 && !calm ? (
        <p className="zd-section-note">
          Styles no control above covers, as an agent or the CSS wrote them.
        </p>
      ) : null}
      {rows.map((row) => (
        <div
          key={row.property}
          className={cn("flex items-center gap-0.5", calm && "pr-1")}
          data-design-advanced-property={row.property}
          title={provenanceTitle(row, originLabel)}
        >
          <div className="min-w-0 flex-1">
            {row.written ? (
              <WrittenStyleField property={row.property} value={row.value} disabled={disabled}
                onCommit={(value) => onCommit({ [row.property]: value }, row.property)} />
            ) : renderField(row.property, row.property, row.value, calm ? { compact: true, row: true } : undefined)}
          </div>
          {/* Removing an inline declaration lets the class value show again;
              a rule-owned value is changed in place by editing it. */}
          {row.authored?.origin === "inline" ? (
            <InspectorIconButton
              label={`Remove ${row.property}`}
              disabled={disabled}
              onClick={() => onCommit({ [row.property]: null }, row.property)}
            >
              <Minus />
            </InspectorIconButton>
          ) : null}
        </div>
      ))}
      {adding ? (
        <form
          className={cn("flex items-center gap-2", calm && "px-2 py-0.5")}
          data-design-advanced-add=""
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            reset();
          }}
        >
          {/* Filled inspector fields; an unsupported name or value draws the
              field's red edge through aria-invalid. */}
          <div className="zd-field min-w-0 flex-1">
            <Input
              ref={nameRef}
              aria-label="Property name"
              aria-invalid={Boolean(name) && !(property && support.name)}
              placeholder="property"
              list={suggestionsId}
              value={name}
              disabled={disabled}
              spellCheck={false}
              autoComplete="off"
              className="h-full px-2"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <datalist id={suggestionsId}>
            {suggestions.map((suggestion) => (
              <option key={suggestion} value={suggestion} />
            ))}
          </datalist>
          <div className="zd-field min-w-0 flex-1">
            <Input
              aria-label="Property value"
              aria-invalid={Boolean(property && support.name && !support.value)}
              placeholder="value"
              value={value}
              disabled={disabled}
              spellCheck={false}
              autoComplete="off"
              className="h-full px-2"
              onChange={(event) => setValue(event.target.value)}
            />
          </div>
          <InspectorIconButton
            type="submit"
            label="Add declaration"
            size="row"
            disabled={disabled || !ready}
          >
            <Plus className="size-3" />
          </InspectorIconButton>
        </form>
      ) : null}
    </>
  );
  return calm ? (
    <DesignPanelGroup title="More styles" data-design-advanced-section="" actions={addButton}>{content}</DesignPanelGroup>
  ) : (
    <InspectorSection title="More styles" data-design-advanced-section="" empty={rows.length === 0 && !adding} actions={addButton}>
      {content}
    </InspectorSection>
  );
}
