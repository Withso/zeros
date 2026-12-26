import { useState } from "react";
import type {
  CodexProvider,
  CodexProviderCommand,
  ProviderResult,
} from "@zeros/protocol/codex-providers";
import { Button } from "../shared/ui";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { BedrockConnectionFields } from "../features/settings/bedrock-connection-fields";
import { VertexConnectionFields } from "../features/settings/vertex-connection-fields";
import { ProviderConnectionDialog } from "../features/settings/provider-connection-dialog";

const query = new URLSearchParams(location.search);
const ticket = "11111111-1111-4111-8111-111111111111";
const openai: CodexProvider = {
  id: "openai",
  kind: "openai",
  name: "OpenAI",
  canEdit: false,
  baseUrl: null,
};
let defaultId = "openai";
let providers: CodexProvider[] = [openai];
if (query.has("populated")) {
  defaultId = "research";
  providers.push(
    {
      id: "research",
      name: "Research gateway",
      kind: "customGateway",
      baseUrl: "https://gateway.example/v1",
      auth: "externallyConfigured",
      canEdit: true,
    },
    {
      id: "amazon-bedrock",
      name: "Amazon Bedrock",
      kind: "bedrock",
      region: "us-east-1",
      baseUrl: null,
      canEdit: true,
    },
    {
      id: "gcp",
      name: "Google Cloud Vertex AI",
      kind: "gcp",
      projectId: "example-project",
      location: "global",
      baseUrl: null,
      canEdit: true,
    },
  );
}
async function manage(command: CodexProviderCommand): Promise<ProviderResult> {
  switch (command.op) {
    case "list":
      return {
        supported: !query.has("older"),
        providers,
        defaultId,
        canChangeDefault: true,
      };
    case "aws":
      return { profiles: ["default"], govCloudWarning: false };
    case "deviceReady":
      return { deviceReady: true };
    case "deviceStart":
      return {
        ticket,
        userCode: "ZERO-CODE",
        verificationUrl: "https://example.test/activate",
      };
    case "deviceStatus":
      return { status: "waiting" };
    case "deviceCancel":
      break;
    case "default":
      defaultId = command.id;
      break;
    case "remove":
      providers = providers.filter((p) => p.id !== command.id);
      break;
    case "gateway": {
      const id = command.id ?? "design";
      providers = [
        ...providers.filter((p) => p.id !== id),
        {
          id,
          name: command.name,
          baseUrl: command.baseUrl,
          kind: "customGateway",
          auth: command.envKey ? "environmentVariable" : "none",
          envKey: command.envKey,
          canEdit: true,
        },
      ];
      break;
    }
  }
  return { ok: true };
}

export function CustomProviderFixture() {
  const [open, setOpen] = useState(true);
  const [selected, setSelected] = useState<"bedrock" | "vertex" | null>(null);
  const claude = query.get("providers") === "claude",
    cloud = query.has("cloud");
  return (
    <TooltipProvider>
      <Button onClick={() => setOpen(true)}>Connections</Button>
      <ProviderConnectionDialog
        provider={claude ? "claude" : "codex"}
        name={claude ? "Claude Code" : "Codex"}
        open={open}
        onOpenChange={setOpen}
        method="account"
        onMethodChange={() => setSelected(null)}
        connected
        busy={false}
        codexProviders={!claude && !cloud ? manage : undefined}
        claudeRoutes={
          claude && !cloud
            ? [
                {
                  id: "bedrock",
                  description: "Use AWS credentials from this computer.",
                  selected: selected === "bedrock",
                  detail: "AWS credentials",
                  fields: onSaved => (
                    <BedrockConnectionFields onSaved={onSaved}
                      adding={selected !== "bedrock"}
                      needsAttention={false}
                      onSave={async () => setSelected("bedrock")}
                    />
                  ),
                },
                {
                  id: "vertex",
                  description: "Use Google Cloud credentials from this computer.",
                  selected: selected === "vertex",
                  detail: "my-project-123",
                  fields: onSaved => (
                    <VertexConnectionFields onSaved={onSaved}
                      adding={selected !== "vertex"}
                      needsAttention={query.has("signedOut")}
                      onSave={async () => setSelected("vertex")}
                    />
                  ),
                },
              ]
            : undefined
        }
      >
        <p className="text-fg2 text-xs">Connected with your account.</p>
      </ProviderConnectionDialog>
    </TooltipProvider>
  );
}
