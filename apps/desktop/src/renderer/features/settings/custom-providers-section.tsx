import { useCallback, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronRight, MoreHorizontal } from "lucide-react";
import type {
  CodexProvider,
  ProviderInventory,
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

export type ClaudeBedrock = {
  selected: boolean;
  fields: ReactNode;
  region?: string;
};
const saveWarnings: Record<ProviderSaveWarning, string> = {
  default: "Provider saved. Could not change the default.",
  govCloud:
    "Check the managed requirements for your AWS GovCloud configuration.",
  govCloudCheck:
    "Provider saved. Could not check the AWS GovCloud requirements.",
};
type Editor = {
  kind: "choose" | "claude" | ProviderKind;
  current?: CodexProvider;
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
  bedrock,
  scopeKey,
}: {
  manage?: ManageProvider;
  bedrock?: ClaudeBedrock;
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const actionButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnFocus = useRef<HTMLElement | null>(null);
  const refresh = read.refresh;
  const saved = useCallback(
    (warning?: ProviderSaveWarning) => {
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
  if (!bedrock && !inventory?.supported) {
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
  const title =
    editor?.kind === "choose"
      ? "Add provider"
      : editor?.kind === "claude"
        ? "Amazon Bedrock"
        : (providerKinds.find((row) => row.id === editor?.kind)?.label ??
          "Custom provider");
  return (
    <section
      aria-label="Custom providers"
      className="mt-4 flex min-w-0 flex-col gap-3"
    >
      <h3 className="text-fg1 text-sm font-medium">Custom providers</h3>
      {rows.length === 0 && !bedrock?.selected && (
        <p className="text-fg2 text-xs">
          Connect a gateway, Amazon Bedrock or Google Cloud Vertex AI.
        </p>
      )}
      {bedrock?.selected && (
        <Button
          variant="secondary"
          className="justify-between"
          onClick={() => edit({ kind: "claude" })}
        >
          Amazon Bedrock{" "}
          <span className="text-fg2">
            {bedrock.region ?? "AWS credentials"}
          </span>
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
            setEditor(null);
            setBusy(false);
          }
        }}
      >
        {editor && (
          <SheetContent
            aria-describedby={undefined}
            className="overflow-y-auto motion-reduce:animate-none motion-reduce:transition-none"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              (returnFocus.current?.isConnected
                ? returnFocus.current
                : trigger.current
              )?.focus();
            }}
          >
            <SheetHeader>
              <SheetTitle>{title}</SheetTitle>
              {editor.kind === "choose" && (
                <SheetDescription>Choose a provider type.</SheetDescription>
              )}
            </SheetHeader>
            <div className="flex flex-col gap-3 px-4 pb-4">
              {editor.kind === "choose"
                ? (bedrock
                    ? [
                        {
                          id: "claude" as const,
                          label: "Amazon Bedrock",
                          description:
                            "Use AWS credentials from this computer.",
                        },
                      ]
                    : providerKinds
                  ).map((row) => (
                    <Button
                      key={row.id}
                      variant="secondary"
                      className="h-auto justify-between gap-3 py-3 text-left"
                      onClick={() => setEditor({ kind: row.id })}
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
                : editor.kind === "claude"
                  ? bedrock?.fields
                  : manage && (
                      <CustomProviderForm
                        key={editor.current?.id ?? editor.kind}
                        kind={editor.kind}
                        current={editor.current}
                        manage={manage}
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
              <Button
                variant="ghost"
                className="self-start"
                onClick={() => {
                  setEditor(null);
                  setBusy(false);
                }}
              >
                Back
              </Button>
            </div>
          </SheetContent>
        )}
      </Sheet>
    </section>
  );
}
