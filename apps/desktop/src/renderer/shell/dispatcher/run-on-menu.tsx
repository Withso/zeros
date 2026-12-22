import { Check, ChevronDown, Cloud, Laptop, Server } from "lucide-react";
import { remoteMachines, type RemoteMachine } from "../../features/remote-hosts/remote-workspaces-sync";
import { Button } from "../../shared/ui/primitives/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import type { CreatePlacement } from "./create-placement";

const placements = [
  { key: "local", label: "This Mac", Icon: Laptop },
  { key: "cloud", label: "Cloud", Icon: Cloud },
] as const;

export function RunOnMenu({ machines, value, disabled, onPlacement, onMachine }: {
  machines: readonly RemoteMachine[];
  value: CreatePlacement | RemoteMachine;
  disabled: boolean;
  onPlacement(placement: CreatePlacement): void;
  onMachine?(machine: RemoteMachine): void;
}) {
  const selected = typeof value === "string" ? placements.find(p => p.key === value)! : { Icon: Server, label: value.name };
  return (
    <div className="ml-auto min-w-0">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button aria-label="Run on" disabled={disabled} variant="ghost" className="h-7 max-w-full gap-1.5 px-2 text-sm font-normal">
            <selected.Icon strokeWidth={1.5} aria-hidden />
            <span className="truncate">{selected.label}</span>
            <ChevronDown className="size-3" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {placements.map(({ key, label, Icon }) => (
            <DropdownMenuItem key={key} disabled={disabled} onSelect={() => onPlacement(key)}>
              <Icon strokeWidth={1.5} aria-hidden />
              <span className="flex-1 truncate">{label}</span>
              {value === key && <Check className="text-fg1" aria-hidden />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          {machines.map(machine => (
            <DropdownMenuItem
              key={machine.pairing}
              disabled={disabled || !machine.connected || !onMachine}
              onSelect={() => {
                if (remoteMachines().includes(machine)) onMachine?.(machine);
              }}
            >
              <Server strokeWidth={1.5} aria-hidden />
              <span className="flex-1 truncate">{machine.name}</span>
              {!machine.connected && <span className="text-fg3 text-3xxs">Offline</span>}
              {typeof value !== "string" && value.pairing === machine.pairing && <Check className="text-fg1" aria-hidden />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
