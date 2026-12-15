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

const WAIT_LABEL = "Wait for every check";

/** Personal merge defaults: the method one-click Merge uses and which checks hold it. */
export function MergingSection() {
  const method = usePreferredGithubMergeMethod();
  const waitForAll = useWaitForAllChecks();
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
      </SettingsList>
    </SettingsSection>
  );
}
