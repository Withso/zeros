import { useContext, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, SlidersHorizontal, type LucideIcon } from "lucide-react";
import type { AgentSessionConfigOption } from "@zeros/protocol/agent-events";
import { Button } from "@/renderer/shared/ui/primitives/button";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/renderer/shared/ui/primitives/dropdown-menu";
import { ComposerConcealedContext } from "./composer-concealed";
import { sessionOptionLabel, type SelectSessionOption } from "./session-config-options";

type ChangeSessionOption = (configId: string, value: string | boolean) => void;

export interface AgentSessionOptionsProps {
  options: readonly AgentSessionConfigOption[];
  onChange: ChangeSessionOption;
  pending?: boolean;
}

function SessionOptionsMenu({ label, title, disabled, trigger, children }: {
  label: string;
  title?: string;
  disabled?: boolean;
  trigger: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const concealed = useContext(ComposerConcealedContext);
  useEffect(() => {
    if ((concealed || disabled) && open) setOpen(false);
  }, [concealed, disabled, open]);
  return (
    <DropdownMenu open={open && !concealed && !disabled} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" disabled={disabled} aria-label={label} title={title}>{trigger}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function Choices({ option, onChange }: { option: SelectSessionOption; onChange: ChangeSessionOption }) {
  return (
    <DropdownMenuRadioGroup value={option.currentValue} onValueChange={value => onChange(option.id, value)}>
      {option.options.map(choice => (
        <DropdownMenuRadioItem key={choice.value} value={choice.value} title={choice.description}>
          {choice.group ? `${choice.group} / ${choice.name}` : choice.name}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}

export function AgentSessionOptionPill({ option, label = option.name, icon: Icon, iconOnly, onChange, pending }: {
  option: SelectSessionOption;
  label?: string;
  icon?: LucideIcon;
  iconOnly?: boolean;
  onChange: ChangeSessionOption;
  pending?: boolean;
}) {
  const currentValueLabel = sessionOptionLabel(option);
  return (
    <SessionOptionsMenu
      label={`${label}: ${currentValueLabel}`}
      title={iconOnly ? currentValueLabel : option.description}
      disabled={pending || !option.options.length}
      trigger={<>
        {Icon && <Icon aria-hidden="true" />}
        {!iconOnly && <><span className="max-w-32 truncate">{currentValueLabel}</span><ChevronDown aria-hidden="true" /></>}
      </>}
    >
      <Choices option={option} onChange={onChange} />
    </SessionOptionsMenu>
  );
}

export function AgentSessionOptions({ options, onChange, pending }: AgentSessionOptionsProps) {
  if (!options.length) return null;
  return (
    <SessionOptionsMenu label="Session options" disabled={pending} trigger={<><SlidersHorizontal aria-hidden="true" />Options</>}>
      {options.map(option => option.type === "boolean" ? (
        <DropdownMenuCheckboxItem
          key={option.id}
          checked={option.currentValue}
          title={option.description}
          onCheckedChange={value => onChange(option.id, value)}
        >
          {option.name}
        </DropdownMenuCheckboxItem>
      ) : (
        <DropdownMenuSub key={option.id}>
          <DropdownMenuSubTrigger disabled={!option.options.length} title={option.description}>
            {option.name} · {sessionOptionLabel(option)}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <Choices option={option} onChange={onChange} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ))}
    </SessionOptionsMenu>
  );
}
