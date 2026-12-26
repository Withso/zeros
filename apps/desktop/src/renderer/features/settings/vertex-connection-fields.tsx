import { useState } from "react";
import { VERTEX_DEFAULT_REGION, VERTEX_PROJECT_PATTERN, VERTEX_REGION_PATTERN } from "@zeros/protocol/claude-vertex";
import { CopyableCode } from "./copyable-code";
import { ProviderDrawerFooter } from "./provider-drawer-footer";
import { Input } from "../../shared/ui";
import { toast } from "../../shared/ui/primitives/elements";
import { Field } from "../../shared/ui/primitives/field";

export function VertexConnectionFields({ project, region, needsAttention, onSave, onSaved, adding = false }: {
  project?: string;
  region?: string;
  needsAttention: boolean;
  adding?: boolean;
  onSaved: () => void;
  onSave: (project: string | undefined, region: string | undefined) => Promise<void>;
}) {
  const [projectDraft, setProject] = useState(project ?? "");
  const [regionDraft, setRegion] = useState(region ?? "");
  const [saving, setSaving] = useState(false);
  const nextProject = projectDraft.trim();
  const nextRegion = regionDraft.trim();
  const projectError = nextProject && !VERTEX_PROJECT_PATTERN.test(nextProject)
    ? "Enter a project ID such as my-project-123." : undefined;
  const regionError = nextRegion && !VERTEX_REGION_PATTERN.test(nextRegion)
    ? "Enter a region such as global, us or eu." : undefined;
  // A connection set up by hand outside Zeros may already name its project.
  const projectOptional = !adding && !project;
  const incomplete = (!nextProject && !projectOptional) || !!projectError || !!regionError;
  return (
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={async event => {
      event.preventDefault();
      if (saving || incomplete) return;
      setSaving(true);
      try {
        await onSave(nextProject || undefined, nextRegion || undefined);
        toast.success("Provider settings saved");
        onSaved();
      } catch { toast.error("Could not save Google Cloud settings."); }
      finally { setSaving(false); }
    }}>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4">
        <p className="text-fg2 text-xs">Uses Google Cloud credentials from this computer. To sign in, run this in a terminal:</p>
        <CopyableCode value="gcloud auth application-default login" label="Copy command" />
        {needsAttention && <p role="status" className="text-red-text text-xs">Your Google Cloud sign-in is missing or has expired.</p>}
        <Field label="Project ID" optional={projectOptional} error={projectError} className="w-full">
          <Input value={projectDraft} placeholder="my-project-123" maxLength={30}
            autoComplete="off" spellCheck={false} onChange={event => setProject(event.target.value)} />
        </Field>
        <Field label="Region" optional error={regionError} hint="Newer models need global, us or eu." className="w-full">
          <Input value={regionDraft} placeholder={VERTEX_DEFAULT_REGION} maxLength={63}
            autoComplete="off" spellCheck={false} onChange={event => setRegion(event.target.value)} />
        </Field>
      </div>
      <ProviderDrawerFooter saving={saving} disabled={incomplete ||
        (!adding && nextProject === (project ?? "") && nextRegion === (region ?? ""))} />
    </form>
  );
}
