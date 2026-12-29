import { useCallback, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight, MoreHorizontal } from "lucide-react";
import { CLAUDE_ROUTE_NAMES, type ClaudeRoute } from "@zeros/protocol/claude-route";
import type {
  CodexProvider,
  ProviderInventory,
  ProviderDevice,
  ProviderSaveWarning,
} from "@zeros/protocol/codex-providers";
import { Badge } from "../../shared/ui/primitives/badge";
import { Button } from "../../shared/ui";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../../shared/ui/primitives/sheet";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import {
  CustomProviderForm,
  providerKinds,
  type ManageProvider,
  type ProviderKind,
} from "./custom-provider-form";

/** A company cloud that Claude can run through, with this computer's credentials. */
export type ClaudeRouteOption = {
  id: ClaudeRoute;
  description: string;
  selected: boolean;
  detail: string;
  fields: (onSaved: () => void) => ReactNode;
};
const saveWarnings: Record<ProviderSaveWarning, string> = {
  default: "Provider saved. Could not change the default.",
  govCloud:
    "Check the managed requirements for your AWS GovCloud configuration.",
  govCloudCheck:
    "Provider saved. Could not check the AWS GovCloud requirements.",
};
type Editor = {
  kind: "choose" | ClaudeRoute | ProviderKind;
  current?: CodexProvider;
  fromPicker?: boolean;
};
const clients = new WeakMap<
  ManageProvider,
  KeyedAsyncCache<ProviderInventory>
>();
function providerCache(manage?: ManageProvider) {
  if (!manage) return new KeyedAsyncCache<ProviderInventory>(1);
  let cache = clients.get(manage);
  if (!cache) {
    cache = new KeyedAsyncCache<ProviderInventory>(4);
    clients.set(manage, cache);
  }
  return cache;
}

export function CustomProvidersSection({
  manage,
  claudeRoutes,
  scopeKey,
}: {
  manage?: ManageProvider;
  claudeRoutes?: ClaudeRouteOption[];
  scopeKey: string;
}) {
  const cache = useMemo(() => providerCache(manage), [manage]);
  const readList = useCallback(async () => {
    const result = await manage!({ op: "list" });
    if (!("providers" in result)) throw new Error("Could not read providers.");
    return result;
  }, [manage]);
  const read = useRecoveringRead(cache, manage ? scopeKey : null, readList, {
    maxAgeMs: 0,
  });
  const inventory = read.data;
  const [editor, setEditor] = useState<Editor | null>(null);
  const [device, setDevice] = useState<ProviderDevice>();
  const focusKind = useRef<Editor["kind"] | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const actionButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnFocus = useRef<HTMLElement | null>(null);
  const refresh = read.refresh;
  const saved = useCallback(
    (warning?: ProviderSaveWarning) => {
      setDevice(undefined);
      setEditor(null);
      setBusy(false);
      setError(warning ? saveWarnings[warning] : "");
      void refresh();
    },
    [refresh],
  );
  const rows =
    inventory?.providers.filter((provider) => provider.kind !== "openai") ?? [];
  function edit(next: Editor) {
    returnFocus.current = next.current
      ? (actionButtons.current.get(next.current.id) ?? trigger.current)
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : trigger.current;
    setError("");
    setEditor(next);
  }
  async function change(command: Parameters<ManageProvider>[0]) {
    if (!manage || busy) return;
    setBusy(true);
    setError("");
    try {
      await manage(command);
      await refresh();
    } catch {
      setError("Could not update the provider. Refresh and try again.");
    } finally {
      setBusy(false);
    }
  }
  if (!claudeRoutes && !inventory?.supported) {
    if (read.error)
      return (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-fg2 text-xs">
            Could not read custom providers.
          </p>
          <Button variant="ghost" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      );
    return null;
  }
  const selectedRoute = claudeRoutes?.find((row) => row.selected);
  const editedRoute = claudeRoutes?.find((row) => row.id === editor?.kind);
  const title =
    editor?.kind === "choose"
      ? "Add provider"
      : editedRoute
        ? CLAUDE_ROUTE_NAMES[editedRoute.id]
        : (providerKinds.find((row) => row.id === editor?.kind)?.label ??
          "Custom provider");
  return (
    <section
      aria-label="Custom providers"
      className="mt-4 flex min-w-0 flex-col gap-3"
    >
      <h3 className="text-fg1 text-sm font-medium">Custom providers</h3>
      {rows.length === 0 && !selectedRoute && (
        <p className="text-fg2 text-xs">
          {claudeRoutes
            ? "Connect Amazon Bedrock or Google Cloud Vertex AI with credentials from this computer."
            : "Connect a gateway, Amazon Bedrock or Google Cloud Vertex AI."}
        </p>
      )}
      {selectedRoute && (
        <Button
          variant="secondary"
          className="justify-between"
          onClick={() => edit({ kind: selectedRoute.id })}
        >
          {CLAUDE_ROUTE_NAMES[selectedRoute.id]}{" "}
          <span className="text-fg2 min-w-0 truncate">{selectedRoute.detail}</span>
        </Button>
      )}
      {rows.map((provider) => {
        const isDefault = inventory?.defaultId === provider.id;
        const kind =
          provider.kind === "customGateway"
            ? "gateway"
            : provider.kind === "gcp"
              ? "gcp"
              : provider.id === "amazon-bedrock-runtime"
                ? "amazon-bedrock-runtime"
                : "amazon-bedrock";
        const detail =
          provider.kind === "customGateway"
            ? (provider.baseUrl ?? "Custom gateway")
            : provider.kind === "gcp"
              ? [provider.projectId, provider.location]
                  .filter(Boolean)
                  .join(" · ")
              : provider.kind === "bedrock"
                ? provider.region
                : "";
        return (
          <div
            key={provider.id}
            className="border-border1 flex min-w-0 items-center gap-2 rounded-xl border px-4 py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="text-fg1 truncate text-sm font-medium">
                {provider.name}
              </div>
              {detail && (
                <div className="text-fg2 truncate text-xs">{detail}</div>
              )}
              {isDefault && (
                <Badge variant="neutral">Default for new chats</Badge>
              )}
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  ref={(button) => {
                    if (button) actionButtons.current.set(provider.id, button);
                    else actionButtons.current.delete(provider.id);
                  }}
                  label={`Actions for ${provider.name}`}
                  size="standard"
                  disabled={busy}
                >
                  <MoreHorizontal className="size-4" />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={!inventory?.canChangeDefault}
                  onSelect={() =>
                    void change({
                      op: "default",
                      id: isDefault ? "openai" : provider.id,
                    })
                  }
                >
                  {isDefault ? "Use OpenAI for new chats" : "Set as default"}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!provider.canEdit}
                  onSelect={() => edit({ kind, current: provider })}
                >
                  Edit
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!provider.canEdit || isDefault}
                  onSelect={() =>
                    void change({ op: "remove", id: provider.id })
                  }
                >
                  Remove
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        );
      })}
      {error && (
        <p role="alert" className="text-red-text text-xs">
          {error}
        </p>
      )}
      <Button
        ref={trigger}
        variant="secondary"
        className="self-start"
        disabled={busy}
        onClick={() => edit({ kind: "choose" })}
      >
        Add provider
      </Button>
      <Sheet
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDevice(undefined);
            setEditor(null);
            setBusy(false);
          }
        }}
      >
        {editor && (
          <SheetContent
            aria-describedby={undefined}
            className="overflow-hidden motion-reduce:animate-none motion-reduce:transition-none"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              (returnFocus.current?.isConnected
                ? returnFocus.current
                : trigger.current
              )?.focus();
            }}
          >
            <SheetHeader>
              <div className="flex items-center gap-2 pr-6">
                {editor.kind !== "choose" && !device && (
                  <IconButton
                    label="Back"
                    size="standard"
                    disabled={busy}
                    onClick={() => {
                      if (editor.fromPicker) {
                        focusKind.current = editor.kind;
                        setEditor({ kind: "choose" });
                      } else setEditor(null);
                    }}
                  >
                    <ChevronLeft />
                  </IconButton>
                )}
                <SheetTitle>{title}</SheetTitle>
              </div>
              {editor.kind === "choose" && (
                <SheetDescription>Choose a provider type.</SheetDescription>
              )}
            </SheetHeader>
            <div
              className={
                editor.kind === "choose"
                  ? "flex min-h-0 flex-col gap-3 overflow-y-auto px-4 pb-4"
                  : "flex min-h-0 flex-1 flex-col"
              }
            >
              {editor.kind === "choose"
                ? (claudeRoutes
                    ? claudeRoutes.map((row) => ({
                        id: row.id,
                        label: CLAUDE_ROUTE_NAMES[row.id],
                        description: row.description,
                      }))
                    : providerKinds
                  ).map((row) => (
                    <Button
                      key={row.id}
                      ref={(node) => {
                        if (node && focusKind.current === row.id) {
                          focusKind.current = undefined;
                          node.focus();
                        }
                      }}
                      variant="ghost"
                      className="border-border1 hover:bg-bg1-hover h-auto w-full justify-between gap-3 rounded-xl border px-4 py-3 text-left"
                      onClick={() =>
                        setEditor({ kind: row.id, fromPicker: true })
                      }
                    >
                      <span className="flex min-w-0 flex-col gap-1">
                        <span>{row.label}</span>
                        <span className="text-fg2 text-xs font-normal whitespace-normal">
                          {row.description}
                        </span>
                      </span>
                      <ChevronRight className="size-4 shrink-0" />
                    </Button>
                  ))
                : editor.kind === "bedrock" || editor.kind === "vertex"
                  ? editedRoute?.fields(() =>
                      setEditor((active) =>
                        active === editor ? null : active,
                      ),
                    )
                  : manage && (
                      <CustomProviderForm
                        key={editor.current?.id ?? editor.kind}
                        kind={editor.kind}
                        current={editor.current}
                        manage={manage}
                        device={device}
                        setDevice={setDevice}
                        canChangeDefault={!!inventory?.canChangeDefault}
                        isDefault={
                          !!editor.current &&
                          inventory?.defaultId === editor.current.id
                        }
                        saved={saved}
                        busy={busy}
                        setBusy={setBusy}
                      />
                    )}
            </div>
          </SheetContent>
        )}
      </Sheet>
    </section>
  );
}
