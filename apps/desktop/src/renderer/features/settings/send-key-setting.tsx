import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { sendKeyNames, setSendKey, useSendKey } from "./send-key";
import { SettingsRow } from "./settings-ui";

export function SendKeySetting() {
  const sendKey = useSendKey();
  return (
    <SettingsRow
      label="Send messages with"
      hint={sendKey === "enter"
        ? "↵ sends. ⇧↵ adds a line."
        : `↵ adds a line. ${sendKeyNames(sendKey).glyph} sends.`}
    >
      <Select value={sendKey} onValueChange={value => setSendKey(value === "mod-enter" ? "mod-enter" : "enter")}>
        <SelectTrigger width="fixed" aria-label="Send messages with">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="enter">{sendKeyNames("enter").label}</SelectItem>
          <SelectItem value="mod-enter">{sendKeyNames("mod-enter").label}</SelectItem>
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}
