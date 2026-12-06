import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../shared/ui/primitives/select";
import { Switch } from "../../shared/ui/primitives/switch";
import {
  CLAUDE_IDLE_TIMEOUT_OPTIONS,
  DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES,
  useClaudeAutoMemoryEnabled,
  useClaudeIdleCompactionEnabled,
  useClaudeIdleTimeoutMinutes,
  useClaudeOutputStyle,
} from "../agent/reliability-settings";
import { CLAUDE_OUTPUT_STYLES, isClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import { SettingsRow } from "./settings-ui";

// The parent applies the complete preference payload to loaded Local and cloud chats.
export function ClaudeProviderSettings({ onChange }: { onChange: () => void }) {
  const [autoMemoryEnabled, setAutoMemoryEnabled] = useClaudeAutoMemoryEnabled();
  const [idleTimeoutMinutes, setIdleTimeoutMinutes] = useClaudeIdleTimeoutMinutes();
  const [idleCompactionEnabled, setIdleCompactionEnabled] = useClaudeIdleCompactionEnabled();
  const [outputStyle, setOutputStyle] = useClaudeOutputStyle();

  return (
    <>
      <SettingsRow label="Output style" hint="For new chats. Open chats keep theirs.">
        <Select
          value={outputStyle}
          onValueChange={(value) => {
            if (!isClaudeOutputStyle(value)) return;
            setOutputStyle(value);
            onChange();
          }}
        >
          <SelectTrigger width="fixed" aria-label="Claude output style"><SelectValue /></SelectTrigger>
          <SelectContent>
            {CLAUDE_OUTPUT_STYLES.map((style) => (
              <SelectItem key={style} value={style}>{style}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow
        label="Auto memory"
        hint="Remembers project context across chats"
      >
        <Switch
          checked={autoMemoryEnabled}
          onCheckedChange={(enabled) => {
            setAutoMemoryEnabled(enabled);
            onChange();
          }}
          aria-label="Claude auto memory"
        />
      </SettingsRow>
      <SettingsRow
        label="Keep sessions active"
        hint={
          <>
            <span className="block">How long Claude stays ready between turns</span>
            {idleTimeoutMinutes > DEFAULT_CLAUDE_IDLE_TIMEOUT_MINUTES && (
              <span className="text-yellow-text block">Longer sessions use more memory.</span>
            )}
          </>
        }
      >
        <Select
          value={String(idleTimeoutMinutes)}
          onValueChange={(value) => {
            const option = CLAUDE_IDLE_TIMEOUT_OPTIONS.find(
              (candidate) => String(candidate.minutes) === value,
            );
            if (!option) return;
            setIdleTimeoutMinutes(option.minutes);
            onChange();
          }}
        >
          <SelectTrigger width="fixed"><SelectValue /></SelectTrigger>
          <SelectContent>
            {CLAUDE_IDLE_TIMEOUT_OPTIONS.map((option) => (
              <SelectItem key={option.minutes} value={String(option.minutes)}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow
        label="Idle compaction"
        hint="While the session is idle"
        htmlFor="claude-idle-compaction"
      >
        <Switch
          id="claude-idle-compaction"
          checked={idleCompactionEnabled}
          onCheckedChange={(enabled) => {
            setIdleCompactionEnabled(enabled);
            onChange();
          }}
          aria-label="Claude idle compaction"
        />
      </SettingsRow>
    </>
  );
}
