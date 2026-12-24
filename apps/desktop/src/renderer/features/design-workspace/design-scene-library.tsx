import { useLayoutEffect, useRef, useState } from "react";
import { Settings2 } from "./design-icons";
import type { DesignLibraryAction, DesignLibraryResult } from "@zeros/protocol/cloud-design";
import {
  Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Input, Textarea,
} from "../../shared/ui/primitives";
import type { DesignPreviewClient, PreviewRevision } from "./design-preview-client";

type Styles = NonNullable<DesignLibraryResult["styles"]>;
const labels = { new: "New folder", rename: "Rename folder", unregister: "Unregister folder", register: "Restore folder", styles: "Design system" };

export function DesignSceneLibrary({ client, active, target, refresh }: {
  client: DesignPreviewClient; active: boolean; target?: PreviewRevision;
  refresh(name?: string): void;
}) {
  const [kind, setKind] = useState<keyof typeof labels>();
  const [name, setName] = useState("");
  const [styles, setStyles] = useState<Styles>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>();
  const owner = useRef<PreviewRevision>();
  const original = useRef<Styles>();
  const cancel = () => {
    request.current?.abort();
    request.current = undefined;
    setKind(undefined);
    setStyles(undefined);
    setBusy(false);
    setError(undefined);
    owner.current = undefined;
    original.current = undefined;
  };
  useLayoutEffect(() => {
    if (!active) cancel();
    return () => { request.current?.abort(); request.current = undefined; };
  }, [client, active]);
  if (!client.library) return null;

  async function run(action: DesignLibraryAction) {
    if (!active || !client.library || request.current) return;
    const controller = request.current = new AbortController();
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.library(action, controller.signal);
      controller.signal.throwIfAborted();
      if (action.kind === "styles") {
        if (!result.styles) throw Error();
        original.current = result.styles;
        setStyles(result.styles);
      } else {
        cancel();
        refresh(action.kind === "unregister" ? undefined : result.directory);
      }
    } catch {
      if (!controller.signal.aborted) setError(action.kind === "styles" ? "Couldn’t load styles."
        : "Couldn’t confirm changes. Check the files before retrying.");
    } finally {
      if (request.current === controller) { setBusy(false); request.current = undefined; }
    }
  }

  const start = (value: keyof typeof labels) => {
    setKind(value);
    owner.current = target;
    setName(value === "rename" ? target?.directory ?? "" : "");
    if (target && value === "styles") void run({ kind: "styles", ...target });
  };
  const submit = () => {
    const scope = owner.current;
    if (kind === "new" || kind === "register") void run({ kind, directory: name.trim() });
    else if (scope && kind === "rename") void run({ kind, ...scope, name: name.trim() });
    else if (scope && kind === "unregister") void run({ kind, ...scope });
    else if (scope && styles) void run({ kind: "saveStyles", ...scope, css: styles.css, expected: styles.version,
      ...(styles.themes !== original.current?.themes ? { themes: styles.themes } : {}) });
  };
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label="Design settings" disabled={!active}><Settings2 /></IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {target && <DropdownMenuItem onSelect={() => start("styles")}>Design system</DropdownMenuItem>}
        <DropdownMenuItem onSelect={() => start("new")}>New folder</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => start("register")}>Restore folder</DropdownMenuItem>
        {target && <>
          <DropdownMenuItem disabled={target.directory.includes("/") || target.directory.startsWith(".")}
            onSelect={() => start("rename")}>Rename folder</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => start("unregister")}>Unregister folder</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
    {kind && <Dialog open={active} onOpenChange={open => { if (!open && (!busy || (kind === "styles" && !styles))) cancel(); }}>
      <DialogContent className="max-h-screen overflow-auto">
        <DialogHeader>
          <DialogTitle>{labels[kind]}</DialogTitle>
          <DialogDescription>{kind === "styles" ? "Edit tokens.css and theme names." :
            kind === "unregister" ? "Hide " + target?.directory + " from Design. Keep all files in the checkout." :
            kind === "register" ? "Enter a previously unregistered folder." : "Use a folder name in this repository."}</DialogDescription>
        </DialogHeader>
        <DialogBody className="overflow-auto">
        {kind === "styles" ? styles && <>
          <label className="flex flex-col gap-1 text-xs">Variables and styles
            <Textarea aria-label="Variables and styles" className="min-h-40 font-mono" rows={12} readOnly={busy}
              value={styles.css} onChange={e => setStyles({ ...styles, css: e.target.value })} />
          </label>
          {styles.sources.map(source => <div key={source.path} className="text-fg2 truncate text-xs">{source.title} · {source.path}</div>)}
          <fieldset disabled={busy} className="flex flex-col gap-2">
            <legend className="text-fg2 mb-2 text-xs">Themes</legend>
            {styles.themes.map((theme, index) => <div className="flex gap-2" key={theme.id}>
              <Input aria-label={"Theme " + theme.id} value={theme.label} maxLength={64}
                onChange={e => setStyles({ ...styles, themes: styles.themes.map(t => t === theme ? { ...t, label: e.target.value } : t) })} />
              <Button size="compact" variant="secondary" disabled={theme.base}
                onClick={() => setStyles({ ...styles, themes: styles.themes.map(({ id, label }) => ({ id, label, ...(id === theme.id ? { base: true } : {}) })) })}>
                {theme.base ? "Default" : "Make default"}
              </Button>
              <Button size="compact" variant="secondary" aria-label={"Remove theme " + theme.id}
                onClick={() => setStyles({ ...styles, themes: styles.themes.filter((_, i) => i !== index) })}>Remove</Button>
            </div>)}
            <Button variant="secondary" size="compact" disabled={styles.themes.length >= 64} onClick={() => {
              let n = 1;
              while (styles.themes.some(t => t.id === "theme-" + n)) n++;
              const id = "theme-" + n;
              setStyles({ ...styles, themes: [...styles.themes, { id, label: "Theme " + n }],
                css: styles.css + '\n[data-zd-theme="' + id + '"] {\n}\n' });
            }}>Add theme</Button>
          </fieldset>
        </> : kind !== "unregister" && <Input aria-label="Folder name" maxLength={512} disabled={busy}
          value={name} onChange={event => setName(event.target.value)} />}
        {error && <span role="alert" className="text-red-text text-xs">{error}</span>}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" disabled={busy && (kind !== "styles" || !!styles)} onClick={cancel}>Cancel</Button>
          <Button disabled={busy || (kind === "styles" ? !styles : kind !== "unregister" && !name.trim())}
            loading={busy} onClick={submit}>{kind === "styles" ? "Save changes" : labels[kind]}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </>;
}
