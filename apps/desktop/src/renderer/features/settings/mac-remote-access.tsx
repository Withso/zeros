import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { MAC_REFUSALS, type MacAccessAction, type MacAccessView, type MacRefusal } from "../../../../shared/mac-access";
import { nativeInvoke } from "../../platform/runtime";
import { Button } from "../../shared/ui/primitives/button";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { Switch } from "../../shared/ui/primitives/switch";
import { useInternalFeatureActive } from "./internal-features";
import { SettingsRow } from "./settings-ui";

const access = (action: MacAccessAction) => nativeInvoke<MacAccessView | null>("remote_hosts_mac_access", action);

/** Settings may be closed by the time Relay answers. */
async function sayWhyNotReachable() {
  const refused = await nativeInvoke<MacRefusal | null>("remote_hosts_mac_access", { action: "outcome" }).catch(() => null);
  if (refused) toast.error(MAC_REFUSALS[refused]);
}

export function MacRemoteAccess({ active }: { active: boolean }) {
  const enabled = useInternalFeatureActive("remoteWorkspaces") && active;
  const id = useId();
  const [view, setView] = useState<MacAccessView | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const invalidate = useCallback(() => { latest.current += 1; }, []);
  useEffect(() => {
    if (!enabled) return;
    const read = ++latest.current;
    setBusy(false);
    void access({ action: "read" }).then(next => {
      if (latest.current === read) setView(next);
    }, () => {
      if (latest.current === read) toast.error("Couldn’t read remote access for this Mac.");
    });
    return invalidate;
  }, [enabled, invalidate]);
  if (!enabled || !view) return null;
  const change = async (action: MacAccessAction) => {
    if (busy) return;
    const turn = ++latest.current;
    setBusy(true);
    try {
      const next = await access(action);
      if (next?.refused) toast.error(MAC_REFUSALS[next.refused]);
      else if (action.action === "enable" && next?.enabled) void sayWhyNotReachable();
      if (latest.current === turn) setView(next);
    } catch {
      if (latest.current === turn) toast.error("Couldn’t update remote access for this Mac.");
    } finally { if (latest.current === turn) setBusy(false); }
  };
  const all = view.selection === "all";
  const chosen = new Set(all ? [] : view.selection);
  return <>
    <SettingsRow label="Remote access" htmlFor={id} hint="Your other computers can use this Mac's projects.">
      <Switch id={id} checked={view.enabled} disabled={busy}
        onCheckedChange={on => void change({ action: on ? "enable" : "disable" })} />
    </SettingsRow>
    {view.enabled && <SettingsRow label="Projects" hint={all ? "New ones are included." : undefined}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" className="font-normal" disabled={busy}>
            {all ? "All my projects" : "Chosen projects"}<ChevronDown className="text-fg2 size-3" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup value={all ? "all" : "chosen"} onValueChange={value => {
            if ((value === "all") !== all) void change({ action: "select", selection: value === "all" ? "all" : [] });
          }}>
            <DropdownMenuRadioItem value="all">All my projects</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="chosen">Chosen projects</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          {!all && view.projects.length > 0 && <DropdownMenuSeparator />}
          {!all && view.projects.map(project =>
            <DropdownMenuCheckboxItem key={project.id} disabled={busy} checked={chosen.has(project.id)}
              onCheckedChange={checked => {
                if (checked) chosen.add(project.id);
                else chosen.delete(project.id);
                void change({ action: "select", selection: [...chosen] });
              }}>{project.name}</DropdownMenuCheckboxItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>}
  </>;
}
