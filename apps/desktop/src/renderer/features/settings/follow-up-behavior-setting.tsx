import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { setFollowUpBehavior, useFollowUpBehavior } from "./follow-up-behavior";
import { useSendKey } from "./send-key";
import { SettingsRow } from "./settings-ui";

export function FollowUpBehaviorSetting() {
  const behavior = useFollowUpBehavior();
  // While ⌘↵ sends, no key is left for the other way: a button has it.
  const hasKey = useSendKey() === "enter";
  return (
    <SettingsRow
      label="Follow-up messages"
      hint={behavior === "queue"
        ? hasKey ? "Queue, or steer mid-turn with ⌘↵." : "Queue, or steer from the queued message."
        : hasKey ? "Steer mid-turn, or queue with ⌘↵." : "Steer mid-turn, or queue with the Send button."}
    >
      <Select value={behavior} onValueChange={value => setFollowUpBehavior(value === "steer" ? "steer" : "queue")}>
        <SelectTrigger width="fixed" aria-label="Follow-up messages">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="queue">Queue</SelectItem>
          <SelectItem value="steer">Steer</SelectItem>
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}
