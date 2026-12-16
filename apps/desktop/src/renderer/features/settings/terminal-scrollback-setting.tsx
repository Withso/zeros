import {
  TERMINAL_SCROLLBACK_SIZES,
  terminalScrollbackBytes,
} from "@zeros/protocol/terminal-scrollback";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { setTerminalScrollbackBytes, useTerminalScrollbackBytes } from "./terminal-scrollback";
import { SettingsRow } from "./settings-ui";

export function TerminalScrollbackSetting() {
  const bytes = useTerminalScrollbackBytes();
  return (
    <SettingsRow label="Terminal scrollback" hint="Kept per terminal. Wider terminals keep fewer lines.">
      <Select value={String(bytes)} onValueChange={value => setTerminalScrollbackBytes(terminalScrollbackBytes(Number(value)))}>
        <SelectTrigger width="fixed" aria-label="Terminal scrollback">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TERMINAL_SCROLLBACK_SIZES.map(size => (
            <SelectItem key={size} value={String(size)}>{size / (1024 * 1024)} MB</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}
