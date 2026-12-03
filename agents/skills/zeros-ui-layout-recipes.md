# Zeros UI layout recipes

<!-- GENERATED from apps/desktop/src/renderer/__fixtures__/layout-recipes.tsx and this template by scripts/design-system/build-design-docs.mjs. Edit the fixture or template, then run `pnpm design:docs`. -->

Use these as starting compositions, not new components. Snippets are extracted
from the typed fixture and omit imports, state and data. Shared layout blocks
live in `apps/desktop/src/renderer/shared/ui/layout/`; controls live in
`apps/desktop/src/renderer/shared/ui/primitives/`. `SettingsGroup` and
`SettingsRow` are settings-only helpers from
`apps/desktop/src/renderer/features/settings/settings-ui.tsx`.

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
  <ListRow
    variant="panel"
    size="md"
    aria-pressed={selected}
    onClick={onSelect}
  >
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
  <SettingsRow
    label="Keep awake"
    htmlFor="keep-awake"
    hint="While tasks run"
  >
    <Switch
      id="keep-awake"
      checked={enabled}
      onCheckedChange={setEnabled}
    />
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

Use `WorkbenchTabFrame` for every workbench tab body; `Tabs` is for tabs inside a
surface.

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

Use the `error` line for actionable failure detail; keep one status owner per
surface.

### Stat card or chart

The shared `Surface` does not expose the `bg-bg1-raised` fill (`canvas` uses
`bg-bg1`; `raised` uses `bg-bg2`), so use this token-backed section for a stat
card. Never nest it inside another card or `Surface`. There is no generic chart
primitive.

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
