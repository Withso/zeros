import { useState } from "react";
import { AWS_PROFILE_PATTERN, AWS_REGION_PATTERN } from "@zeros/protocol/claude-bedrock";
import { ProviderDrawerFooter } from "./provider-drawer-footer";
import { Input } from "../../shared/ui";
import { toast } from "../../shared/ui/primitives/elements";
import { Field } from "../../shared/ui/primitives/field";

export function BedrockConnectionFields({ region, profile, needsAttention, onSave, onSaved, adding = false }: {
  region?: string;
  profile?: string;
  needsAttention: boolean;
  adding?: boolean;
  onSaved: () => void;
  onSave: (region?: string, profile?: string) => Promise<void>;
}) {
  const [regionDraft, setRegion] = useState(region ?? "");
  const [profileDraft, setProfile] = useState(profile ?? "");
  const [saving, setSaving] = useState(false);
  const nextRegion = regionDraft.trim();
  const nextProfile = profileDraft.trim();
  const regionError = nextRegion && !AWS_REGION_PATTERN.test(nextRegion)
    ? "Enter an AWS region such as us-east-1." : undefined;
  const profileError = nextProfile && !AWS_PROFILE_PATTERN.test(nextProfile)
    ? "Use letters, numbers, spaces, or _ + = , . @ -." : undefined;
  return (
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={async event => {
      event.preventDefault();
      if (saving || regionError || profileError) return;
      setSaving(true);
      try {
        await onSave(nextRegion || undefined, nextProfile || undefined);
        toast.success("Provider settings saved");
        onSaved();
      } catch { toast.error("Could not save Bedrock settings."); }
      finally { setSaving(false); }
    }}>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4">
        <p className="text-fg2 text-xs">Uses AWS credentials from this computer. Leave fields empty to use your AWS configuration.</p>
        {needsAttention && <p role="status" className="text-red-text text-xs">Refresh your AWS credentials and check the selected profile.</p>}
        <Field label="AWS region" optional error={regionError} className="w-full">
          <Input value={regionDraft} placeholder="us-east-1" maxLength={64}
            autoComplete="off" spellCheck={false} onChange={event => setRegion(event.target.value)} />
        </Field>
        <Field label="AWS profile" optional error={profileError} className="w-full">
          <Input value={profileDraft} placeholder="default" maxLength={128}
            autoComplete="off" spellCheck={false} onChange={event => setProfile(event.target.value)} />
        </Field>
      </div>
      <ProviderDrawerFooter saving={saving} disabled={!!regionError || !!profileError ||
        (!adding && nextRegion === (region ?? "") && nextProfile === (profile ?? ""))} />
    </form>
  );
}
