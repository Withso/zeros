// ============================================
// MODULE: Addable inspector sections
// PURPOSE: Most empty Style sections are one row with a plus. Typography on
//          a layer that is not text, and Transform, draw nothing while
//          unused; the Add property menu lists them and, when chosen,
//          reveals one and runs that section's own add action. The style
//          card lists what its rows leave out the same way, behind the plus
//          in its head.
// USED IN: DesignStyleEditor (provider and menu), InspectorSection, and the
//          style card's rows and head
// ============================================

import React from "react";
import { Plus } from "./design-icons";

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  Tooltip,
} from "../../shared/ui/primitives";

export type DesignAddableSectionId =
  "typography" | "transform" | "fill" | "background" | "radius" | "stroke" | "shadow" | "blur" | "opacity";

/** The menu lists hidden sections in the inspector's own order. */
const ORDER: readonly DesignAddableSectionId[] = [
  "typography", "transform", "fill", "background", "radius", "stroke", "shadow", "blur", "opacity",
];

export interface DesignAddableSection {
  id: DesignAddableSectionId;
  /** Runs the section's own add: commit a default, open its editor, … */
  onAdd?: () => void;
  /** Adding writes a value, so it is offered again once that value is gone.
   * Without it the section only shows, for as long as the selection stays. */
  written?: boolean;
  /** In the style card, the property whose field takes the next key. */
  field?: string;
}

interface HiddenSection extends Pick<DesignAddableSection, "id" | "written" | "field"> {
  title: string;
  add: () => void;
}

interface Registry {
  revealed: ReadonlySet<DesignAddableSectionId>;
  register: (section: HiddenSection) => () => void;
}

const RegistryContext = React.createContext<Registry | null>(null);

class HiddenSections {
  private sections = new Map<DesignAddableSectionId, HiddenSection>();
  private listeners = new Set<() => void>();
  private snapshot: readonly HiddenSection[] = [];

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  register = (section: HiddenSection) => {
    this.sections.set(section.id, section);
    this.publish();
    return () => {
      if (this.sections.get(section.id) !== section) return;
      this.sections.delete(section.id);
      this.publish();
    };
  };

  private publish() {
    this.snapshot = ORDER.flatMap((id) => {
      const section = this.sections.get(id);
      return section ? [section] : [];
    });
    for (const listener of this.listeners) listener();
  }
}

interface ProviderValue {
  hidden: HiddenSections;
  reveal: (section: HiddenSection, added?: () => void) => void;
}

const MenuContext = React.createContext<ProviderValue | null>(null);

/** Owns which empty sections are hidden or revealed for one selection; a new
 * `selectionKey` hides again whatever the last selection revealed. */
export function DesignAddableSections({
  selectionKey,
  children,
  active = true,
}: {
  selectionKey: string;
  children: React.ReactNode;
  active?: boolean;
}) {
  const [hidden] = React.useState(() => new HiddenSections());
  const [revealed, setRevealed] = React.useState<{
    key: string;
    ids: ReadonlySet<DesignAddableSectionId>;
  }>({ key: selectionKey, ids: new Set() });
  const ids = revealed.key === selectionKey ? revealed.ids : EMPTY;
  const registry = React.useMemo<Registry>(
    () => ({ revealed: ids, register: hidden.register }),
    [ids, hidden],
  );
  const menu = React.useMemo<ProviderValue>(
    () => ({
      hidden,
      reveal: (section, added) => {
        if (!section.written) setRevealed((current) => ({
          key: selectionKey,
          ids: new Set([
            ...(current.key === selectionKey ? current.ids : []),
            section.id,
          ]),
        }));
        // After the menu has closed and returned focus, so an editor the add
        // opens (Transform's popover, Typography's fields) keeps it.
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => {
            section.add();
            added?.();
          }),
        );
      },
    }),
    [hidden, selectionKey],
  );
  return (
    <RegistryContext.Provider value={active ? registry : null}>
      <MenuContext.Provider value={active ? menu : null}>{children}</MenuContext.Provider>
    </RegistryContext.Provider>
  );
}

const EMPTY: ReadonlySet<DesignAddableSectionId> = new Set();

/** True when `InspectorSection` should draw nothing: the section is empty,
 * addable, inside a provider and not revealed. While hidden it is listed in
 * the Add property menu under `title`. */
export function useDesignSectionHidden(
  addable: DesignAddableSection | undefined,
  empty: boolean,
  title: string,
): boolean {
  const registry = React.useContext(RegistryContext);
  const hidden =
    !!registry && !!addable && empty && !registry.revealed.has(addable.id);
  const onAdd = React.useRef(addable?.onAdd);
  onAdd.current = addable?.onAdd;
  const { id, written, field } = addable ?? {};
  React.useLayoutEffect(() => {
    if (!hidden || !registry || !id) return;
    return registry.register({ id, title, written, field, add: () => onAdd.current?.() });
  }, [hidden, registry, id, title, written, field]);
  return hidden;
}

/** How long a saved paint may take to read back. */
const READ_BACK_MS = 600;

/** An added paint is a row at once, as in Figma, while its save lands. One
 * undone on the way never reads back, so its row goes on its own. */
export function useDesignAddedRow<Kind extends string>(
  owner: string,
  present: readonly Kind[],
): [Kind | null, (kind: Kind, save: Promise<unknown>) => void] {
  const [added, setAdded] = React.useState<{ owner: string; kind: Kind } | null>(null);
  const pending = added?.owner === owner && !present.includes(added.kind) ? added.kind : null;
  React.useEffect(() => {
    if (added && !pending) setAdded(null);
  }, [added, pending]);
  return [pending, (kind, save) => {
    const row = { owner, kind };
    setAdded(row);
    const settle = () => setAdded((current) => (current === row ? null : current));
    save.then(() => window.setTimeout(settle, READ_BACK_MS), settle);
  }];
}

function useHiddenSections(): { menu: ProviderValue | null; sections: readonly HiddenSection[] } {
  const menu = React.useContext(MenuContext);
  const sections = React.useSyncExternalStore(
    menu?.hidden.subscribe ?? noopSubscribe,
    menu?.hidden.getSnapshot ?? emptySnapshot,
    menu?.hidden.getSnapshot ?? emptySnapshot,
  );
  return { menu, sections };
}

/** The one row that adds a hidden section; absent when none is hidden. */
export function DesignAddPropertyRow({ disabled }: { disabled?: boolean }) {
  const { menu, sections } = useHiddenSections();
  if (!menu || sections.length === 0) return null;
  return (
    <section className="zd-section" data-design-add-property="">
      <div className="zd-add-property-row">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="compact"
              disabled={disabled}
              className="text-fg2 hover:text-fg1 data-[state=open]:text-fg1"
            >
              <Plus aria-hidden="true" />
              Add property
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" data-design-popover="">
            {sections.map((section) => (
              <DropdownMenuItem
                key={section.id}
                data-design-add-section={section.id}
                onSelect={() => menu.reveal(section)}
              >
                {section.title}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </section>
  );
}

/** Fields rest while an earlier save lands, so this waits a moment for the new
 * one, unless the person has gone on to something else. */
function focusAddedField(card: Element, property: string, plus: Element | null) {
  const until = performance.now() + 1_000;
  const focus = () => {
    const at = document.activeElement;
    if (!card.isConnected || performance.now() > until || (at && at !== plus && at !== document.body)) return;
    const input = card.querySelector<HTMLInputElement>(`[data-design-style-property="${property}"] input:enabled`);
    if (input) input.focus();
    else window.requestAnimationFrame(focus);
  };
  window.requestAnimationFrame(focus);
}

/** The plus in the style card's head: what this layer could have and doesn't.
 * A chosen row takes its place at once, its number ready to type over. */
export function DesignCardAdd({ disabled }: { disabled?: boolean }) {
  const { menu, sections } = useHiddenSections();
  const trigger = React.useRef<HTMLButtonElement>(null);
  if (!menu || sections.length === 0) return null;
  const show = (section: HiddenSection) => {
    // The plus goes with the last thing it offers.
    const plus = trigger.current, card = plus?.closest("[data-design-inspector]");
    menu.reveal(section, () => {
      if (card && section.field) focusAddedField(card, section.field, plus);
    });
  };
  return (
    <DropdownMenu>
      <Tooltip label="Add">
        <DropdownMenuTrigger asChild>
          <IconButton ref={trigger} label="Add" disabled={disabled} data-design-card-add="">
            <Plus />
          </IconButton>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" data-design-popover="">
        {sections.map((section) => (
          <DropdownMenuItem key={section.id} data-design-add-section={section.id} onSelect={() => show(section)}>
            {section.title}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const noopSubscribe = () => () => {};
const NO_SECTIONS: readonly HiddenSection[] = [];
const emptySnapshot = () => NO_SECTIONS;
