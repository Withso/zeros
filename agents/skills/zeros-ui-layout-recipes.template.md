# Zeros UI layout recipes

<!-- GENERATED from apps/desktop/src/renderer/__fixtures__/layout-recipes.tsx and this template by scripts/design-system/build-design-docs.mjs. Edit the fixture or template, then run `pnpm design:docs`. -->

Use these as starting compositions, not new components. Snippets are extracted
from the typed fixture and omit imports, state and data. Shared layout blocks
live in `apps/desktop/src/renderer/shared/ui/layout/`; controls live in
`apps/desktop/src/renderer/shared/ui/primitives/`. `SettingsGroup` and
`SettingsRow` are settings-only helpers from
`apps/desktop/src/renderer/features/settings/settings-ui.tsx`.

### Panel or pane

{{recipe:panelOrPane}}

### List and row

{{recipe:listAndRow}}

Use `ListRowGroup` when one row contains a disclosure and separate link targets.

### Settings row

{{recipe:settingsRow}}

### Toolbar

{{recipe:toolbar}}

### Inspector

{{recipe:inspector}}

### Tabs

{{recipe:tabs}}

Use `WorkbenchTabFrame` for every workbench tab body; `Tabs` is for tabs inside a
surface.

### Table

There is no shared table primitive. Keep actual tabular data semantic and
scrollable; the Dashboard workspace list is the reference for dense columns.

{{recipe:table}}

### Empty state

{{recipe:emptyState}}

### Error state

{{recipe:errorState}}

Use the `error` line for actionable failure detail; keep one status owner per
surface.

### Stat card or chart

The shared `Surface` does not expose the `bg-bg1-raised` fill (`canvas` uses
`bg-bg1`; `raised` uses `bg-bg2`), so use this token-backed section for a stat
card. Never nest it inside another card or `Surface`. There is no generic chart
primitive.

{{recipe:statCardOrChart}}

Use a chart only for a meaningful trend, with labels, units, range and a text
equivalent; the CPU/memory trend in
`apps/desktop/src/renderer/shell/resource-monitor.tsx` is an existing specialized
example.

### Dialog

{{recipe:dialog}}

### Menu

{{recipe:menu}}

Use `ContextMenu` for right-click actions; keep destructive items last.
