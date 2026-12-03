---
name: zeros-ui
description: "Zeros design system for renderer UI: use when building or changing UI under apps/desktop/src/renderer or styles/, or designing Zeros screens in Zeros - Design/ — components, tokens, colors, spacing, typography, contrast, and the checks that gate them."
---

<!-- GENERATED from agents/skills/zeros-ui.md by scripts/design-system/build-design-docs.mjs. Edit the agent brief there, then run `pnpm design:docs`. -->

## Agent brief: UI work in Zeros

Use the current shared primitives, token sources, and the checked-in frames in
`Zeros - Design/` to verify the existing behavior before changing it.

1. **Follow the existing direction.** Use one title and at most one line of
   description, in sentence case. Keep labels and routine status copy short;
   explain only what changes a choice or next step, and put secondary detail
   behind progressive disclosure. Keep actionable errors and sign-in/recovery
   steps explicit; avoid loading copy that flashes and disappears. For
   data-dense surfaces, use a compact labeled graph only when it clarifies a
   meaningful trend; retain current values, units, time range, and a text
   equivalent. Group rows in cards without nesting boxes;
   use one banner, message row or empty state per surface; when adjacent panes
   would repeat a shared loading status or empty state, show it once at its
   owning surface. Keep row heights consistent, use color only for meaning, and
   show keyboard focus on keyboard input.
2. **Compose, don't restyle.** Use the shared primitives in
   `apps/desktop/src/renderer/shared/ui/primitives/` (Button, IconButton,
   SplitButton, Toolbar, Field, Input, Textarea, Select, Checkbox, RadioGroup,
   Switch, Slider, Tabs, DropdownMenu, ContextMenu, Command, Popover, Dialog,
   Tooltip, Kbd, Badge, Pill, PanelHeader, ListRow, …), the layout blocks
   in `shared/ui/layout/` (`Inline`, `Stack`, `Surface`) and `WorkbenchTabFrame`
   for every tab body. Missing a variant? Extend the primitive in `shared/ui/`
   with a test; never hand-build a `<button>`, `<input>`, `<select>` or
   `<textarea>` in feature code, and never restyle a primitive from a caller.
3. **Tokens only.** Color comes from token utilities (`bg-bg1`, `text-fg2`,
   `border-border1`, `text-red-text`, …). No hex/rgb/hsl, no Tailwind palette
   colors (they do not compile), no arbitrary values such as `text-[14px]`,
   `z-[1000]` or `rounded-[18px]`. Token values live in
   `styles/tokens/*.tokens.json`; the CSS token blocks are generated. Each
   status family (red, green, yellow, violet, and the accent blue) has four
   roles: `-text` for words and icons on any plain surface, `-bg` for a tinted
   container, `-on-bg` for text inside it, `-solid` for a fill with white
   text. A status word on a plain surface is never the `-on-bg` tint. Retired
   names (`muted-fg`, `sidebar-bg`, `bg2-highlight`, `*-primary`, `blue-*`, …)
   fail `check:ui` with their replacement.
4. **Surfaces decide hovers.** The ladder is `bg1`, `bg1-raised` (composer,
   cards, settings groups; never floats), `bg2`, `selected-bg`, then `bg3`
   for anything floating; the app sidebar is `nav-bg`. On `bg-bg1` hover with
   `hover:bg-bg1-hover`, on `bg-bg1-raised` with `hover:bg-bg1-raised-hover`,
   on `bg-bg2` with `hover:bg-bg2-hover`, in the sidebar with
   `hover:bg-nav-bg-hover`; inside a `Surface`, `hover:bg-(--surface-hover)`.
   Floating surfaces (menus, popovers, tooltips, hover cards, toasts) are
   `bg-bg3` + `border-border2`, 12px corners, the dropdown shadow, a 4px inset
   and 28px rows with 8px corners; only they use `bg-bg3`. A picker docked on
   the composer paints the same `bg3`. A tool group that floats over content
   (message actions, selection popovers, the code-block copy) is
   `Toolbar size="inline"`: 24px, 12px text, 14px icons. Pills take their
   fill from the ground (`--pill-*`, `PILL_GROUND`). Navigation
   selection (sidebar, trees, layers) is `bg-selected-bg` with `text-fg1`, a
   step above hover. A pressed toggle, the active tab or segment, and a chosen
   chip or option fill with `bg-selected-bg`; no selected, pressed, active or
   current state adds a border, ring, outline or shadow.
5. **Text tiers:** three, a visible step apart: `text-fg1` emphasis/selected,
   `text-fg2` default, `text-fg3` metadata, hints, times and placeholders
   (AA on every resting surface; a hovered or selected row lifts it to
   `text-fg2`). Never fake a tier with opacity (`text-fg2/60`). On a tinted
   `bg-<family>-bg`, text is `text-<family>-on-bg`.
6. **Scales:** text `text-3xxs` 12 · `text-xs` 13/18 · `text-sm` 14/20 for
   chrome, `text-reading` 14/22 for the chat's reading text; 10 and 11px
   (`text-xxs`, `text-2xxs`) only for counts, badges, Kbd and canvas chips.
   Dialog, popover and window titles are 14 semibold. Controls are 28
   standard, 24 compact or 20 inline, with 14, 12 and 12px glyphs; never mix
   heights in one row. Panel headers are 40 in every column. Radius
   `rounded-sm` 4 · `rounded-md` 6 · `rounded-lg` 8 (menu rows, toolbar
   tools) · `rounded-xl` 12 (floating surfaces, toolbars, dialogs, groups) ·
   `rounded-2xl` 18 (the composer family). Durations `duration-fast` 120
   (colour), `duration-base` 150 (overlays, slides, dialogs), `duration-slow`
   200; never a literal. Spacing steps 0–12 (half steps belong inside
   controls). Global layers `z-panel` · `z-chrome` · `z-dropdown` · `z-modal` ·
   `z-toast`; only `z-0`…`z-2` locally. Give intentional actions immediate,
   restrained feedback through their existing state. Motion is brief,
   low-amplitude, interruptible, and tied to a meaningful state change; prefer
   transform/opacity, honor reduced motion, and never animate layout or delay
   an action for effect. Avoid adding motion to frequent or keyboard-driven
   actions unless it communicates a necessary state change.
7. **States are the primitive's.** Hover, open, pressed (`aria-pressed`),
   keyboard focus (a 1px `accent` edge; fields show it only on keyboard
   focus, except Design inspector property fields, which show it while
   editing, as Figma does), disabled (50%; `aria-disabled` keeps the reason tooltip)
   and loading (`loading` on Button and SplitButton). Filled buttons hover at
   90% opacity. Use shared run/activity feedback for active work. A genuine
   cold content read with no usable same-key snapshot may use a quiet, static
   `SkeletonLine` with a shared, borderless `bg-fg1/5` fill and no shimmer,
   sized to final geometry. Loading shells replacing bordered cards preserve
   border width with a transparent border.
   Reserve media and async-content space, match fallback-font metrics, and use
   tabular numerals for changing values. For layout shifts, follow the linked
   Fix Layout Shift reference: inspect slow, cache-disabled loads at desktop and
   mobile widths, exercise primary flows, and record moved elements. Fix causes
   with reserved geometry and content-sized skeletons, then compare before and
   after. Use the reference, not its external installer. Expose the busy region
   accessibly and hide decorative skeleton shapes from assistive technology.
   During revalidation retain confirmed same-key data;
   do not skeletonize empty, error, or auth states. Keep actionable errors and
   sign-in/recovery steps explicit, and never use a loader to hide a waterfall.
   The Island Z weave is for app startup only. One choice in a menu is a
   check at the row's end, several a left check column; destructive rows are
   red and last; shortcuts are Kbd chips (or a Tooltip's `shortcut`), whose
   symbols are the Phosphor key glyphs.
8. **Never** use `dark:` variants, `transition-all`, stock shadows such as
   `shadow-lg`, or a color as the only signal. Don't build class names at
   runtime (`text-${tone}`): map states to complete class strings. Persistent
   workbench failures use `WorkbenchTabFrame`'s one 32px banner; action
   outcomes use toasts; cloud lifecycle and connection messages never enter
   the banner.
9. **Verify:** run `pnpm check:ui` (compiles every class, enforces the policy
   ratchet) plus `pnpm typecheck`, `pnpm lint`, and the nearby tests. Fix
   findings; never raise `styles/policy/ui-debt.json`, add a `check:ui ignore`
   comment, or loosen `styles/policy/contrast-contract.json` to get green.
   Token or contract changes: run `pnpm design:docs`. Interaction, overlay,
   focus or popover work also runs `pnpm test:ui-smoke` and `pnpm build:ui`.
   For state, navigation, tabs, or lists, verify exact-key reuse and inert hidden surfaces
   from the current implementation and tests. Check both themes.
10. **Local and cloud.** Verify the affected owners and placements with the
    zeros-workspaces skill. If a visual decision changes, update its owning
    primitive or token and add a check; do not duplicate the decision in prose.
11. **Measure Local transcript work.** Use a schema-valid large synthetic
    fixture; separately measure cold launch, first usable view, restart reopen,
    warm open, and peak/settled memory. Check cache/retention bounds and
    hydration. Never use private transcripts. Screenshots or skeletons prove
    neither speed nor memory; without a runner, report unverified rather than
    inventing thresholds or timing assertions.

## Layout recipes

Use these as starting compositions, not new components. Snippets omit imports,
state and data. Shared layout blocks live in
`apps/desktop/src/renderer/shared/ui/layout/`; controls live in
`apps/desktop/src/renderer/shared/ui/primitives/`. `SettingsGroup` and
`SettingsRow` are settings-only helpers from
`apps/desktop/src/renderer/features/settings/settings-ui.tsx`. Use
`WorkbenchTabFrame` for every workbench tab body; `Tabs` is for tabs inside a
surface.

### Panel or pane

```tsx
<Surface kind="canvas" as="section" className="flex min-h-0 flex-col">
  <PanelHeader size="panel">
    <PanelHeaderTitle>Files</PanelHeaderTitle>
    <PanelHeaderActions>
      <IconButton label="Refresh">
        <RefreshCw />
      </IconButton>
    </PanelHeaderActions>
  </PanelHeader>
  <Stack className="min-h-0 flex-1">…</Stack>
</Surface>
```

### List and row

```tsx
<Stack gap={0.5}>
  <ListRow variant="panel" size="md" aria-pressed={selected} onClick={onSelect}>
    <Inline gap={2} align="center" className="min-w-0">
      …
    </Inline>
  </ListRow>
</Stack>
```

Use `ListRowGroup` when one row contains a disclosure and separate link targets.

### Settings row

```tsx
<SettingsGroup title="Preferences">
  <SettingsRow label="Keep awake" htmlFor="keep-awake" hint="While tasks run">
    <Switch id="keep-awake" checked={enabled} onCheckedChange={setEnabled} />
  </SettingsRow>
</SettingsGroup>
```

### Toolbar

```tsx
<Toolbar aria-label="Workspace actions">
  <IconButton label="Add">
    <Plus />
  </IconButton>
  <ToolbarSeparator />
  <ToolbarText>3 items</ToolbarText>
</Toolbar>
```

### Inspector

```tsx
<Surface
  kind="raised"
  as="section"
  aria-label="Selection details"
  className="flex min-h-0 flex-col"
>
  <PanelHeader size="panel">
    <PanelHeaderTitle>Details</PanelHeaderTitle>
  </PanelHeader>
  <Stack gap={3} className="min-h-0 flex-1 overflow-auto p-3">
    <Stack gap={0.5}>
      <span className="text-fg3 text-3xxs">Owner</span>
      <span className="text-fg1 text-xs">…</span>
    </Stack>
  </Stack>
</Surface>
```

### Tabs

```tsx
<Tabs defaultValue="overview">
  <TabsList variant="chrome" aria-label="Workspace details">
    <TabsTrigger variant="chrome" value="overview">
      Overview
    </TabsTrigger>
    <TabsTrigger variant="chrome" value="activity">
      Activity
    </TabsTrigger>
  </TabsList>
  <TabsContent value="overview">…</TabsContent>
  <TabsContent value="activity">…</TabsContent>
</Tabs>
```

### Table

There is no shared table primitive. Keep actual tabular data semantic and
scrollable; the Dashboard workspace list is the reference for dense columns.

```tsx
<div className="min-h-0 overflow-auto">
  <table
    className="w-full border-separate border-spacing-y-0.5 text-left text-xs"
    aria-label="Workspaces"
  >
    <thead>
      <tr>
        <th scope="col" className="text-fg3 font-normal">
          Name
        </th>
        <th scope="col" className="text-fg3 font-normal">
          CPU
        </th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <th scope="row" className="text-fg1 font-medium">
          …
        </th>
        <td className="text-fg2 tabular-nums">…</td>
      </tr>
    </tbody>
  </table>
</div>
```

### Empty state

```tsx
<EmptyState icon={FolderOpen} action={<Button>Open folder</Button>}>
  No files
</EmptyState>
```

### Error state

```tsx
<EmptyState
  icon={CircleAlert}
  error={errorMessage}
  action={<Button onClick={retry}>Retry</Button>}
>
  Files couldn't load.
</EmptyState>
```

Use the `error` line for the actionable failure detail; keep one status owner per
surface.

### Stat card or chart

The shared `Surface` does not expose the `bg-bg1-raised` fill (`canvas` uses
`bg-bg1`; `raised` uses `bg-bg2`), so use this token-backed section for a stat
card. There is no generic chart primitive.

```tsx
<section className="bg-bg1-raised border-border1 rounded-xl border p-3">
  <Stack gap={1}>
    <span className="text-fg3 text-3xxs">CPU</span>
    <span className="text-fg1 text-sm font-medium tabular-nums">12%</span>
  </Stack>
</section>
```

Use a chart only for a meaningful trend, with labels, units, range and a text
equivalent; the CPU/memory trend in
`apps/desktop/src/renderer/shell/resource-monitor.tsx` is an existing specialized
example.

### Dialog

```tsx
<Dialog>
  <DialogTrigger asChild>
    <Button>Rename</Button>
  </DialogTrigger>
  <DialogContent size="sm">
    <DialogHeader>
      <DialogTitle>Rename workspace</DialogTitle>
    </DialogHeader>
    <DialogBody>…</DialogBody>
    <DialogFooter>
      <DialogClose asChild>
        <Button>Cancel</Button>
      </DialogClose>
      <Button variant="primary">Save</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
```

### Menu

```tsx
<DropdownMenu>
  <DropdownMenuTrigger asChild>
    <IconButton label="More">
      <MoreHorizontal />
    </IconButton>
  </DropdownMenuTrigger>
  <DropdownMenuContent align="end">
    <DropdownMenuItem onSelect={rename}>Rename</DropdownMenuItem>
    <DropdownMenuItem variant="destructive" onSelect={archive}>
      Archive
    </DropdownMenuItem>
  </DropdownMenuContent>
</DropdownMenu>
```

Use `ContextMenu` for right-click actions; keep destructive items last.

Related aiforui.dev sources:

- [Animation Performance](https://aiforui.dev/skills/animation-performance): compositor-friendly properties.
- [Remove Animations](https://aiforui.dev/skills/remove-animations): restraint on frequent and keyboard-driven motion.
- [Animate](https://aiforui.dev/skills/animate): interruptible, reduced-motion-aware feedback.
- [Fix Layout Shift](https://aiforui.dev/skills/fix-layout-shift): content-sized reserved geometry.
