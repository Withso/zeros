import { SettingsList, SettingsRow, SettingsSection, SETTINGS_CARD_LIST_CLS } from "./settings-ui";
import { Switch } from "../../shared/ui/primitives/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import {
  GITHUB_MERGE_METHODS,
  GITHUB_MERGE_METHOD_LABELS,
  GITHUB_REVIEW_KEY,
  savePreferredMergeMethod,
  usePreferredGithubMergeMethod,
} from "../../platform/pr-merge-method";
import { setWaitForAllChecks, useWaitForAllChecks } from "./wait-for-all-checks";
import { autoMergeWhenReady, deleteBranchAfterMerge } from "../../platform/merge-preferences";

const WAIT_LABEL = "Wait for every check";
const AUTO_MERGE_LABEL = "Auto-merge when checks pass";
const DELETE_LABEL = "Delete branch after merge";

/** Personal merge defaults: the method one-click Merge uses and which checks hold it. */
export function MergingSection() {
  const method = usePreferredGithubMergeMethod();
  const waitForAll = useWaitForAllChecks();
  const deleteBranch = deleteBranchAfterMerge.use();
  const autoMerge = autoMergeWhenReady.use();
  return (
    <SettingsSection title="Merging">
      <SettingsList className={SETTINGS_CARD_LIST_CLS}>
        <SettingsRow
          label="Merge method"
          hint="Used by Merge in the PR bar, on Home and in Review. Falls back to the first method a repository allows."
        >
          <Select value={method} onValueChange={(value) => savePreferredMergeMethod(GITHUB_REVIEW_KEY, value)}>
            <SelectTrigger width="fixed" aria-label="Merge method">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {GITHUB_MERGE_METHODS.map((id) => (
                <SelectItem key={id} value={id}>{GITHUB_MERGE_METHOD_LABELS[id]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow
          label={WAIT_LABEL}
          hint="Merge stays off until optional checks finish and pass too, not only required ones."
        >
          <Switch aria-label={WAIT_LABEL} checked={waitForAll} onCheckedChange={setWaitForAllChecks} />
        </SettingsRow>
        <SettingsRow
          label={AUTO_MERGE_LABEL}
          hint="While required checks run, the PR bar offers Merge when ready. GitHub merges once they pass, if the repository allows auto-merge."
        >
          <Switch aria-label={AUTO_MERGE_LABEL} checked={autoMerge} onCheckedChange={autoMergeWhenReady.set} />
        </SettingsRow>
        <SettingsRow
          label={DELETE_LABEL}
          hint="Deletes the PR's branch on GitHub after Zeros merges it, unless the repository already does."
        >
          <Switch aria-label={DELETE_LABEL} checked={deleteBranch} onCheckedChange={deleteBranchAfterMerge.set} />
        </SettingsRow>
      </SettingsList>
    </SettingsSection>
  );
}
