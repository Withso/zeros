import { useEffect, useState } from "react";
import { readCodeFonts } from "../../platform/code-fonts";
import { reportCodeFontAvailability, setCodeFont, useCodeFont } from "../../shared/theme/code-font";
import { Button } from "../../shared/ui/primitives/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives/select";
import { SettingsRow } from "./settings-ui";

const DEFAULT = "Geist Mono";

export function CodeFontPicker() {
  const { family: selected, available } = useCodeFont();
  const [names, setNames] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const retry = () => setRefresh(n => n + 1);

  useEffect(() => {
    let current = true;
    setFailed(false);
    readCodeFonts(selected).then(names => {
      if (!current) return;
      if (selected) reportCodeFontAvailability(selected, names.includes(selected));
      setNames(names);
    }, () => {
      if (current) setFailed(true);
    });
    return () => { current = false; };
  }, [selected, refresh]);

  const extra = selected && !names.includes(selected);
  return (
    <SettingsRow
      label="Code font"
      hint={<span role="status" id="code-font-hint" className="wrap-anywhere">
        {failed ? "Couldn't load the fonts on this Mac." : !available
          ? `${selected} isn't on this Mac. Geist Mono is used.`
          : "Any fixed-width font on this Mac."}
      </span>}
    >
      {failed && <Button variant="ghost" size="compact" onClick={retry}>Try again</Button>}
      <Select value={selected ?? DEFAULT} onOpenChange={open => { if (open) retry(); }}
        onValueChange={name => setCodeFont(name === DEFAULT ? null : name)}>
        <SelectTrigger width="fixed" title={selected ?? DEFAULT} aria-label="Code font" aria-describedby="code-font-hint">
          <SelectValue><span className="truncate">{selected ?? DEFAULT}</span></SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>{DEFAULT}</SelectItem>
          {extra && <SelectItem value={selected}>{selected}</SelectItem>}
          {names.map(name => <SelectItem key={name} value={name}>{name}</SelectItem>)}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}
