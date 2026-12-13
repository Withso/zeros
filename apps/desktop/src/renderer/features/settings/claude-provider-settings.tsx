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
  useClaudeAutoCompactWindow,
  useClaudeAutoMemoryEnabled,
  useClaudeIdleCompactionEnabled,
  useClaudeIdleTimeoutMinutes,
  useClaudeOutputStyle,
} from "../agent/reliability-settings";
import { CLAUDE_OUTPUT_STYLES, isClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import {
  CLAUDE_AUTO_COMPACT_WINDOWS,
  isClaudeAutoCompactWindow,
  type ClaudeAutoCompactWindow,
} from "@zeros/protocol/context-usage";
import { SettingsRow } from "./settings-ui";

const AUTO_COMPACT_DEFAULT = "default";

function autoCompactWindowLabel(tokens: ClaudeAutoCompactWindow): string {
  return tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${tokens / 1_000}K`;
}

// The parent applies the complete preference payload to loaded Local and cloud chats.
export function ClaudeProviderSettings({ onChange }: { onChange: () => void }) {
  const [autoMemoryEnabled, setAutoMemoryEnabled] = useClaudeAutoMemoryEnabled();
  const [idleTimeoutMinutes, setIdleTimeoutMinutes] = useClaudeIdleTimeoutMinutes();
  const [idleCompactionEnabled, setIdleCompactionEnabled] = useClaudeIdleCompactionEnabled();
  const [outputStyle, setOutputStyle] = useClaudeOutputStyle();
  const [autoCompactWindow, setAutoCompactWindow] = useClaudeAutoCompactWindow();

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
      <SettingsRow label="Auto-compact at" hint="Claude compacts as the context nears this size">
        <Select
          value={autoCompactWindow === null ? AUTO_COMPACT_DEFAULT : String(autoCompactWindow)}
          onValueChange={(value) => {
            const tokens = value === AUTO_COMPACT_DEFAULT ? null : Number(value);
            if (tokens !== null && !isClaudeAutoCompactWindow(tokens)) return;
            setAutoCompactWindow(tokens);
            onChange();
          }}
        >
          <SelectTrigger width="fixed" aria-label="Claude auto-compact at"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTO_COMPACT_DEFAULT}>Default</SelectItem>
            {CLAUDE_AUTO_COMPACT_WINDOWS.map((tokens) => (
              <SelectItem key={tokens} value={String(tokens)}>{autoCompactWindowLabel(tokens)}</SelectItem>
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
