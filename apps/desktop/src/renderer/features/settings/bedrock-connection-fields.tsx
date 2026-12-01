import { useState } from "react";
import { Button, Input } from "../../shared/ui";
import { toast } from "../../shared/ui/primitives/elements";

export function BedrockConnectionFields({ region, profile, onSave }: {
  region?: string;
  profile?: string;
  onSave: (region?: string, profile?: string) => Promise<void>;
}) {
  const [regionDraft, setRegion] = useState(region ?? "");
  const [profileDraft, setProfile] = useState(profile ?? "");
  const [saving, setSaving] = useState(false);
  return (
    <form className="flex flex-col items-start gap-3" onSubmit={async event => {
      event.preventDefault();
      if (saving) return;
      setSaving(true);
      try {
        await onSave(regionDraft.trim() || undefined, profileDraft.trim() || undefined);
        toast.success("Provider settings saved");
      } catch { toast.error("Could not save Bedrock settings."); }
      finally { setSaving(false); }
    }}>
      <p className="text-fg2 text-xs">Uses AWS credentials from this computer. Leave fields empty to use your AWS configuration.</p>
      <label className="flex w-full flex-col gap-1 text-xs">
        AWS region
        <Input value={regionDraft} placeholder="us-east-1" maxLength={64} pattern="[a-z]{2}(-[a-z0-9]+)+-[0-9]+"
          autoComplete="off" spellCheck={false} onChange={event => setRegion(event.target.value)} />
      </label>
      <label className="flex w-full flex-col gap-1 text-xs">
        AWS profile
        <Input value={profileDraft} placeholder="default" maxLength={128}
          autoComplete="off" spellCheck={false} onChange={event => setProfile(event.target.value)} />
      </label>
      <Button type="submit" variant="secondary" disabled={saving || (regionDraft === (region ?? "") && profileDraft === (profile ?? ""))}>Save</Button>
    </form>
  );
}
