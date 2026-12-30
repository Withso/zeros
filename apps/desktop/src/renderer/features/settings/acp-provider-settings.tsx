import { useId, useState, type ReactNode } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { Badge } from "../../shared/ui/primitives/badge";
import { Button } from "../../shared/ui/primitives/button";
import { Input } from "../../shared/ui/primitives/input";
import {
  RadioGroup,
  RadioGroupItem,
} from "../../shared/ui/primitives/radio-group";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import {
  SettingsField,
  SettingsGroup,
  SettingsList,
  SettingsRow,
  SettingsSection,
} from "./settings-ui";
import {
  ProviderSettingsError,
  useProviderSettingsAction,
  type SettingsAction,
} from "./acp-provider-settings-action";

export {
  ProviderKeysDialog,
  ProviderModelsDialog,
} from "./acp-provider-settings-dialogs";
export type {
  ProviderKeysDialogProps,
  ProviderModelsDialogProps,
} from "./acp-provider-settings-dialogs";

export interface ProviderAuthenticationProps {
  methods: readonly { id: string; label: string; description: string }[];
  selected: string | null;
  onSelect(id: string): void | Promise<void>;
  status: ReactNode;
  onRefresh: SettingsAction;
  rows: readonly { label: string; value: ReactNode }[];
  actions: readonly {
    label: string;
    onClick: SettingsAction;
    disabled?: boolean;
  }[];
  /** Controller-provided, display-safe feedback, e.g. a usage query failure. */
  error?: string;
}

export function ProviderAuthentication({
  methods,
  selected,
  onSelect,
  status,
  onRefresh,
  rows,
  actions,
  error,
}: ProviderAuthenticationProps) {
  const request = useProviderSettingsAction();
  const busy = request.pending !== null;
  return (
    <SettingsSection title="Authentication">
      <RadioGroup
        aria-label="Authentication method"
        className={
          methods.length === 3
            ? "grid gap-2 sm:grid-cols-3"
            : "grid gap-2 sm:grid-cols-2"
        }
        value={selected ?? ""}
        disabled={busy}
        onValueChange={(id) =>
          void request.run(
            "select",
            () => onSelect(id),
            "Couldn’t change the authentication method. Try again.",
          )
        }
      >
        {methods.map((method) => (
          <SettingsList key={method.id}>
            <RadioGroupItem
              value={method.id}
              label={method.label}
              description={method.description}
            />
          </SettingsList>
        ))}
      </RadioGroup>
      <SettingsGroup aria-label="Account status">
        <SettingsRow label={<span role="status">{status}</span>}>
          <Button
            variant="ghost"
            disabled={busy}
            loading={request.pending === "refresh"}
            onClick={() =>
              void request.run(
                "refresh",
                onRefresh,
                "Couldn’t refresh the account status. Try again.",
              )
            }
          >
            <RefreshCw aria-hidden />
            Refresh
          </Button>
        </SettingsRow>
        {rows.length > 0 && (
          <dl className="m-0 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-2 text-xs">
            {rows.map((row) => (
              <div key={row.label} className="contents">
                <dt className="text-fg3">{row.label}</dt>
                <dd className="text-fg1 m-0 min-w-0 break-words">
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </SettingsGroup>
      {actions.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {actions.map((action) => (
            <Button
              key={action.label}
              variant="secondary"
              disabled={busy || action.disabled}
              loading={request.pending === action.label}
              onClick={() =>
                void request.run(
                  action.label,
                  action.onClick,
                  "Couldn’t complete the account action. Try again.",
                )
              }
            >
              {action.label}
            </Button>
          ))}
        </div>
      )}
      <ProviderSettingsError>{request.error ?? error}</ProviderSettingsError>
    </SettingsSection>
  );
}

export interface ProviderAdvancedProps {
  title: string;
  version: string | null;
  installLabel?: string;
  loading?: boolean;
  onRefresh: SettingsAction;
  onReveal?: SettingsAction;
  onDocs: SettingsAction;
  /** An empty path selects the managed executable. */
  executablePath: string;
  onSavePath(path: string): void | Promise<void>;
  settingsPath?: string;
  onOpenSettings?: SettingsAction;
  error?: string;
}

export function ProviderAdvanced({
  title,
  version,
  installLabel,
  loading,
  onRefresh,
  onReveal,
  onDocs,
  executablePath,
  onSavePath,
  settingsPath,
  onOpenSettings,
  error,
}: ProviderAdvancedProps) {
  const pathId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const request = useProviderSettingsAction();
  const busy = request.pending !== null;
  const path = draft ?? executablePath;

  return (
    <SettingsGroup title="Advanced">
      <div className="flex flex-wrap items-center gap-2">
        {installLabel && !executablePath ? (
          <span role="status" className="text-fg2 text-xs tabular-nums">{installLabel}</span>
        ) : version ? (
          <Badge variant="info" mono>
            Installed {version}
          </Badge>
        ) : loading && !error ? (
          <div
            role="status"
            aria-label="Installed version"
            aria-busy="true"
            className="flex h-7 items-center"
          >
            <SkeletonLine className="w-24" />
          </div>
        ) : (
          <span className="text-fg2 text-xs">Version unavailable</span>
        )}
        <Button
          variant="ghost"
          disabled={busy || !onReveal}
          onClick={
            onReveal &&
            (() =>
              void request.run(
                "reveal",
                onReveal,
                "Couldn’t reveal the executable in Finder.",
              ))
          }
        >
          Open in Finder <ExternalLink aria-hidden />
        </Button>
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void request.run("docs", onDocs, "Couldn’t open the documentation.")
          }
        >
          Docs <ExternalLink aria-hidden />
        </Button>
        <Button
          variant="ghost"
          className="ml-auto"
          disabled={busy}
          loading={request.pending === "refresh"}
          onClick={() =>
            void request.run(
              "refresh",
              onRefresh,
              "Couldn’t refresh the installed version. Try again.",
            )
          }
        >
          <RefreshCw aria-hidden />
          Refresh
        </Button>
      </div>
      <SettingsField
        label={title + " executable path"}
        htmlFor={pathId}
        hint="Leave empty to use the managed version."
      >
        <form
          className="flex min-w-0 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (path !== executablePath)
              void request.run(
                "path",
                () => onSavePath(path),
                "Couldn’t save the executable path. Check the path and try again.",
                () => setDraft(null),
              );
          }}
        >
          <Input
            id={pathId}
            mono
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            value={path}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={busy || path === executablePath}
            loading={request.pending === "path"}
          >
            Save path
          </Button>
        </form>
      </SettingsField>
      {settingsPath && (
        <SettingsRow
          label={title + " settings"}
          hint={<span className="font-mono break-all">{settingsPath}</span>}
        >
          {onOpenSettings && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void request.run(
                  "settings",
                  onOpenSettings,
                  "Couldn’t open the settings file.",
                )
              }
            >
              Open in <ExternalLink aria-hidden />
            </Button>
          )}
        </SettingsRow>
      )}
      <ProviderSettingsError>{request.error ?? error}</ProviderSettingsError>
    </SettingsGroup>
  );
}

export interface ProviderCatalogSettingsProps {
  configuredCount: number;
  selectedCount: number;
  onProviders(): void;
  onModels(): void;
}

export function ProviderCatalogSettings({
  configuredCount,
  selectedCount,
  onProviders,
  onModels,
}: ProviderCatalogSettingsProps) {
  return (
    <SettingsGroup aria-label="Provider configuration">
      <SettingsRow label="Providers" hint={configuredCount + " configured"}>
        <Button
          variant={configuredCount === 0 ? "primary" : "secondary"}
          onClick={onProviders}
        >
          {configuredCount === 0
            ? "Add your first provider"
            : "Manage providers"}
        </Button>
      </SettingsRow>
      <SettingsRow label="Models" hint={selectedCount + " selected"}>
        <Button variant="secondary" onClick={onModels}>
          Configure
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
