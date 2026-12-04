// Development-only renderer entry. The fixture retains provider IDs and model
// selections in memory and discards every submitted credential.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";

import { useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import {
  ProviderAdvanced,
  ProviderAuthentication,
  ProviderCatalogSettings,
  ProviderKeysDialog,
  ProviderModelsDialog,
} from "../features/settings/acp-provider-settings";

const catalog = [
  { id: "alpha", label: "Alpha", popular: true },
  { id: "beta", label: "Beta", popular: true },
  { id: "delta", label: "Delta" },
];
const models = [
  { id: "alpha/default", label: "Alpha", group: "Personal" },
  { id: "alpha/fast", label: "Alpha Fast", group: "Personal" },
  { id: "beta/default", label: "Beta", group: "Team" },
];
const methods = [
  { id: "cli", label: "CLI", description: "Use the signed-in CLI account." },
  { id: "key", label: "API key", description: "Use a provider API key." },
];
const options = new URLSearchParams(location.search);
const discovery = options.get("models");
const runtimeCold = options.get("runtime") === "cold";
if (options.get("theme") === "light")
  document.documentElement.dataset.theme = "light";

function Harness() {
  const [dialog, setDialog] = useState<"keys" | "models" | null>(null);
  const [configured, setConfigured] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([models[0]!.id]);
  const [method, setMethod] = useState("cli");
  const [account, setAccount] = useState("Personal");
  const [path, setPath] = useState("");
  const [notice, setNotice] = useState("");
  const [version, setVersion] = useState(runtimeCold ? null : "1.0.0");
  const [inventory, setInventory] = useState<"ready" | "loading" | "error">(
    discovery === "cold"
      ? "loading"
      : discovery === "error"
        ? "error"
        : "ready",
  );
  const providers = catalog.map((provider) => ({
    ...provider,
    configured: configured.includes(provider.id),
  }));
  return (
    <TooltipProvider>
      <main className="bg-bg1 text-fg1 min-h-screen p-8">
        <div className="mx-auto flex max-w-2xl flex-col gap-6">
          <h1 className="m-0 text-base font-semibold">Fixture ACP</h1>
          <ProviderAuthentication
            methods={methods}
            selected={method}
            onSelect={setMethod}
            status={
              method === "cli" || configured.length
                ? "Connected"
                : "API key required"
            }
            onRefresh={() => setNotice("Account status refreshed")}
            rows={
              method === "cli"
                ? [
                    { label: "Account", value: account },
                    { label: "Plan", value: "Standard" },
                  ]
                : []
            }
            actions={
              method === "cli"
                ? [
                    {
                      label: "Switch account",
                      onClick: () =>
                        setAccount(
                          account === "Personal" ? "Work" : "Personal",
                        ),
                    },
                  ]
                : [{ label: "Add API key", onClick: () => setDialog("keys") }]
            }
          />
          <ProviderCatalogSettings
            configuredCount={configured.length}
            selectedCount={selected.length}
            onProviders={() => setDialog("keys")}
            onModels={() => {
              if (discovery === "refresh") setInventory("loading");
              setDialog("models");
            }}
          />
          <ProviderAdvanced
            title="Fixture ACP"
            version={version}
            loading={runtimeCold && !version}
            onRefresh={() => {
              setVersion("1.0.0");
              setNotice("Installed version refreshed");
            }}
            onReveal={
              version ? () => setNotice("Open in Finder requested") : undefined
            }
            onDocs={() => setNotice("Documentation requested")}
            executablePath={path}
            onSavePath={setPath}
            settingsPath="~/.config/fixture/settings.json"
            onOpenSettings={() => setNotice("Open settings file requested")}
          />
          {notice && (
            <p role="status" className="text-fg2 m-0 text-xs">
              {notice}
            </p>
          )}
        </div>
        <ProviderKeysDialog
          open={dialog === "keys"}
          onOpenChange={(open) => setDialog(open ? "keys" : null)}
          providers={providers}
          onSave={(id) =>
            setConfigured((previous) => [...new Set([...previous, id])])
          }
          onRemove={(id) =>
            setConfigured((previous) => previous.filter((item) => item !== id))
          }
        />
        <ProviderModelsDialog
          open={dialog === "models"}
          onOpenChange={(open) => setDialog(open ? "models" : null)}
          scopeKey="fixture:personal:local:1"
          models={inventory === "ready" ? models : []}
          selected={inventory === "ready" ? selected : []}
          loading={inventory === "loading"}
          error={
            inventory === "error" ? "Couldn’t discover models." : undefined
          }
          onRetry={() => setInventory("ready")}
          onSave={setSelected}
        />
      </main>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
