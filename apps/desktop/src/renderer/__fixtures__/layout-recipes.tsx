import {
  CircleAlert,
  FolderOpen,
  MoreHorizontal,
  Plus,
  RefreshCw,
} from "lucide-react";

import {
  SettingsGroup,
  SettingsRow,
} from "@/renderer/features/settings/settings-ui";
import { EmptyState } from "@/renderer/shared/ui/layout/empty-state";
import { Inline } from "@/renderer/shared/ui/layout/inline";
import { Stack } from "@/renderer/shared/ui/layout/stack";
import { Surface } from "@/renderer/shared/ui/layout/surface";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  ListRow,
  PanelHeader,
  PanelHeaderActions,
  PanelHeaderTitle,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Toolbar,
  ToolbarSeparator,
  ToolbarText,
} from "@/renderer/shared/ui/primitives";

const selected = false;
const enabled = false;
const errorMessage = "Permission denied";
const onSelect = () => undefined;
const retry = () => undefined;
const rename = () => undefined;
const archive = () => undefined;
const setEnabled = (_value: boolean) => undefined;

export const layoutRecipeSnippets = {
  panelOrPane: (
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
  ),
  listAndRow: (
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
  ),
  settingsRow: (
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
  ),
  toolbar: (
    <Toolbar aria-label="Workspace actions">
      <IconButton label="Add">
        <Plus />
      </IconButton>
      <ToolbarSeparator />
      <ToolbarText>3 items</ToolbarText>
    </Toolbar>
  ),
  inspector: (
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
  ),
  tabs: (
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
  ),
  table: (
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
  ),
  emptyState: (
    <EmptyState icon={FolderOpen} action={<Button>Open folder</Button>}>
      No files
    </EmptyState>
  ),
  errorState: (
    <EmptyState
      icon={CircleAlert}
      error={errorMessage}
      action={<Button onClick={retry}>Retry</Button>}
    >
      Files couldn't load.
    </EmptyState>
  ),
  statCardOrChart: (
    <section className="bg-bg1-raised border-border1 rounded-xl border p-3">
      <Stack gap={1}>
        <span className="text-fg3 text-3xxs">CPU</span>
        <span className="text-fg1 text-sm font-medium tabular-nums">12%</span>
      </Stack>
    </section>
  ),
  dialog: (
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
  ),
  menu: (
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
  ),
};

export function LayoutRecipesFixture() {
  return (
    <main className="flex flex-col gap-6 p-4">
      <h1 className="text-fg1 text-lg font-semibold">Layout recipes</h1>
      {Object.entries(layoutRecipeSnippets).map(([name, recipe]) => (
        <section key={name} className="flex min-w-0 flex-col gap-2">
          <h2 className="text-fg2 text-sm font-medium">{name}</h2>
          <div className="min-w-0">{recipe}</div>
        </section>
      ))}
    </main>
  );
}
