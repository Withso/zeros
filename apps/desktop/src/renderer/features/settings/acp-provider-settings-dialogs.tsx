import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { Button } from "../../shared/ui/primitives/button";
import { Checkbox } from "../../shared/ui/primitives/checkbox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { Field } from "../../shared/ui/primitives/field";
import { Input } from "../../shared/ui/primitives/input";
import { ListRow } from "../../shared/ui/primitives/list-row";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import {
  ProviderSettingsError,
  useProviderSettingsAction,
} from "./acp-provider-settings-action";

interface DialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
}

export interface ProviderKeysDialogProps extends DialogProps {
  providers: readonly {
    id: string;
    label: string;
    popular?: boolean;
    configured?: boolean;
  }[];
  onSave(id: string, key: string): void | Promise<void>;
  onRemove?(id: string): void | Promise<void>;
}

export interface ProviderModelsDialogProps extends DialogProps {
  models: readonly { id: string; label: string; group: string }[];
  selected: readonly string[];
  onSave(ids: string[]): void | Promise<void>;
  /** Exact provider, owner, placement and credential revision of the supplied inventory. */
  scopeKey?: string;
  loading?: boolean;
  /** Display-safe discovery failure supplied by the controller. */
  error?: string;
  onRetry?(): void | Promise<void>;
}

// The opener lives in the separate inventory section. Without a Radix trigger,
// return keyboard focus to that exact opener when it is still mounted.
function CatalogDialog({
  open,
  onOpenChange,
  title,
  children,
}: DialogProps & { title: string; children: ReactNode }) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-dvh w-11/12 overflow-y-auto"
        onOpenAutoFocus={(event) => {
          opener.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          const search = (
            event.currentTarget as HTMLElement
          ).querySelector<HTMLInputElement>('input[type="search"]');
          if (search) {
            event.preventDefault();
            search.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          if (opener.current?.isConnected) {
            event.preventDefault();
            opener.current.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {open && children}
      </DialogContent>
    </Dialog>
  );
}

export function ProviderKeysDialog({
  open,
  onOpenChange,
  providers,
  onSave,
  onRemove,
}: ProviderKeysDialogProps) {
  return (
    <CatalogDialog open={open} onOpenChange={onOpenChange} title="Providers">
      <ProviderChooser
        providers={providers}
        onSave={onSave}
        onRemove={onRemove}
        onOpenChange={onOpenChange}
      />
    </CatalogDialog>
  );
}

function ProviderChooser({
  providers,
  onRemove,
  onSave,
  onOpenChange,
}: Omit<ProviderKeysDialogProps, "open">) {
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const chosen = providers.find((provider) => provider.id === chosenId);
  const hasPopular = providers.some(
    (provider) => provider.popular || provider.configured,
  );
  const term = query.trim().toLowerCase();
  const visible = providers.filter((provider) =>
    term
      ? [provider.label, provider.id].some((text) =>
          text.toLowerCase().includes(term),
        )
      : showAll || !hasPopular || provider.popular || provider.configured,
  );
  const returnFocusId = useRef<string | null>(null);

  if (chosen) {
    return (
      <ProviderKeyForm
        key={chosen.id}
        provider={chosen}
        onRemove={onRemove}
        onSave={onSave}
        onSuccess={() => onOpenChange(false)}
        onBack={() => setChosenId(null)}
      />
    );
  }
  return (
    <DialogBody>
      <Input
        type="search"
        aria-label="Search providers"
        placeholder="Search providers"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="flex max-h-80 flex-col gap-1 overflow-y-auto">
        {visible.map((provider) => (
          <ListRow
            key={provider.id}
            variant="panel"
            size="sm"
            aria-label={provider.label}
            ref={(node) => {
              if (node && returnFocusId.current === provider.id) {
                returnFocusId.current = null;
                node.focus();
              }
            }}
            onClick={() => {
              returnFocusId.current = provider.id;
              setChosenId(provider.id);
            }}
          >
            <ChevronRight aria-hidden className="text-fg3 size-3.5" />
            <span className="min-w-0 truncate">{provider.label}</span>
            {provider.configured && (
              <span className="text-fg3 ml-auto">Configured</span>
            )}
          </ListRow>
        ))}
        {visible.length === 0 && (
          <p role="status" className="text-fg3 m-0 text-xs">
            {term ? "No matching providers." : "No providers available."}
          </p>
        )}
      </div>
      {!term && visible.length < providers.length && (
        <Button
          variant="ghost"
          className="self-center"
          onClick={() => setShowAll(true)}
        >
          View all providers ({providers.length})
        </Button>
      )}
    </DialogBody>
  );
}

function ProviderKeyForm({
  provider,
  onSave,
  onRemove,
  onSuccess,
  onBack,
}: {
  provider: ProviderKeysDialogProps["providers"][number];
  onSave: ProviderKeysDialogProps["onSave"];
  onRemove: ProviderKeysDialogProps["onRemove"];
  onSuccess(): void;
  onBack(): void;
}) {
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [key, setKey] = useState("");
  const restoreRemoveFocus = useRef(false);
  const request = useProviderSettingsAction();
  const busy = request.pending !== null;
  const removing = request.pending === "remove";
  const remove = provider.configured ? onRemove : undefined;

  function finish() {
    setKey("");
    onSuccess();
  }

  if (confirmRemoval && !remove && !removing) setConfirmRemoval(false);
  if (confirmRemoval && (remove || removing)) {
    return (
      <>
        <DialogBody>
          <p className="text-fg1 m-0 text-xs">
            Remove the API key for {provider.label}?
          </p>
          <ProviderSettingsError>{request.error}</ProviderSettingsError>
        </DialogBody>
        <DialogFooter>
          <Button
            autoFocus
            variant="ghost"
            disabled={removing}
            onClick={() => {
              restoreRemoveFocus.current = true;
              request.clearError();
              setConfirmRemoval(false);
            }}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={!remove}
            loading={removing}
            onClick={() => {
              if (remove)
                void request.run(
                  "remove",
                  () => remove(provider.id),
                  "Couldn’t remove the API key. Try again.",
                  finish,
                );
            }}
          >
            Remove key
          </Button>
        </DialogFooter>
      </>
    );
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (key.trim())
          void request.run(
            "save",
            () => onSave(provider.id, key),
            "Couldn’t save the API key. Try again.",
            finish,
          );
      }}
    >
      <DialogBody>
        <Field
          label={provider.label + " API key"}
          hint={
            provider.configured
              ? "Saving a new key replaces the configured key."
              : undefined
          }
        >
          <Input
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
        </Field>
        <ProviderSettingsError>{request.error}</ProviderSettingsError>
      </DialogBody>
      <DialogFooter>
        {remove && (
          <Button
            ref={(node) => {
              if (node && restoreRemoveFocus.current) {
                restoreRemoveFocus.current = false;
                node.focus();
              }
            }}
            type="button"
            variant="destructive-secondary"
            className="mr-auto"
            disabled={busy}
            onClick={() => {
              request.clearError();
              setConfirmRemoval(true);
            }}
          >
            Remove key
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={!key.trim() || busy}
          loading={busy}
        >
          Save key
        </Button>
      </DialogFooter>
    </form>
  );
}

type ModelInventory = Pick<ProviderModelsDialogProps, "models" | "selected">;
const EMPTY_INVENTORY: ModelInventory = { models: [], selected: [] };

export function ProviderModelsDialog({
  open,
  onOpenChange,
  models,
  selected,
  onSave,
  scopeKey,
  loading,
  error,
  onRetry,
}: ProviderModelsDialogProps) {
  const [confirmed] = useState(() => new KeyedAsyncCache<ModelInventory>(8));
  const key = JSON.stringify([scopeKey]);
  const ready = !loading && !error;
  useLayoutEffect(() => {
    // An empty list before opening can be the controller's pre-discovery value.
    if (ready && (open || models.length > 0))
      confirmed.setData(key, { models, selected });
  }, [confirmed, key, models, open, ready, selected]);
  const inventory = ready
    ? { models, selected }
    : confirmed.peekSnapshot(key).data;
  return (
    <CatalogDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Configure models"
    >
      <ModelsChecklist
        key={key}
        inventory={inventory}
        onSave={onSave}
        onOpenChange={onOpenChange}
        loading={loading}
        error={error}
        onRetry={onRetry}
      />
    </CatalogDialog>
  );
}

function ModelsChecklist({
  inventory,
  onSave,
  onOpenChange,
  loading,
  error,
  onRetry,
}: Omit<
  ProviderModelsDialogProps,
  "open" | "scopeKey" | keyof ModelInventory
> & {
  inventory?: ModelInventory;
}) {
  const [query, setQuery] = useState("");
  const [edits, setEdits] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const request = useProviderSettingsAction();
  const busy = request.pending !== null;
  const cold = !inventory && loading && !error;
  const { models, selected } = inventory ?? EMPTY_INVENTORY;
  const modelIds = new Set(models.map((model) => model.id));
  const checked = new Set(selected);
  for (const [id, enabled] of edits) {
    if (!enabled) checked.delete(id);
    else if (modelIds.has(id)) checked.add(id);
  }
  const dirty =
    checked.size !== selected.length || selected.some((id) => !checked.has(id));
  const term = query.trim().toLowerCase();
  const groups = new Map<
    string,
    ProviderModelsDialogProps["models"][number][]
  >();
  for (const model of models) {
    if (
      ![model.id, model.label, model.group].some((text) =>
        text.toLowerCase().includes(term),
      )
    )
      continue;
    const group = groups.get(model.group);
    if (group) group.push(model);
    else groups.set(model.group, [model]);
  }

  return (
    <>
      <DialogBody>
        <Input
          type="search"
          aria-label="Filter models"
          placeholder="Filter models"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div
          role="region"
          aria-label="Models"
          aria-busy={cold || undefined}
          className="flex max-h-80 flex-col gap-3 overflow-y-auto"
        >
          {cold && (
            <div aria-hidden>
              <div className="mb-1 flex h-4 items-center">
                <SkeletonLine className="w-24" />
              </div>
              {["w-48", "w-36", "w-40"].map((width) => (
                <div key={width} className="flex h-7 items-center gap-2 px-2">
                  <SkeletonLine className="size-4" />
                  <SkeletonLine className={width} />
                </div>
              ))}
            </div>
          )}
          {Array.from(groups, ([group, entries]) => (
            <fieldset key={group} className="m-0 min-w-0 border-0 p-0">
              <legend className="text-fg3 text-3xxs mb-1 font-medium">
                {group}
              </legend>
              <div className="flex flex-col">
                {entries.map((model) => (
                  <Checkbox
                    key={model.id}
                    label={model.label}
                    checked={checked.has(model.id)}
                    disabled={busy}
                    className="min-h-7 px-2 py-1"
                    onChange={() =>
                      setEdits((previous) => {
                        const next = new Map(previous);
                        const enabled = !checked.has(model.id);
                        if (enabled === selected.includes(model.id))
                          next.delete(model.id);
                        else next.set(model.id, enabled);
                        return next;
                      })
                    }
                  />
                ))}
              </div>
            </fieldset>
          ))}
          {inventory && !error && groups.size === 0 && (
            <p role="status" className="text-fg3 m-0 text-xs">
              {term ? "No matching models." : "No models available."}
            </p>
          )}
        </div>
        <ProviderSettingsError>{request.error ?? error}</ProviderSettingsError>
        {error && onRetry && (
          <Button
            variant="secondary"
            className="self-start"
            disabled={busy || loading}
            loading={request.pending === "retry"}
            onClick={() =>
              void request.run(
                "retry",
                onRetry,
                "Couldn’t refresh the models. Try again.",
              )
            }
          >
            Retry
          </Button>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={busy || !dirty || !inventory}
          loading={request.pending === "save"}
          onClick={() =>
            void request.run(
              "save",
              () => onSave([...checked]),
              "Couldn’t save the model selection. Try again.",
              () => onOpenChange(false),
            )
          }
        >
          Save models
        </Button>
      </DialogFooter>
    </>
  );
}
