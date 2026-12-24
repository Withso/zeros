import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { MAC_REFUSALS, type MacAccessAction, type MacAccessView, type MacRefusal } from "../../../../shared/mac-access";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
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

/** `view` is null where no Mac host can run, and undefined until main has said. */
export function useMacAccess(active: boolean) {
  const enabled = useInternalFeatureActive("remoteWorkspaces") && active;
  const [view, setView] = useState<MacAccessView | null | undefined>();
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const invalidate = useCallback(() => { latest.current += 1; }, []);
  useEffect(() => {
    if (!enabled) return;
    const read = () => {
      const turn = ++latest.current;
      setBusy(false);
      void access({ action: "read" }).then(next => {
        if (latest.current === turn) setView(next);
      }, () => {
        if (latest.current === turn) toast.error("Couldn’t read remote access for this Mac.");
      });
    };
    read();
    const stop = nativeListen("mac-access-changed", read);
    return () => {
      invalidate();
      void stop.then(remove => remove());
    };
  }, [enabled, invalidate]);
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
  return { view: enabled ? view : undefined, busy, change };
}

export function MacRemoteAccess({ view, busy, change }: ReturnType<typeof useMacAccess>) {
  const id = useId();
  if (!view) return null;
  const all = view.selection === "all";
  const chosen = new Set(all ? [] : view.selection);
  return <>
    <SettingsRow label="Remote access" htmlFor={id}
      hint={`Your other computers can use this Mac's projects.${view.enabled ? " While plugged in, it stays awake, even if you choose Sleep." : ""}`}>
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
