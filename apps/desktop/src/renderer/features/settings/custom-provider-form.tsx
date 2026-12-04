import { useEffect, useRef, useState } from "react";
import {
  codexProviderCommand,
  type CodexProvider,
  type CodexProviderCommand,
  type ProviderDevice,
  type ProviderResult,
  type ProviderSaveWarning,
} from "@zeros/protocol/codex-providers";
import { Copy } from "lucide-react";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { ProviderDrawerFooter } from "./provider-drawer-footer";
import { Switch } from "../../shared/ui/primitives/switch";
import { Field } from "../../shared/ui/primitives/field";
import { Button, Input } from "../../shared/ui";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../shared/ui/primitives/select";
import { shellOpenUrl } from "../../platform/app";

export type ManageProvider = (
  command: CodexProviderCommand,
) => Promise<ProviderResult>;
export const providerKinds = [
  {
    id: "gateway",
    label: "Custom gateway",
    description: "Connect an OpenAI-compatible endpoint.",
  },
  {
    id: "amazon-bedrock",
    label: "Amazon Bedrock (Mantle)",
    description: "Use the AWS Mantle endpoint.",
  },
  {
    id: "amazon-bedrock-runtime",
    label: "Amazon Bedrock Runtime",
    description: "Connect with an AWS profile or environment.",
  },
  {
    id: "gcp",
    label: "Google Cloud Vertex AI",
    description: "Connect with Google Cloud credentials.",
  },
] as const;
export type ProviderKind = (typeof providerKinds)[number]["id"];

export function CustomProviderForm({
  kind,
  current,
  manage,
  saved,
  busy,
  setBusy,
  device,
  setDevice,
  canChangeDefault,
  isDefault,
}: {
  kind: ProviderKind;
  current?: CodexProvider;
  manage: ManageProvider;
  saved: (warning?: ProviderSaveWarning) => void;
  canChangeDefault: boolean;
  isDefault: boolean;
  device?: ProviderDevice;
  setDevice: (device?: ProviderDevice) => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const gateway = current?.kind === "customGateway" ? current : undefined;
  const bedrock = current?.kind === "bedrock" ? current : undefined;
  const gcp = current?.kind === "gcp" ? current : undefined;
  const [name, setName] = useState(current?.name ?? "");
  const [url, setUrl] = useState(current?.baseUrl ?? "");
  const [auth, setAuth] = useState(gateway?.auth ?? "environmentVariable");
  const [envKey, setEnvKey] = useState(gateway?.envKey ?? "");
  const [region, setRegion] = useState(bedrock?.region ?? "");
  const [profile, setProfile] = useState(bedrock?.profile ?? "");
  const [awsSource, setAwsSource] = useState(
    profile ? "profile" : "environment",
  );
  const [projectId, setProject] = useState(gcp?.projectId ?? "");
  const [location, setLocation] = useState(gcp?.location ?? "global");
  const [credentialFile, setFile] = useState(gcp?.credentialFile ?? "");
  const [deviceReady, setDeviceReady] = useState(false);
  const [makeDefault, setMakeDefault] = useState(false);
  const [warning, setWarning] = useState("");
  const [profiles, setProfiles] = useState<string[]>([]);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    if (gateway?.auth === "externallyConfigured") {
      void manage({ op: "deviceReady", id: gateway.id })
        .then((r) => {
          if (active && "deviceReady" in r) setDeviceReady(r.deviceReady);
        })
        .catch(() => {});
    } else if (kind.startsWith("amazon-bedrock")) {
      void manage({ op: "aws" })
        .then((r) => {
          if (active && "profiles" in r) {
            setProfiles(r.profiles);
            if (r.govCloudWarning)
              setWarning(
                "Your current AWS configuration has a GovCloud requirements warning.",
              );
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [gateway?.auth, gateway?.id, kind, manage]);
  useEffect(() => {
    if (!device) return;
    let active = true,
      terminal = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await manage({
          op: "deviceStatus",
          ticket: device.ticket,
        });
        if (!active) return;
        if ("status" in result && result.status === "waiting")
          timer = setTimeout(poll, 1500);
        else {
          terminal = true;
          if ("status" in result && result.status === "succeeded") saved();
          else {
            setDevice(undefined);
            setError("Device sign-in ended. Try again.");
          }
        }
      } catch {
        if (active) {
          setDevice(undefined);
          setError("Could not read device sign-in.");
        }
      }
    };
    timer = setTimeout(poll, 1500);
    return () => {
      active = false;
      clearTimeout(timer);
      if (!terminal)
        void manage({ op: "deviceCancel", ticket: device.ticket }).catch(
          () => {},
        );
    };
  }, [device, manage, saved, setDevice]);
  const command: CodexProviderCommand =
    kind === "gateway"
      ? {
          op: "gateway",
          makeDefault,
          id: gateway?.id,
          name: name.trim(),
          baseUrl: url.trim(),
          ...(auth === "environmentVariable"
            ? { envKey: envKey.trim() }
            : auth === "externallyConfigured"
              ? { preserveAuth: true }
              : {}),
        }
      : kind === "gcp"
        ? {
            op: "vertex",
            makeDefault,
            projectId: projectId.trim(),
            location: location.trim(),
            credentialFile: credentialFile.trim() || undefined,
          }
        : {
            op: "bedrock",
            makeDefault,
            id: kind,
            region: region.trim(),
            profile: awsSource === "profile" ? profile.trim() : undefined,
          };
  async function submit(input: CodexProviderCommand) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const r = await manage(input);
      if (!alive.current) {
        if ("ticket" in r)
          void manage({ op: "deviceCancel", ticket: r.ticket }).catch(() => {});
      } else if ("ticket" in r) setDevice(r);
      else if ("ok" in r) saved(r.warning);
      else setError("Could not complete the provider request.");
    } catch {
      if (alive.current)
        setError(
          kind === "gcp"
            ? "Check gcloud and your Google Cloud credentials."
            : kind.startsWith("amazon-bedrock")
              ? "Check your AWS credentials, profile and region."
              : "Could not complete the provider request.",
        );
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  if (device)
    return (
      <div
        className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 pb-4"
        aria-label="Device sign-in"
      >
        <p className="text-fg2 text-xs">
          Enter this code on the verification page.
        </p>
        <div className="border-border1 flex items-center justify-between gap-2 rounded-md border px-3 py-1">
          <code className="text-fg1 font-mono text-sm">{device.userCode}</code>
          <IconButton
            label="Copy code"
            size="standard"
            onClick={() =>
              void navigator.clipboard
                .writeText(device.userCode)
                .catch(() => setError("Could not copy the code."))
            }
          >
            <Copy />
          </IconButton>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            onClick={() =>
              void shellOpenUrl(device.verificationUrl).catch(() =>
                setError("Could not open the verification page."),
              )
            }
          >
            Open verification page
          </Button>
          <Button variant="ghost" onClick={() => setDevice(undefined)}>
            Cancel
          </Button>
        </div>
        <p role="status" aria-live="polite" className="text-fg2 text-xs">
          Waiting for sign-in…
        </p>
        {error && (
          <p role="alert" className="text-red-text text-xs">
            {error}
          </p>
        )}
      </div>
    );
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(command);
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
        {kind === "gateway" ? (
          <>
            <Field label="Name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={100}
              />
            </Field>
            <Field label="Base URL">
              <Input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://gateway.example/v1"
                required
                type="url"
              />
            </Field>
            <ProviderSelect
              label="Authentication"
              value={auth}
              onChange={(value) => setAuth(value as typeof auth)}
              disabled={gateway?.auth === "externallyConfigured"}
              options={
                gateway?.auth === "externallyConfigured"
                  ? [
                      [
                        "externallyConfigured",
                        deviceReady
                          ? "Device sign-in"
                          : "Externally configured",
                      ],
                    ]
                  : [
                      ["environmentVariable", "API key environment variable"],
                      ["none", "None"],
                    ]
              }
            />
            {auth === "environmentVariable" && (
              <Field
                label="Environment variable"
                hint="Enter the variable name only."
              >
                <Input
                  value={envKey}
                  onChange={(e) => setEnvKey(e.target.value)}
                  placeholder="GATEWAY_API_KEY"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              </Field>
            )}
            {auth === "externallyConfigured" && deviceReady && gateway && (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void submit({ op: "deviceStart", id: gateway.id })
                }
              >
                Start device sign-in
              </Button>
            )}
          </>
        ) : kind === "gcp" ? (
          <>
            <Field label="Project ID">
              <Input
                value={projectId}
                onChange={(e) => setProject(e.target.value)}
                required
              />
            </Field>
            <Field label="Location">
              <Input
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                required
              />
            </Field>
            <Field label="Credential file path" optional>
              <Input
                value={credentialFile}
                onChange={(e) => setFile(e.target.value)}
                placeholder="/path/to/credentials.json"
              />
            </Field>
          </>
        ) : (
          <>
            <ProviderSelect
              label="AWS credentials"
              value={awsSource}
              onChange={setAwsSource}
              options={[
                ["environment", "Environment"],
                ["profile", "AWS profile"],
              ]}
            />
            {awsSource === "profile" && (
              <Field label="AWS profile">
                <Input
                  value={profile}
                  onChange={(e) => setProfile(e.target.value)}
                  list="codex-aws-profiles"
                  required
                />
              </Field>
            )}
            <datalist id="codex-aws-profiles">
              {profiles.map((value) => (
                <option key={value} value={value} />
              ))}
            </datalist>
            <Field label="AWS region">
              <Input
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder="us-east-1"
                required
              />
            </Field>
            {warning && (
              <p role="status" className="text-fg2 text-xs">
                {warning}
              </p>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-red-text text-xs">
            {error}
          </p>
        )}
        <label className="flex items-center justify-between gap-3 text-xs">
          Default for new chats
          <Switch
            aria-label="Default for new chats"
            checked={isDefault || makeDefault}
            disabled={isDefault || !canChangeDefault || busy}
            onCheckedChange={setMakeDefault}
          />
        </label>
      </div>
      <ProviderDrawerFooter
        saving={busy}
        disabled={!codexProviderCommand.safeParse(command).success}
      />
    </form>
  );
}

function ProviderSelect({
  label,
  value,
  onChange,
  options,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: string[][];
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-fg1 text-xs font-medium">{label}</span>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([id, text]) => (
            <SelectItem key={id} value={id}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
