import { runDeviceLogin, type DeviceHandoff } from "./provider-device";
import {
  codexProviderCommand,
  providerEnvKey,
  type CodexProvider,
  type ProviderResult,
} from "@zeros/protocol/codex-providers";
import type { CodexAppServerHandle } from "./app-server";
import type { ModelProviderListResponse } from "./generated/v2/ModelProviderListResponse";
import type { ModelProviderSummary } from "./generated/v2/ModelProviderSummary";
import type { GatewayOAuthReadResponse } from "./generated/v2/GatewayOAuthReadResponse";
import type { BedrockDiscoverResponse } from "./generated/v2/BedrockDiscoverResponse";

import type { BedrockCheckGovCloudRequirementsResponse } from "./generated/v2/BedrockCheckGovCloudRequirementsResponse";
import type { ModelProviderConfigWriteResponse } from "./generated/v2/ModelProviderConfigWriteResponse";

function summary(row: ModelProviderSummary): CodexProvider {
  let baseUrl: string | null = null;
  try {
    const url = new URL(row.baseUrl ?? "");
    if (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      baseUrl = url.href;
  } catch {
    /* Native omits endpoints that cannot be safely displayed. */
  }
  const common = { id: row.id, name: row.name, canEdit: row.canEdit, baseUrl };
  const settings = row.settings;
  switch (settings.type) {
    case "openai":
      return { ...common, kind: settings.type };
    case "customGateway":
      return {
        ...common,
        kind: settings.type,
        auth: settings.auth.mode,
        envKey:
          "envKey" in settings.auth
            ? providerEnvKey.safeParse(settings.auth.envKey).data
            : undefined,
      };
    case "gcp":
      return {
        ...common,
        kind: settings.type,
        projectId: settings.projectId ?? undefined,
        location: settings.location ?? undefined,
        credentialFile: settings.credentialFile ?? undefined,
      };
    case "bedrock":
      return {
        ...common,
        kind: settings.type,
        profile: settings.profile ?? undefined,
        region: settings.region ?? undefined,
      };
  }
}

export async function manageCodexProviders(
  runtime: CodexAppServerHandle,
  input: unknown,
  handoff?: DeviceHandoff,
): Promise<ProviderResult> {
  const parsed = codexProviderCommand.safeParse(input);
  if (!parsed.success) throw new Error("Invalid provider settings.");
  const command = parsed.data;
  let catalog: ModelProviderListResponse;
  try {
    catalog = await runtime.requestTyped<
      "modelProvider/list",
      ModelProviderListResponse
    >("modelProvider/list", {}, { timeoutMs: 5000 });
  } catch (error) {
    const code = (error as { code?: number } | null)?.code;
    const missingMethod =
      code === -32601 ||
      (code === -32600 &&
        error instanceof Error &&
        error.message.includes("unknown variant `modelProvider/list`"));
    if (command.op === "list" && missingMethod)
      return {
        supported: false,
        providers: [],
        defaultId: "",
        canChangeDefault: false,
      };
    throw new Error("Could not read Codex providers.");
  }
  const providers = catalog.data.map(summary);
  const current =
    "id" in command ? providers.find((p) => p.id === command.id) : undefined;
  if (
    "makeDefault" in command &&
    command.makeDefault &&
    !catalog.canChangeDefault
  )
    throw new Error("The default provider is managed.");
  try {
    switch (command.op) {
      case "list":
        return {
          supported: true,
          providers,
          defaultId: catalog.defaultProviderId,
          canChangeDefault: catalog.canChangeDefault,
        };
      case "default":
        if (!catalog.canChangeDefault || !current) break;
        await runtime.requestTyped("modelProvider/default/set", {
          providerId: current.id,
        });
        return { ok: true };
      case "remove":
        if (
          !current?.canEdit ||
          current.kind === "openai" ||
          catalog.defaultProviderId === current.id
        )
          break;
        await runtime.requestTyped("config/value/write", {
          keyPath: "model_providers." + current.id,
          value: null,
          mergeStrategy: "replace",
        });
        return { ok: true };
      case "gateway": {
        if (
          command.id &&
          (!current?.canEdit || current.kind !== "customGateway")
        )
          break;
        if (
          Boolean(command.preserveAuth) !==
          (current?.kind === "customGateway" &&
            current.auth === "externallyConfigured")
        )
          break;
        const written = await runtime.requestTyped<
          "modelProvider/config/write",
          ModelProviderConfigWriteResponse
        >("modelProvider/config/write", {
          settings: {
            type: "customGateway",
            providerId: command.id,
            name: command.name,
            baseUrl: command.baseUrl,
            ...(command.preserveAuth ? {} : { envKey: command.envKey ?? null }),
          },
        });
        if (
          command.makeDefault &&
          written.provider.id !== catalog.defaultProviderId
        ) {
          try {
            await runtime.requestTyped("modelProvider/default/set", {
              providerId: written.provider.id,
            });
          } catch {
            return { ok: true, warning: "default" };
          }
        }
        return { ok: true };
      }
      case "aws": {
        const discovery = await runtime.requestTyped<
          "account/bedrock/discover",
          BedrockDiscoverResponse
        >("account/bedrock/discover", {});
        const check = await runtime.requestTyped<
          "account/bedrock/checkGovCloudRequirements",
          BedrockCheckGovCloudRequirementsResponse
        >("account/bedrock/checkGovCloudRequirements", {});
        return {
          profiles: discovery.profiles.map((profile) => profile.name),
          govCloudWarning: check.shouldWarn,
        };
      }
      case "bedrock":
        if (current && !current.canEdit) break;
        // Native setup also changes the default. A plain save uses config/write.
        if (!command.makeDefault) {
          await runtime.requestTyped("modelProvider/config/write", {
            settings: {
              type: "bedrock",
              providerId: command.id,
              region: command.region,
              profile: command.profile ?? null,
            },
          });
          return { ok: true };
        }
        await runtime.requestTyped(
          "account/bedrock/setup",
          {
            ...(command.profile
              ? { type: "profile" as const, profile: command.profile }
              : { type: "environment" as const }),
            providerId: command.id,
            region: command.region,
          },
          { timeoutMs: 30_000 },
        );
        try {
          const check = await runtime.requestTyped<
            "account/bedrock/checkGovCloudRequirements",
            BedrockCheckGovCloudRequirementsResponse
          >("account/bedrock/checkGovCloudRequirements", {});
          return {
            ok: true,
            warning: check.shouldWarn ? "govCloud" : undefined,
          };
        } catch {
          return { ok: true, warning: "govCloudCheck" };
        }
      case "vertex":
        if (providers.some((p) => p.kind === "gcp" && !p.canEdit)) break;
        if (!command.makeDefault) {
          await runtime.requestTyped("modelProvider/config/write", {
            settings: {
              type: "gcp",
              providerId: "gcp",
              projectId: command.projectId,
              location: command.location,
              credentialFile: command.credentialFile ?? null,
            },
          });
          return { ok: true };
        }
        await runtime.requestTyped(
          "account/gcp/setup",
          {
            projectId: command.projectId,
            location: command.location,
            credentialFile: command.credentialFile ?? null,
          },
          { timeoutMs: 30_000 },
        );
        return { ok: true };
      case "deviceStart":
      case "deviceReady": {
        if (!current || current.kind !== "customGateway") {
          if (command.op === "deviceReady") return { deviceReady: false };
          break;
        }
        const state = await runtime.requestTyped<
          "account/gatewayOAuth/read",
          GatewayOAuthReadResponse
        >("account/gatewayOAuth/read", { modelProvider: current.id });
        const deviceReady = state.required && state.supportsDeviceAuth === true;
        if (command.op === "deviceReady") return { deviceReady };
        if (!deviceReady || !handoff) break;
        return await runDeviceLogin(runtime, current.id, handoff);
      }
    }
  } catch {
    if (command.op === "bedrock")
      throw new Error("Check your AWS credentials, profile and region.");
    if (command.op === "vertex")
      throw new Error(
        "Check gcloud, application credentials, project and location.",
      );
    throw new Error("Codex could not complete this provider action.");
  }
  throw new Error("This provider action is unavailable.");
}
